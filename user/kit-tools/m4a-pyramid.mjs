// M4a-Pyramid (C1+C2): lexed slice parse gate, L0 (<= 150L) excerpt, L1 compressed symbol index, and L2 CAS.
// Node built-ins only; pure ASCII output; fail-closed symlink denial on disk CAS.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { makeFault as sharedMakeFault } from './tool-helpers.cjs';

export const THRESHOLD_LINES = 250;
export const THRESHOLD_BYTES = 8192;
export const L0_MAX_LINES = 150;

const SHA256_RE = /^[0-9a-f]{64}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function makeFault(message, code = 'PYRAMID_SYMLINK_FAULT') {
	return sharedMakeFault(message, code);
}

function sha256Hex(text) {
	return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function cleanAscii(text) {
	return String(text || '').replace(/[^\x20-\x7e]/g, '?');
}

// The lines of a text with one trailing newline dropped first, so a 250-line file that ends in a newline is 250 lines, not 251.
function linesOf(text) {
	return text.length === 0 ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
}

export function shouldPyramid(source) {
	const text = String(source || '');
	const bytes = Buffer.byteLength(text, 'utf8');
	if (bytes > THRESHOLD_BYTES) return true;
	return linesOf(text).length > THRESHOLD_LINES;
}

// Compute line start byte/char offsets for O(log N) line lookup.
function computeLineStarts(src) {
	const starts = [0];
	for (let i = 0; i < src.length; i += 1) {
		if (src.charCodeAt(i) === 10) starts.push(i + 1);
	}
	return starts;
}

function offsetToLine(starts, offset) {
	let lo = 0;
	let hi = starts.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (starts[mid] <= offset) lo = mid + 1;
		else hi = mid - 1;
	}
	return hi + 1; // 1-based line number
}

// Determine whether '/' at index i can start a regex literal based on previous non-whitespace token.
const REGEX_PREV_KEYWORDS = new Set([
	'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do',
]);

function canStartRegex(prevKind, prevWord) {
	if (prevKind === 'start' || prevKind === 'punct') return true;
	if (prevKind === 'word' && REGEX_PREV_KEYWORDS.has(prevWord)) return true;
	return false;
}

// Lex JavaScript source to track brace depth, skipping strings, comments, template literals, and regexes.
// Extracts col-0 top-level declarations with exact line ranges and skips parameter lists cleanly.
export function lexSymbols(source) {
	const src = String(source || '').replace(/\r\n?/g, '\n');
	const lineStarts = computeLineStarts(src);
	const len = src.length;

	let depth = 0;
	let parenDepth = 0;
	let i = 0;
	let prevKind = 'start';
	let prevWord = '';
	const tplBraceStack = [];

	// Record all top-level (depth === 0) tokens with offsets so we can extract col-0 declarations accurately.
	const declStarts = [];
	let missingCol0 = 0;
	const depthAtIndex = new Int32Array(len + 1);
	const parenAtIndex = new Int32Array(len + 1);
	const nonCodeAtIndex = new Uint8Array(len + 1);
	const mark = (idx, d, p, nonCode = 0) => {
		if (idx <= len) {
			depthAtIndex[idx] = d;
			parenAtIndex[idx] = p;
			if (nonCode) nonCodeAtIndex[idx] = 1;
		}
	};

	while (i < len) {
		mark(i, depth, parenDepth);
		const ch = src.charCodeAt(i);

		// Line comment //
		if (ch === 47 && i + 1 < len && src.charCodeAt(i + 1) === 47) {
			mark(i, depth, parenDepth, 1);
			mark(i + 1, depth, parenDepth, 1);
			i += 2;
			while (i < len && src.charCodeAt(i) !== 10) {
				mark(i, depth, parenDepth, 1);
				i += 1;
			}
			continue;
		}

		// Block comment /* ... */
		if (ch === 47 && i + 1 < len && src.charCodeAt(i + 1) === 42) {
			mark(i, depth, parenDepth, 1);
			mark(i + 1, depth, parenDepth, 1);
			i += 2;
			while (i < len) {
				mark(i, depth, parenDepth, 1);
				if (src.charCodeAt(i) === 42 && i + 1 < len && src.charCodeAt(i + 1) === 47) {
					mark(i + 1, depth, parenDepth, 1);
					i += 2;
					break;
				}
				i += 1;
			}
			continue;
		}

		// Single or double quoted string
		if (ch === 39 || ch === 34) {
			const quote = ch;
			mark(i, depth, parenDepth, 1);
			i += 1;
			while (i < len) {
				const c = src.charCodeAt(i);
				// A quoted string never spans an unescaped newline: stop there so one stray quote cannot swallow the rest of the file.
				if (c === 10) break;
				mark(i, depth, parenDepth, 1);
				if (c === 92) {
					mark(i + 1, depth, parenDepth, 1);
					i += 2;
					continue;
				}
				i += 1;
				if (c === quote) break;
			}
			prevKind = 'literal';
			prevWord = '';
			continue;
		}

		// Template literal `...`
		if (ch === 96) {
			mark(i, depth, parenDepth, 1);
			i += 1;
			while (i < len) {
				mark(i, depth, parenDepth, 1);
				const c = src.charCodeAt(i);
				if (c === 92) {
					mark(i + 1, depth, parenDepth, 1);
					i += 2;
					continue;
				}
				if (c === 36 && i + 1 < len && src.charCodeAt(i + 1) === 123) {
					mark(i + 1, depth, parenDepth, 1);
					tplBraceStack.push(depth);
					depth += 1;
					i += 2;
					prevKind = 'punct';
					prevWord = '${';
					break;
				}
				i += 1;
				if (c === 96) {
					prevKind = 'literal';
					prevWord = '';
					break;
				}
			}
			continue;
		}

		// Regex literal /.../flags
		if (ch === 47 && canStartRegex(prevKind, prevWord)) {
			mark(i, depth, parenDepth, 1);
			i += 1;
			let inClass = false;
			while (i < len) {
				mark(i, depth, parenDepth, 1);
				const c = src.charCodeAt(i);
				if (c === 92) {
					mark(i + 1, depth, parenDepth, 1);
					i += 2;
					continue;
				}
				if (c === 91) inClass = true;
				else if (c === 93) inClass = false;
				else if (c === 47 && !inClass) {
					i += 1;
					while (i < len && /[a-z]/i.test(src[i])) {
						mark(i, depth, parenDepth, 1);
						i += 1;
					}
					break;
				} else if (c === 10) {
					break;
				}
				i += 1;
			}
			prevKind = 'literal';
			prevWord = '';
			continue;
		}

		// Check col-0 declaration start at depth 0, parenDepth 0
		if (depth === 0 && parenDepth === 0 && (i === 0 || src.charCodeAt(i - 1) === 10)) {
			const lineEnd = src.indexOf('\n', i);
			const lineText = src.slice(i, lineEnd === -1 ? len : lineEnd);
			const mFn = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/.exec(lineText);
			const mCls = /^(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)\b/.exec(lineText);
			const mVar = /^(?:export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(lineText);
			if (mFn) {
				declStarts.push({ startOffset: i, kind: 'function', name: mFn[1] });
			} else if (mCls) {
				declStarts.push({ startOffset: i, kind: 'class', name: mCls[1] });
			} else if (mVar) {
				const rhs = lineText.slice(mVar[0].length).trim();
				const isFnExpr = /^(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function\b)/.test(rhs);
				declStarts.push({ startOffset: i, kind: isFnExpr ? 'function' : mVar[1], name: mVar[2] });
			} else if (/^(?:export\s+(?:default\b|\{|\*|(?:async\s+)?function\b|class\b|const\b|let\b|var\b)|(?:async\s+)?function\b|class\b)/.test(lineText)) {
				missingCol0 += 1;
			}
		}

		if (ch === 123) { // '{'
			depth += 1;
			prevKind = 'punct';
			prevWord = '{';
			i += 1;
			continue;
		}
		if (ch === 125) { // '}'
			depth -= 1;
			// Resume enclosing template literal if this closes a ${...} interpolation
			if (tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === depth) {
				tplBraceStack.pop();
				i += 1;
				while (i < len) {
					mark(i, depth, parenDepth, 1);
					const c = src.charCodeAt(i);
					if (c === 92) {
						mark(i + 1, depth, parenDepth, 1);
						i += 2;
						continue;
					}
					if (c === 36 && i + 1 < len && src.charCodeAt(i + 1) === 123) {
						mark(i + 1, depth, parenDepth, 1);
						tplBraceStack.push(depth);
						depth += 1;
						i += 2;
						prevKind = 'punct';
						prevWord = '${';
						break;
					}
					i += 1;
					if (c === 96) {
						prevKind = 'literal';
						prevWord = '';
						break;
					}
				}
				continue;
			}
			prevKind = 'close';
			prevWord = '}';
			i += 1;
			continue;
		}

		if (ch === 40) { // '('
			parenDepth += 1;
			prevKind = 'punct';
			prevWord = '(';
			i += 1;
			continue;
		}
		if (ch === 41) { // ')'
			parenDepth = Math.max(0, parenDepth - 1);
			prevKind = 'close';
			prevWord = ')';
			i += 1;
			continue;
		}

		// Identifier / keyword
		if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36) {
			const start = i;
			i += 1;
			while (i < len) {
				const c = src.charCodeAt(i);
				if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36) {
					mark(i, depth, parenDepth);
					i += 1;
				} else {
					break;
				}
			}
			prevKind = 'word';
			prevWord = src.slice(start, i);
			continue;
		}

		// Number
		if (ch >= 48 && ch <= 57) {
			i += 1;
			while (i < len && /[0-9a-fA-FxXoObBn_.]/.test(src[i])) {
				mark(i, depth, parenDepth);
				i += 1;
			}
			prevKind = 'literal';
			prevWord = '';
			continue;
		}

		// Whitespace
		if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
			i += 1;
			continue;
		}

		// Punctuation
		prevKind = ch === 93 ? 'close' : 'punct';
		prevWord = src[i];
		i += 1;
	}
	mark(len, depth, parenDepth);

	// Resolve exact end offset for each declaration.
	const symbols = [];
	const lines = src.split('\n');
	for (let idx = 0; idx < declStarts.length; idx += 1) {
		const decl = declStarts[idx];
		const nextStart = idx + 1 < declStarts.length ? declStarts[idx + 1].startOffset : len;
		let endOffset = findDeclEnd(src, decl.startOffset, nextStart, depthAtIndex, parenAtIndex, nonCodeAtIndex);
		if (endOffset > len) endOffset = len;
		const startLine = offsetToLine(lineStarts, decl.startOffset);
		const endLine = offsetToLine(lineStarts, Math.max(decl.startOffset, endOffset - 1));
		const headerLine = (lines[startLine - 1] || '').trim();
		const slice = src.slice(decl.startOffset, endOffset);
		symbols.push({
			name: decl.name,
			kind: decl.kind,
			startLine,
			endLine,
			byteStart: decl.startOffset,
			byteEnd: endOffset,
			sha256: crypto.createHash('sha256').update(slice, 'utf8').digest('hex'),
			signature: cleanAscii(headerLine.slice(0, 96)),
		});
	}

	return {
		symbols,
		eofDepth: depth,
		missingCol0,
		totalLines: linesOf(src).length,
	};
}

// Find the exact end of a top-level declaration starting at startOffset (bounded by nextStart).
function findDeclEnd(src, startOffset, nextStart, depthAtIndex, parenAtIndex, nonCodeAtIndex) {
	// Skip parameter lists (parenAtIndex > 0) before the declaration body opens.
	let seenBrace = false;
	for (let i = startOffset; i < nextStart; i += 1) {
		const d = depthAtIndex[i];
		const p = parenAtIndex[i];
		const c = src.charCodeAt(i);
		if (nonCodeAtIndex && nonCodeAtIndex[i]) continue;
		if (!seenBrace && p > 0) continue;

		if (d > 0) {
			seenBrace = true;
			continue;
		}
		if (seenBrace && d === 0) {
			// Include optional trailing semicolon right after closing '}'
			let end = i;
			while (end < nextStart && (src.charCodeAt(end) === 59 || src.charCodeAt(end) === 13)) {
				end += 1;
			}
			return end;
		}
		if (!seenBrace && c === 59) {
			return i + 1;
		}
	}
	// Fallback: trim trailing blank lines before nextStart
	let end = nextStart;
	while (end > startOffset && (src.charCodeAt(end - 1) === 10 || src.charCodeAt(end - 1) === 13)) {
		end -= 1;
	}
	return end;
}

// Verify that an extracted symbol slice parses cleanly as JavaScript (including ESM import.meta & top-level await).
export function verifySliceParse(sliceText, filename = 'slice.mjs') {
	const raw = String(sliceText || '').replace(/\r\n?/g, '\n').trim();
	if (!raw) return { ok: false, error: 'empty_slice' };
	// Normalize leading ESM export keyword and import.meta, then wrap in async function body so top-level await parses.
	const normalized = raw
		.replace(/^export\s+default\s+/, 'const __default__ = ')
		.replace(/^export\s+/, '')
		.replace(/\bimport\.meta\b/g, '__import_meta__');
	try {
		new vm.Script(`(async () => {\n${normalized}\n});`, { filename });
		return { ok: true };
	} catch (err) {
		return { ok: false, error: cleanAscii(err && err.message ? err.message : String(err)) };
	}
}

// Extract bounded L0 excerpt (strictly <= 150 lines) in 'head' or 'mid' mode.
export function extractL0(source, { maxLines = L0_MAX_LINES, mode = 'head' } = {}) {
	const cap = Math.max(1, Math.min(L0_MAX_LINES, Number(maxLines) || L0_MAX_LINES));
	const lines = linesOf(String(source || ''));
	const totalLines = lines.length;
	if (totalLines <= cap) {
		return {
			text: lines.join('\n'),
			startLine: 1,
			endLine: totalLines,
			lineCount: totalLines,
			totalLines,
			truncated: false,
		};
	}
	let startIdx = 0;
	if (mode === 'mid') {
		startIdx = Math.max(0, Math.floor((totalLines - cap) / 2));
	}
	const picked = lines.slice(startIdx, startIdx + cap);
	return {
		text: picked.join('\n'),
		startLine: startIdx + 1,
		endLine: startIdx + picked.length,
		lineCount: picked.length,
		totalLines,
		truncated: true,
	};
}

// Build compact pure-ASCII L1 symbol index.
export function buildL1(symbols, { sourceBytes = 0, totalLines = 0, file = '' } = {}) {
	const rows = [];
	if (file) rows.push(`# ${cleanAscii(file)} (${totalLines}L)`);
	for (const s of symbols) {
		const tag = s.kind === 'function' ? 'fn' : s.kind === 'class' ? 'cls' : s.kind;
		rows.push(`${tag} ${cleanAscii(s.name)} L${s.startLine}-${s.endLine}`);
	}
	const text = rows.join('\n') + (rows.length ? '\n' : '');
	const bytes = Buffer.byteLength(text, 'utf8');
	const ratio = bytes > 0 && sourceBytes > 0 ? Number((sourceBytes / bytes).toFixed(2)) : 0;
	const reductionPct = sourceBytes > 0 ? Number((((sourceBytes - bytes) / sourceBytes) * 100).toFixed(2)) : 0;
	return {
		text,
		bytes,
		symbolCount: symbols.length,
		compressionRatio: ratio,
		reductionPct,
	};
}

// L2 Content-Addressed Store (in-memory + optional disk-backed with O_NOFOLLOW + SHA-256 verification).
export function createCas({ dir = null } = {}) {
	const mem = new Map();
	if (dir) fs.mkdirSync(dir, { recursive: true });

	function blobPathOf(hash) {
		if (!SHA256_RE.test(String(hash || ''))) {
			const err = new Error('invalid sha256 key');
			err.code = 'CAS_INVALID_HASH';
			throw err;
		}
		return path.join(dir, `${hash}.blob`);
	}

	function readDiskBlob(hash) {
		const fp = blobPathOf(hash);
		let st;
		try {
			st = fs.lstatSync(fp);
		} catch (e) {
			if (e && e.code === 'ENOENT') return null;
			throw e;
		}
		if (st.isSymbolicLink() || !st.isFile()) {
			throw makeFault(`CAS blob is a symlink or non-file: ${hash}`);
		}
		let fd;
		try {
			fd = fs.openSync(fp, fs.constants.O_RDONLY | O_NOFOLLOW);
			const buf = fs.readFileSync(fd);
			const text = buf.toString('utf8');
			const actual = sha256Hex(text);
			if (actual !== hash) {
				const err = new Error(`CAS_HASH_MISMATCH for ${hash}`);
				err.code = 'CAS_HASH_MISMATCH';
				throw err;
			}
			return text;
		} catch (e) {
			if (e && e.code === 'ELOOP') throw makeFault(`CAS blob symlink loop: ${hash}`);
			throw e;
		} finally {
			if (fd !== undefined) {
				try { fs.closeSync(fd); } catch { /* ignore */ }
			}
		}
	}

	const api = {
		put(content) {
			const text = String(content || '');
			const hash = sha256Hex(text);
			mem.set(hash, text);
			if (dir) {
				const fp = blobPathOf(hash);
				try {
					const st = fs.lstatSync(fp);
					if (st.isSymbolicLink() || !st.isFile()) {
						throw makeFault(`CAS target is symlink or non-file: ${hash}`);
					}
				} catch (e) {
					if (!e || e.code !== 'ENOENT') throw e;
				}
				fs.writeFileSync(fp, text, { encoding: 'utf8', mode: 0o600 });
			}
			return hash;
		},

		has(hash) {
			if (!SHA256_RE.test(String(hash || ''))) return false;
			if (dir) {
				const fp = blobPathOf(hash);
				try {
					const st = fs.lstatSync(fp);
					return st.isFile() && !st.isSymbolicLink();
				} catch {
					return false;
				}
			}
			return mem.has(hash);
		},

		get(hash) {
			if (dir) {
				const diskText = readDiskBlob(hash);
				if (diskText !== null) return diskText;
			}
			if (!SHA256_RE.test(String(hash || ''))) {
				const err = new Error('invalid sha256 key');
				err.code = 'CAS_INVALID_HASH';
				throw err;
			}
			return mem.has(hash) ? mem.get(hash) : null;
		},

		slice(hash, startLine, endLine) {
			const text = api.get(hash);
			if (text === null) return null;
			const lines = text.split('\n');
			const s = Math.max(1, Number(startLine) || 1);
			const e = Math.min(lines.length, Number(endLine) || s);
			return lines.slice(s - 1, e).join('\n');
		},
	};
	return api;
}

// Build complete M4a-Pyramid artifact (L0 + L1 + L2 CAS + slice parse gate).
export function buildPyramid(source, { file = 'unknown.mjs', l0MaxLines = L0_MAX_LINES, l0Mode = 'head', cas = null, verifySlices = true } = {}) {
	const text = String(source || '');
	const bytes = Buffer.byteLength(text, 'utf8');
	const sha256 = sha256Hex(text);
	const needsPyramid = shouldPyramid(text);
	const lexed = lexSymbols(text);
	const l0 = extractL0(text, { maxLines: l0MaxLines, mode: l0Mode });
	const l1 = buildL1(lexed.symbols, { sourceBytes: bytes, totalLines: lexed.totalLines, file });

	let total = 0;
	let passed = 0;
	let fnTotal = 0;
	let fnPassed = 0;
	const failures = [];

	if (verifySlices) {
		const lines = text.split('\n');
		for (const sym of lexed.symbols) {
			total += 1;
			if (sym.kind === 'function') fnTotal += 1;
			const sliceText = lines.slice(sym.startLine - 1, sym.endLine).join('\n');
			const chk = verifySliceParse(sliceText, `${file}:${sym.name}`);
			if (chk.ok) {
				passed += 1;
				if (sym.kind === 'function') fnPassed += 1;
			} else {
				failures.push({ name: sym.name, startLine: sym.startLine, endLine: sym.endLine, error: chk.error });
			}
		}
	}

	const casHash = cas ? cas.put(text) : sha256;
	return {
		needsPyramid,
		file: cleanAscii(file),
		sha256,
		casHash,
		bytes,
		totalLines: lexed.totalLines,
		eofDepth: lexed.eofDepth,
		missingCol0: lexed.missingCol0,
		l0,
		l1,
		symbols: lexed.symbols,
		parseGate: {
			total,
			passed,
			fnTotal,
			fnPassed,
			ok: lexed.eofDepth === 0 && passed === total,
			failures,
		},
	};
}
