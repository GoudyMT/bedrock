#!/usr/bin/env node
// Intake #167 (V241-PATCH U1): Zero-dep pure-Node code map.
// B1: O(n) binding-resolved call graph (lexer, scopes, constant-path folding, re-exports, line-indexed cjsObject).
// B2: git-blob-SHA clean-HEAD cache (<commonDir>/kit-code-map/map.<headSha8>.json) + atomic tmp+rename + lstat + dirty overlay.
// B3: Spawn-aware K150 advisory test ranker.
// B4: <= 1,036 B pure-ASCII focus capsule.
// 0 daemons, 0 SQLite, 0 npm deps, 0 network egress, 0 env bypasses; rollbackLatchPath: null; off by codeMap.mode:"off".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import safeSpawn from './safe-spawn.cjs';
import { fileURLToPath } from 'node:url';

export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_CAPSULE_BYTES = 1036;
export const CACHE_VERSION = 1;
export const ROLLBACK_LATCH_PATH = null;

const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']);
const RESOLVE_EXTS = ['.mjs', '.cjs', '.js', '.ts', '.mts', '.cts'];
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.t3', 'coverage']);

// Matches project/.claude/secret-patterns.mjs SECRET_FILE (zero external imports).
export const SECRET_FILE = /(^|\/)((\.env|[\w.-]+\.env)(\.(?!example$|sample$|template$)[^/]+)?|\.dev\.vars|id_rsa|id_ed25519|credentials\.json)$|\.(pem|key|p12|pfx|ppk)$|(^|\/)secrets\//i;

const REGEX_PREV_KEYWORDS = new Set([
	'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
	'new', 'yield', 'await', 'else', 'do', 'export', 'default',
]);
const REGEX_PREV_PUNCS = new Set([
	'(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~',
	'+', '-', '*', '/', '%', '<', '>', '=>', '===', '!==', '==', '!=',
	'<=', '>=', '&&', '||', '??', '+=', '-=', '*=', '/=', '%=', '...',
]);
const SKIP_IDENT_KEYWORDS = new Set([
	'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
	'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for',
	'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of',
	'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try',
	'typeof', 'var', 'void', 'while', 'with', 'yield', 'async', 'await', 'from', 'as',
]);
const SPAWN_FNS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']);

function sha256Hex(str) {
	return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function gitBlobSha(buf) {
	const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
	return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

function toAscii(str) {
	return String(str).replace(/[^\x20-\x7e\n]/g, '?');
}

// ============================================================================
// Security & Path Guards (safeStat)
// ============================================================================

/**
 * Validate and lstat a repo-relative path safely.
 * Rejects backslashes (\\), NUL bytes (\0), absolute paths, traversal (..),
 * SECRET_FILE patterns, and symlinks/junctions on any path segment.
 */
export function safeStat(rootDir, relPath) {
	if (typeof relPath !== 'string' || relPath.length === 0) {
		return { ok: false, code: 'INVALID_PATH', reason: 'empty path' };
	}
	if (relPath.includes('\\') || relPath.includes('\0')) {
		return { ok: false, code: 'INVALID_PATH', reason: 'backslash or NUL byte rejected' };
	}
	if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) {
		return { ok: false, code: 'TRAVERSAL', reason: 'absolute path rejected' };
	}
	if (relPath.includes(':')) {
		return { ok: false, code: 'INVALID_PATH', reason: 'colon rejected (NTFS ADS)' };
	}
	const rawParts = relPath.split('/').filter((p) => p !== '' && p !== '.');
	if (rawParts.length === 0) {
		return { ok: false, code: 'INVALID_PATH', reason: 'empty normalized path' };
	}
	for (const part of rawParts) {
		if (part === '..' || part.replace(/ +$/, '') === '..') {
			return { ok: false, code: 'TRAVERSAL', reason: 'parent traversal rejected' };
		}
	}
	const norm = rawParts.join('/');
	const strippedNorm = rawParts.map((p) => p.replace(/[. ]+$/, '')).join('/');
	if (SECRET_FILE.test(norm) || SECRET_FILE.test(strippedNorm)) {
		return { ok: false, code: 'SECRET_PATH', reason: `secret path refused: ${norm}` };
	}
	const absRoot = path.resolve(rootDir);
	const absPath = path.resolve(absRoot, ...rawParts);
	const relCheck = path.relative(absRoot, absPath);
	if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
		return { ok: false, code: 'TRAVERSAL', reason: 'path escapes repo root' };
	}

	let cur = absRoot;
	let st = null;
	for (const part of rawParts) {
		cur = path.join(cur, part);
		try {
			st = fs.lstatSync(cur);
		} catch (err) {
			if (err && err.code === 'ENOENT') {
				return { ok: false, code: 'NOT_FOUND', reason: `not found: ${norm}` };
			}
			return { ok: false, code: 'STAT_ERROR', reason: String(err && err.message || err) };
		}
		if (st.isSymbolicLink()) {
			return { ok: false, code: 'SYMLINK', reason: `symlink refused: ${norm}` };
		}
	}
	return { ok: true, relPath: norm, absPath, stat: st };
}

function lstatSafeNoLink(absPath) {
	try {
		const st = fs.lstatSync(absPath);
		if (st.isSymbolicLink()) return { ok: false, code: 'SYMLINK', stat: st };
		return { ok: true, stat: st };
	} catch (err) {
		if (err && err.code === 'ENOENT') return { ok: false, code: 'ENOENT', stat: null };
		return { ok: false, code: 'ERR', stat: null };
	}
}

export function readCodeMapConfig(rootDir) {
	const st = safeStat(rootDir, 'kit.config.json');
	if (!st.ok || !st.stat.isFile() || st.stat.size > MAX_FILE_BYTES) return null;
	try {
		const parsed = JSON.parse(fs.readFileSync(st.absPath, 'utf8'));
		return parsed && typeof parsed === 'object' ? (parsed.codeMap || null) : null;
	} catch {
		return null;
	}
}

export function isCodeMapDisabled(rootDir) {
	const cfg = readCodeMapConfig(rootDir);
	return Boolean(cfg && cfg.mode === 'off');
}

// ============================================================================
// B1: O(n) Single-Pass Lexer
// ============================================================================

function isIdentStart(ch) {
	const c = ch.charCodeAt(0);
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch) {
	const c = ch.charCodeAt(0);
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

function isDigit(ch) {
	const c = ch.charCodeAt(0);
	return c >= 48 && c <= 57;
}

function canStartRegex(prev) {
	if (!prev) return true;
	if (prev.type === 'id') return REGEX_PREV_KEYWORDS.has(prev.value);
	if (prev.type === 'op' || prev.type === 'punc') return REGEX_PREV_PUNCS.has(prev.value);
	return false;
}

/**
 * Pure O(n) tokenizer for JS/MJS/CJS/TS source.
 * Immune to ReDoS: single forward index scan with no backtracking regexes.
 */
export function tokenize(src) {
	const tokens = [];
	const n = src.length;
	let i = 0;
	let line = 1;
	const tplStack = []; // stack of brace depths for active `${...}` interpolations

	// Shebang
	if (n >= 2 && src[0] === '#' && src[1] === '!') {
		while (i < n && src[i] !== '\n') i++;
	}

	const scanTemplateSegment = (startLine, isHead) => {
		let val = '';
		while (i < n) {
			const ch = src[i];
			if (ch === '\\') {
				if (i + 1 < n) {
					const nx = src[i + 1];
					if (nx === '\r' && i + 2 < n && src[i + 2] === '\n') {
						line++;
						val += ch + '\r\n';
						i += 3;
					} else {
						if (nx === '\n' || nx === '\r') line++;
						val += ch + nx;
						i += 2;
					}
				} else {
					i++;
				}
				continue;
			}
			if (ch === '`') {
				i++;
				tokens.push({ type: isHead ? 'tpl' : 'tpl_tail', value: val, line: startLine });
				return;
			}
			if (ch === '$' && i + 1 < n && src[i + 1] === '{') {
				i += 2;
				tokens.push({ type: isHead ? 'tpl_head' : 'tpl_mid', value: val, line: startLine });
				tplStack.push(0);
				return;
			}
			if (ch === '\n') line++;
			val += ch;
			i++;
		}
		tokens.push({ type: isHead ? 'tpl' : 'tpl_tail', value: val, line: startLine });
	};

	while (i < n) {
		const ch = src[i];

		// Whitespace
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
			i++;
			continue;
		}
		if (ch === '\n') {
			line++;
			i++;
			continue;
		}

		// Comments
		if (ch === '/' && i + 1 < n) {
			const nx = src[i + 1];
			if (nx === '/') {
				i += 2;
				while (i < n && src[i] !== '\n') i++;
				continue;
			}
			if (nx === '*') {
				i += 2;
				while (i < n) {
					if (src[i] === '\n') line++;
					if (src[i] === '*' && i + 1 < n && src[i + 1] === '/') {
						i += 2;
						break;
					}
					i++;
				}
				continue;
			}
		}

		// Template literal start
		if (ch === '`') {
			const startLine = line;
			i++;
			scanTemplateSegment(startLine, true);
			continue;
		}

		// Closing brace that may resume a template literal
		if (ch === '}' && tplStack.length > 0) {
			const top = tplStack[tplStack.length - 1];
			if (top === 0) {
				tplStack.pop();
				const startLine = line;
				i++;
				scanTemplateSegment(startLine, false);
				continue;
			}
			tplStack[tplStack.length - 1] = top - 1;
			tokens.push({ type: 'punc', value: '}', line });
			i++;
			continue;
		}
		if (ch === '{' && tplStack.length > 0) {
			tplStack[tplStack.length - 1]++;
			tokens.push({ type: 'punc', value: '{', line });
			i++;
			continue;
		}

		// String literals
		if (ch === '\'' || ch === '"') {
			const quote = ch;
			const startLine = line;
			let val = '';
			i++;
			while (i < n) {
				const c = src[i];
				if (c === '\\') {
					if (i + 1 < n) {
						const nx = src[i + 1];
						if (nx === '\r' && i + 2 < n && src[i + 2] === '\n') {
							line++;
							i += 3;
						} else if (nx === '\n' || nx === '\r') {
							line++;
							i += 2;
						} else {
							if (nx === 'n') val += '\n';
							else if (nx === 'r') val += '\r';
							else if (nx === 't') val += '\t';
							else val += nx;
							i += 2;
						}
					} else {
						i++;
					}
					continue;
				}
				if (c === quote) {
					i++;
					break;
				}
				if (c === '\n') {
					line++;
					i++;
					break;
				}
				val += c;
				i++;
			}
			tokens.push({ type: 'str', value: val, line: startLine });
			continue;
		}

		// Regex literal vs division
		if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
			const startLine = line;
			i++;
			let inClass = false;
			while (i < n) {
				const c = src[i];
				if (c === '\\') {
					if (i + 1 < n && src[i + 1] === '\n') line++;
					i += 2;
					continue;
				}
				if (c === '[') {
					inClass = true;
					i++;
					continue;
				}
				if (c === ']' && inClass) {
					inClass = false;
					i++;
					continue;
				}
				if (c === '/' && !inClass) {
					i++;
					while (i < n && isIdentPart(src[i])) i++;
					break;
				}
				if (c === '\n') {
					line++;
					i++;
					break;
				}
				i++;
			}
			tokens.push({ type: 're', value: '/re/', line: startLine });
			continue;
		}

		// Numbers
		if (isDigit(ch) || (ch === '.' && i + 1 < n && isDigit(src[i + 1]))) {
			const start = i;
			const startLine = line;
			if (ch === '0' && i + 1 < n && (src[i + 1] === 'x' || src[i + 1] === 'X' || src[i + 1] === 'b' || src[i + 1] === 'B' || src[i + 1] === 'o' || src[i + 1] === 'O')) {
				i += 2;
				while (i < n && /[0-9a-fA-F_]/.test(src[i])) i++;
			} else {
				while (i < n && (isDigit(src[i]) || src[i] === '_')) i++;
				if (i < n && src[i] === '.') {
					i++;
					while (i < n && (isDigit(src[i]) || src[i] === '_')) i++;
				}
				if (i < n && (src[i] === 'e' || src[i] === 'E')) {
					i++;
					if (i < n && (src[i] === '+' || src[i] === '-')) i++;
					while (i < n && (isDigit(src[i]) || src[i] === '_')) i++;
				}
			}
			if (i < n && src[i] === 'n') i++;
			tokens.push({ type: 'num', value: src.slice(start, i), line: startLine });
			continue;
		}

		// Identifiers / keywords
		if (isIdentStart(ch)) {
			const start = i;
			const startLine = line;
			i++;
			while (i < n && isIdentPart(src[i])) i++;
			tokens.push({ type: 'id', value: src.slice(start, i), line: startLine });
			continue;
		}

		// Multi-character operators
		const tri = src.slice(i, i + 3);
		if (tri === '...' || tri === '===' || tri === '!==') {
			tokens.push({ type: 'op', value: tri, line });
			i += 3;
			continue;
		}
		const duo = src.slice(i, i + 2);
		if (
			duo === '=>' || duo === '?.' || duo === '==' || duo === '!=' ||
			duo === '<=' || duo === '>=' || duo === '&&' || duo === '||' ||
			duo === '??' || duo === '++' || duo === '--' || duo === '+=' ||
			duo === '-=' || duo === '*=' || duo === '/=' || duo === '%='
		) {
			tokens.push({ type: 'op', value: duo, line });
			i += 2;
			continue;
		}

		// Single-character punctuators / operators
		tokens.push({ type: 'punc', value: ch, line });
		i++;
	}

	return tokens;
}

// ============================================================================
// B1: Module Path Resolution, Constant-Path Folding & File Analysis
// ============================================================================

function normalizePosix(p) {
	const parts = p.replace(/\\/g, '/').split('/');
	const out = [];
	for (const part of parts) {
		if (!part || part === '.') continue;
		if (part === '..') {
			if (out.length === 0) return null;
			out.pop();
		} else {
			out.push(part);
		}
	}
	return out.join('/');
}

function resolveModuleTarget(fromRel, spec, repoFilesSet) {
	if (!spec || typeof spec !== 'string') return null;
	if (spec.startsWith('node:') || spec.startsWith('http:') || spec.startsWith('https:')) return null;
	let cleaned = spec.replace(/\\/g, '/');
	if (cleaned.startsWith('file://')) {
		cleaned = cleaned.replace(/^file:\/\/\/?/, '');
	}
	let candidate = null;
	if (cleaned.startsWith('./') || cleaned.startsWith('../')) {
		const baseDir = path.posix.dirname(fromRel);
		candidate = normalizePosix(baseDir === '.' ? cleaned : `${baseDir}/${cleaned}`);
	} else {
		candidate = normalizePosix(cleaned);
	}
	if (!candidate) return null;
	if (repoFilesSet.has(candidate)) return candidate;
	for (const ext of RESOLVE_EXTS) {
		if (repoFilesSet.has(candidate + ext)) return candidate + ext;
	}
	for (const ext of RESOLVE_EXTS) {
		if (repoFilesSet.has(`${candidate}/index${ext}`)) return `${candidate}/index${ext}`;
	}
	return null;
}

function isPunc(t, v) {
	return Boolean(t && t.type === 'punc' && t.value === v);
}

function findMatching(tokens, startIdx, openVal, closeVal) {
	let depth = 0;
	for (let i = startIdx; i < tokens.length; i++) {
		if (tokens[i].type === 'punc' && tokens[i].value === openVal) depth++;
		else if (tokens[i].type === 'punc' && tokens[i].value === closeVal) {
			depth--;
			if (depth === 0) return i;
		}
	}
	return tokens.length - 1;
}

function splitTopLevelArgs(tokens, startIdx, endIdx) {
	const args = [];
	let cur = [];
	let depth = 0;
	for (let i = startIdx; i < endIdx; i++) {
		const t = tokens[i];
		if (t.type === 'punc' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
		else if (t.type === 'punc' && (t.value === ')' || t.value === ']' || t.value === '}')) depth--;
		if (t.type === 'punc' && t.value === ',' && depth === 0) {
			args.push(cur);
			cur = [];
		} else {
			cur.push(t);
		}
	}
	if (cur.length > 0) args.push(cur);
	return args;
}

/**
 * Evaluate constant path expressions:
 * - string literals
 * - template literals with folded const parts
 * - __dirname, import.meta.dirname, process.cwd()
 * - path.dirname(fileURLToPath(import.meta.url))
 * - path.join(...), path.resolve(...)
 * - pathToFileURL(X).href
 * - new URL('./x', import.meta.url)
 * - one-line path helper calls: helper('name')
 */
function evalPathExpr(exprTokens, relPath, constPaths, pathHelpers, depth = 0) {
	if (!exprTokens || exprTokens.length === 0 || depth > 8) return null;
	let toks = exprTokens;
	// Strip outer parens
	while (toks.length >= 2 && isPunc(toks[0], '(') && findMatching(toks, 0, '(', ')') === toks.length - 1) {
		toks = toks.slice(1, -1);
	}
	if (toks.length === 0) return null;

	const fileDir = path.posix.dirname(relPath);
	const dirVal = fileDir === '.' ? '.' : fileDir;

	// Single token: string, template, identifier
	if (toks.length === 1) {
		const t = toks[0];
		if (t.type === 'str' || t.type === 'tpl') return t.value;
		if (t.type === 'id') {
			if (t.value === '__dirname') return dirVal;
			if (constPaths.has(t.value)) return constPaths.get(t.value);
		}
		return null;
	}

	// Template literal with interpolations: tpl_head <expr> tpl_mid <expr> tpl_tail
	if (toks[0].type === 'tpl_head') {
		let out = toks[0].value;
		let idx = 1;
		while (idx < toks.length) {
			let nextPart = idx;
			let d = 0;
			while (nextPart < toks.length) {
				const tv = toks[nextPart];
				if (tv.type === 'punc' && (tv.value === '(' || tv.value === '[' || tv.value === '{')) d++;
				else if (tv.type === 'punc' && (tv.value === ')' || tv.value === ']' || tv.value === '}')) d--;
				else if (d === 0 && (tv.type === 'tpl_mid' || tv.type === 'tpl_tail')) break;
				nextPart++;
			}
			const subVal = evalPathExpr(toks.slice(idx, nextPart), relPath, constPaths, pathHelpers, depth + 1);
			if (subVal === null) return null;
			out += subVal;
			if (nextPart < toks.length) {
				out += toks[nextPart].value;
				if (toks[nextPart].type === 'tpl_tail') break;
				idx = nextPart + 1;
			} else {
				break;
			}
		}
		return out;
	}

	// import.meta.dirname / import.meta.url
	if (
		toks.length === 5 &&
		toks[0].value === 'import' && toks[1].value === '.' &&
		toks[2].value === 'meta' && toks[3].value === '.'
	) {
		if (toks[4].value === 'dirname') return dirVal;
		if (toks[4].value === 'url') return relPath;
	}

	// process.cwd()
	if (
		toks.length === 5 &&
		toks[0].value === 'process' && toks[1].value === '.' &&
		toks[2].value === 'cwd' && toks[3].value === '(' && toks[4].value === ')'
	) {
		return '.';
	}

	// pathToFileURL(X).href
	if (
		toks.length >= 5 &&
		toks[0].value === 'pathToFileURL' && toks[1].value === '(' &&
		toks[toks.length - 2].value === '.' && toks[toks.length - 1].value === 'href'
	) {
		const closeIdx = findMatching(toks, 1, '(', ')');
		if (closeIdx === toks.length - 3) {
			return evalPathExpr(toks.slice(2, closeIdx), relPath, constPaths, pathHelpers, depth + 1);
		}
	}

	// pathToFileURL(X) or fileURLToPath(X)
	if (
		toks.length >= 3 &&
		(toks[0].value === 'pathToFileURL' || toks[0].value === 'fileURLToPath') &&
		toks[1].value === '(' && findMatching(toks, 1, '(', ')') === toks.length - 1
	) {
		return evalPathExpr(toks.slice(2, -1), relPath, constPaths, pathHelpers, depth + 1);
	}

	// new URL('./x', import.meta.url)
	if (
		toks.length >= 5 && toks[0].value === 'new' && toks[1].value === 'URL' &&
		toks[2].value === '(' && findMatching(toks, 2, '(', ')') === toks.length - 1
	) {
		const args = splitTopLevelArgs(toks, 3, toks.length - 1);
		if (args.length >= 1) {
			const first = evalPathExpr(args[0], relPath, constPaths, pathHelpers, depth + 1);
			if (first) {
				if (args.length >= 2) {
					const base = evalPathExpr(args[1], relPath, constPaths, pathHelpers, depth + 1);
					if (base) {
						const baseDir = base === relPath ? dirVal : path.posix.dirname(base);
						return normalizePosix(baseDir === '.' ? first : `${baseDir}/${first}`);
					}
				}
				return first;
			}
		}
		return null;
	}

	// path.dirname(...) / path.join(...) / path.resolve(...) or direct dirname/join/resolve
	let callName = null;
	let openParen = -1;
	if (toks.length >= 5 && toks[0].value === 'path' && toks[1].value === '.' && toks[3].value === '(') {
		callName = toks[2].value;
		openParen = 3;
	} else if (toks.length >= 3 && toks[0].type === 'id' && toks[1].value === '(') {
		callName = toks[0].value;
		openParen = 1;
	}

	if (callName && openParen !== -1 && findMatching(toks, openParen, '(', ')') === toks.length - 1) {
		const args = splitTopLevelArgs(toks, openParen + 1, toks.length - 1);
		if (callName === 'dirname' && args.length === 1) {
			const v = evalPathExpr(args[0], relPath, constPaths, pathHelpers, depth + 1);
			if (v !== null) {
				const d = path.posix.dirname(v);
				return d || '.';
			}
		}
		if (callName === 'join' || callName === 'resolve') {
			const parts = [];
			for (const a of args) {
				const v = evalPathExpr(a, relPath, constPaths, pathHelpers, depth + 1);
				if (v === null) return null;
				parts.push(v);
			}
			const joined = normalizePosix(parts.join('/'));
			return joined === null ? '.' : joined;
		}
		// One-line path helper call
		if (pathHelpers.has(callName) && args.length === 1) {
			const helper = pathHelpers.get(callName);
			const argVal = evalPathExpr(args[0], relPath, constPaths, pathHelpers, depth + 1);
			if (argVal !== null) {
				const subMap = new Map(constPaths);
				subMap.set(helper.paramName, argVal);
				return evalPathExpr(helper.bodyTokens, relPath, subMap, pathHelpers, depth + 1);
			}
		}
	}

	return null;
}

/**
 * Parse a single JS/MJS/CJS/TS file into structured exports, imports, re-exports,
 * spawns, dynamicLoads, and scope-resolved use/call sites.
 */
export function parseFile(relPath, src, repoFilesSet = new Set()) {
	const tokens = tokenize(src);
	const len = tokens.length;

	const constPaths = new Map();
	const pathHelpers = new Map();
	const imports = []; // { target, spec, line, kind }
	const reexports = []; // { kind: 'named'|'star'|'starAs', target, imported, exported, line }
	const cjsSpreads = []; // { target, line }
	const exportsList = []; // { name, line, kind }
	const exportSet = new Set();
	const spawns = []; // { target, line }
	const dynamicLoads = []; // { line, kind }
	const importBindings = new Map(); // localName -> { kind: 'named'|'default'|'namespace'|'cjsObject', target, imported? }
	const uses = []; // { target, symbol, line, kind: 'call'|'ref', edgeKind }

	const addExport = (name, line, kind = 'value') => {
		if (!name || exportSet.has(name)) return;
		exportSet.add(name);
		exportsList.push({ name, line, kind });
	};

	const addImportEdge = (target, spec, line, kind) => {
		if (!target) return;
		imports.push({ target, spec, line, kind });
	};

	// Pass 1: Top-level declarations (imports, exports, const paths, one-line path helpers, require bindings)
	let braceDepth = 0;
	let i = 0;
	while (i < len) {
		const t = tokens[i];
		if (isPunc(t, '{')) {
			braceDepth++;
			i++;
			continue;
		}
		if (isPunc(t, '}')) {
			braceDepth = Math.max(0, braceDepth - 1);
			i++;
			continue;
		}

		// Top-level ESM import
		if (braceDepth === 0 && t.type === 'id' && t.value === 'import') {
			const line = t.line;
			const next = tokens[i + 1];
			// import(...) is dynamic import, not static import declaration
			if (next && next.value === '(') {
				i++;
				continue;
			}
			// import.meta
			if (next && next.value === '.') {
				i++;
				continue;
			}
			// TS `import type ...` -> skip to `from 'spec'` or `;`
			let j = i + 1;
			let isTypeOnly = false;
			if (tokens[j] && tokens[j].type === 'id' && tokens[j].value === 'type') {
				const afterType = tokens[j + 1];
				if (afterType && (afterType.value === '{' || afterType.value === '*' || afterType.type === 'id')) {
					isTypeOnly = true;
					j++;
				}
			}
			// Side-effect import 'spec'
			if (tokens[j] && tokens[j].type === 'str') {
				const spec = tokens[j].value;
				const target = resolveModuleTarget(relPath, spec, repoFilesSet);
				if (!isTypeOnly) addImportEdge(target, spec, line, 'import');
				i = j + 1;
				continue;
			}
			// Find `from 'spec'`
			let fromIdx = j;
			while (fromIdx < len && !(tokens[fromIdx].type === 'id' && tokens[fromIdx].value === 'from') && tokens[fromIdx].value !== ';') {
				fromIdx++;
			}
			if (fromIdx < len && tokens[fromIdx].value === 'from' && tokens[fromIdx + 1] && tokens[fromIdx + 1].type === 'str') {
				const spec = tokens[fromIdx + 1].value;
				const target = resolveModuleTarget(relPath, spec, repoFilesSet);
				if (!isTypeOnly && target) {
					addImportEdge(target, spec, line, 'import');
					// Parse clauses between j and fromIdx
					let k = j;
					while (k < fromIdx) {
						const tk = tokens[k];
						if (tk.value === ',') {
							k++;
							continue;
						}
						if (tk.value === '*' && tokens[k + 1] && tokens[k + 1].value === 'as' && tokens[k + 2] && tokens[k + 2].type === 'id') {
							importBindings.set(tokens[k + 2].value, { kind: 'namespace', target });
							k += 3;
							continue;
						}
						if (tk.value === '{') {
							const close = findMatching(tokens, k, '{', '}');
							let m = k + 1;
							while (m < close) {
								if (tokens[m].type === 'id' && tokens[m].value === 'type' && tokens[m + 1] && tokens[m + 1].type === 'id' && tokens[m + 1].value !== 'as') {
									m++; // TS inline type import
									while (m < close && tokens[m].value !== ',') m++;
									m++;
									continue;
								}
								if (tokens[m].type === 'id') {
									const imported = tokens[m].value;
									let local = imported;
									if (tokens[m + 1] && tokens[m + 1].value === 'as' && tokens[m + 2] && tokens[m + 2].type === 'id') {
										local = tokens[m + 2].value;
										m += 3;
									} else {
										m++;
									}
									importBindings.set(local, { kind: 'named', target, imported });
								} else {
									m++;
								}
							}
							k = close + 1;
							continue;
						}
						if (tk.type === 'id') {
							importBindings.set(tk.value, { kind: 'default', target, imported: 'default' });
							k++;
							continue;
						}
						k++;
					}
				}
				i = fromIdx + 2;
				continue;
			}
			i++;
			continue;
		}

		// Top-level ESM export
		if (braceDepth === 0 && t.type === 'id' && t.value === 'export') {
			const line = t.line;
			let j = i + 1;
			// TS `export type`
			if (tokens[j] && tokens[j].type === 'id' && tokens[j].value === 'type') {
				j++;
				if (tokens[j] && (tokens[j].value === '{' || tokens[j].type === 'id')) {
					// Skip type export
					i = j + 1;
					continue;
				}
			}
			if (tokens[j] && tokens[j].value === 'default') {
				addExport('default', line, 'default');
				i = j + 1;
				continue;
			}
			if (tokens[j] && tokens[j].value === '*') {
				// export * from 'spec' OR export * as ns from 'spec'
				let exported = null;
				let k = j + 1;
				if (tokens[k] && tokens[k].value === 'as' && tokens[k + 1] && tokens[k + 1].type === 'id') {
					exported = tokens[k + 1].value;
					k += 2;
				}
				if (tokens[k] && tokens[k].value === 'from' && tokens[k + 1] && tokens[k + 1].type === 'str') {
					const spec = tokens[k + 1].value;
					const target = resolveModuleTarget(relPath, spec, repoFilesSet);
					if (target) {
						addImportEdge(target, spec, line, 'reexport');
						if (exported) {
							addExport(exported, line, 'namespace');
							reexports.push({ kind: 'starAs', target, exported, line });
						} else {
							reexports.push({ kind: 'star', target, line });
						}
					}
					i = k + 2;
					continue;
				}
			}
			if (tokens[j] && tokens[j].value === '{') {
				const close = findMatching(tokens, j, '{', '}');
				const hasFrom = tokens[close + 1] && tokens[close + 1].value === 'from' && tokens[close + 2] && tokens[close + 2].type === 'str';
				const spec = hasFrom ? tokens[close + 2].value : null;
				const target = hasFrom ? resolveModuleTarget(relPath, spec, repoFilesSet) : null;
				if (target) addImportEdge(target, spec, line, 'reexport');
				let m = j + 1;
				while (m < close) {
					if (tokens[m].type === 'id') {
						const orig = tokens[m].value;
						let alias = orig;
						if (tokens[m + 1] && tokens[m + 1].value === 'as' && tokens[m + 2] && tokens[m + 2].type === 'id') {
							alias = tokens[m + 2].value;
							m += 3;
						} else {
							m++;
						}
						addExport(alias, line, 'named');
						if (target) {
							reexports.push({ kind: 'named', target, imported: orig, exported: alias, line });
						}
					} else {
						m++;
					}
				}
				i = hasFrom ? close + 3 : close + 1;
				continue;
			}
			if (tokens[j] && tokens[j].value === 'async') j++;
			if (tokens[j] && (tokens[j].value === 'function' || tokens[j].value === 'class')) {
				const kind = tokens[j].value;
				let nameIdx = j + 1;
				if (tokens[nameIdx] && tokens[nameIdx].value === '*') nameIdx++;
				if (tokens[nameIdx] && tokens[nameIdx].type === 'id') {
					addExport(tokens[nameIdx].value, line, kind);
				}
				i = nameIdx + 1;
				continue;
			}
			if (tokens[j] && (tokens[j].value === 'const' || tokens[j].value === 'let' || tokens[j].value === 'var')) {
				const k = j + 1;
				if (tokens[k] && tokens[k].type === 'id') {
					addExport(tokens[k].value, line, 'const');
				} else if (tokens[k] && (tokens[k].value === '{' || tokens[k].value === '[')) {
					const close = findMatching(tokens, k, tokens[k].value, tokens[k].value === '{' ? '}' : ']');
					for (let m = k + 1; m < close; m++) {
						if (tokens[m].type === 'id') {
							if (tokens[m + 1] && tokens[m + 1].value === ':' && tokens[m + 2] && tokens[m + 2].type === 'id') {
								addExport(tokens[m + 2].value, line, 'const');
								m += 2;
							} else {
								addExport(tokens[m].value, line, 'const');
							}
						}
					}
				}
				i = j; // Let const/let/var handler below also fold any constant path!
				continue;
			}
			i++;
			continue;
		}

		// Top-level const / let / var (constant path folding, path helpers, CJS require bindings)
		if (braceDepth === 0 && t.type === 'id' && (t.value === 'const' || t.value === 'let' || t.value === 'var')) {
			const k = i + 1;
			// Destructured require: const { a, b: c } = require(...)
			if (tokens[k] && tokens[k].value === '{') {
				const close = findMatching(tokens, k, '{', '}');
				if (
					tokens[close + 1] && tokens[close + 1].value === '=' &&
					tokens[close + 2] && tokens[close + 2].value === 'require' &&
					tokens[close + 3] && tokens[close + 3].value === '('
				) {
					const reqClose = findMatching(tokens, close + 3, '(', ')');
					const reqExpr = tokens.slice(close + 4, reqClose);
					const folded = evalPathExpr(reqExpr, relPath, constPaths, pathHelpers);
					const target = folded ? resolveModuleTarget(relPath, folded, repoFilesSet) : null;
					if (target) {
						addImportEdge(target, folded, t.line, 'require');
						for (let m = k + 1; m < close; m++) {
							if (tokens[m].type === 'id') {
								const imported = tokens[m].value;
								let local = imported;
								if (tokens[m + 1] && tokens[m + 1].value === ':' && tokens[m + 2] && tokens[m + 2].type === 'id') {
									local = tokens[m + 2].value;
									m += 2;
								}
								importBindings.set(local, { kind: 'named', target, imported });
							}
						}
					} else if (!folded) {
						dynamicLoads.push({ line: t.line, kind: 'require' });
					}
					i = reqClose + 1;
					continue;
				}
			}

			// Simple binding: const X = <expr>
			if (tokens[k] && tokens[k].type === 'id' && tokens[k + 1] && tokens[k + 1].value === '=') {
				const varName = tokens[k].value;
				const rhsStart = k + 2;
				// Find end of initializer (statement end at depth 0)
				let rhsEnd = rhsStart;
				let d = 0;
				while (rhsEnd < len) {
					const tk = tokens[rhsEnd];
					if (tk.type === 'punc' && (tk.value === '(' || tk.value === '[' || tk.value === '{')) d++;
					else if (tk.type === 'punc' && (tk.value === ')' || tk.value === ']' || tk.value === '}')) {
						if (d === 0) break;
						d--;
					} else if (d === 0 && tk.type === 'punc' && (tk.value === ';' || tk.value === ',')) {
						break;
					} else if (d === 0 && rhsEnd > rhsStart && tk.line > tokens[rhsEnd - 1].line && tk.type === 'id' && (tk.value === 'const' || tk.value === 'let' || tk.value === 'var' || tk.value === 'function' || tk.value === 'export' || tk.value === 'import' || tk.value === 'module')) {
						break;
					}
					rhsEnd++;
				}
				const rhs = tokens.slice(rhsStart, rhsEnd);

				// Check require(...)
				if (rhs.length >= 3 && rhs[0].value === 'require' && rhs[1].value === '(') {
					const reqClose = findMatching(rhs, 1, '(', ')');
					const folded = evalPathExpr(rhs.slice(2, reqClose), relPath, constPaths, pathHelpers);
					const target = folded ? resolveModuleTarget(relPath, folded, repoFilesSet) : null;
					if (target) {
						addImportEdge(target, folded, t.line, 'require');
						importBindings.set(varName, { kind: 'cjsObject', target });
					} else if (!folded) {
						dynamicLoads.push({ line: t.line, kind: 'require' });
					}
				} else if (
					// Check one-line arrow path helper: const p = (x) => path.join(...)
					rhs.length >= 5 && rhs[0].value === '(' &&
					rhs[1].type === 'id' && rhs[2].value === ')' && rhs[3].value === '=>' &&
					rhs[4].value !== '{'
				) {
					pathHelpers.set(varName, { paramName: rhs[1].value, bodyTokens: rhs.slice(4) });
				} else if (
					rhs.length >= 3 && rhs[0].type === 'id' && rhs[1].value === '=>' && rhs[2].value !== '{'
				) {
					pathHelpers.set(varName, { paramName: rhs[0].value, bodyTokens: rhs.slice(2) });
				} else {
					const folded = evalPathExpr(rhs, relPath, constPaths, pathHelpers);
					if (folded !== null) {
						constPaths.set(varName, folded);
					}
				}
				i = rhsEnd;
				continue;
			}
		}

		// CJS exports: module.exports = ... / module.exports.foo = ... / exports.foo = ...
		if (braceDepth === 0 && t.type === 'id' && t.value === 'module' && tokens[i + 1] && tokens[i + 1].value === '.' && tokens[i + 2] && tokens[i + 2].value === 'exports') {
			const line = t.line;
			if (tokens[i + 3] && tokens[i + 3].value === '.' && tokens[i + 4] && tokens[i + 4].type === 'id' && tokens[i + 5] && tokens[i + 5].value === '=') {
				addExport(tokens[i + 4].value, line, 'cjs');
				i += 6;
				continue;
			}
			if (tokens[i + 3] && tokens[i + 3].value === '=') {
				if (tokens[i + 4] && tokens[i + 4].value === '{') {
					const close = findMatching(tokens, i + 4, '{', '}');
					let m = i + 5;
					let innerD = 0;
					while (m < close) {
						const tm = tokens[m];
						if (tm.type === 'punc' && (tm.value === '{' || tm.value === '(' || tm.value === '[')) {
							innerD++;
							m++;
							continue;
						}
						if (tm.type === 'punc' && (tm.value === '}' || tm.value === ')' || tm.value === ']')) {
							innerD = Math.max(0, innerD - 1);
							m++;
							continue;
						}
						if (innerD === 0) {
							if (tm.value === '...' && tokens[m + 1] && tokens[m + 1].type === 'id') {
								const spreadName = tokens[m + 1].value;
								const b = importBindings.get(spreadName);
								if (b && b.target) {
									cjsSpreads.push({ target: b.target, line: tm.line });
								}
								m += 2;
								continue;
							}
							if (tm.type === 'id') {
								const nextTk = tokens[m + 1];
								if (nextTk && (nextTk.value === ',' || nextTk.value === '}' || nextTk.value === ':' || nextTk.value === '(')) {
									addExport(tm.value, tm.line, 'cjs');
								}
							}
						}
						m++;
					}
					i = close + 1;
					continue;
				}
				addExport('default', line, 'cjs');
				i += 4;
				continue;
			}
		}
		if (braceDepth === 0 && t.type === 'id' && t.value === 'exports' && tokens[i + 1] && tokens[i + 1].value === '.' && tokens[i + 2] && tokens[i + 2].type === 'id' && tokens[i + 3] && tokens[i + 3].value === '=') {
			addExport(tokens[i + 2].value, t.line, 'cjs');
			i += 4;
			continue;
		}

		i++;
	}

	// Pass 2: Full-file scan for dynamic import(), bare require(), spawn*(), and scope-aware use/call sites.
	const scopes = [new Set()];
	const isShadowed = (name) => {
		for (let s = scopes.length - 1; s >= 1; s--) {
			if (scopes[s].has(name)) return true;
		}
		return false;
	};
	const declareInCurrentScope = (name) => {
		if (scopes.length > 1 && name) scopes[scopes.length - 1].add(name);
	};

	const seenUseKey = new Set();
	const recordUse = (target, symbol, line, kind, edgeKind) => {
		const key = `${target}\0${symbol}\0${line}\0${edgeKind}`;
		if (seenUseKey.has(key)) return;
		seenUseKey.add(key);
		uses.push({ target, symbol, line, kind, edgeKind });
	};

	let pendingParams = null;
	let inImportDecl = false;
	for (let p = 0; p < len; p++) {
		const t = tokens[p];
		const prev = p > 0 ? tokens[p - 1] : null;
		const next = p + 1 < len ? tokens[p + 1] : null;

		if (isPunc(t, '{')) {
			const nextScope = new Set(pendingParams || []);
			pendingParams = null;
			scopes.push(nextScope);
			continue;
		}
		if (isPunc(t, '}')) {
			if (scopes.length > 1) scopes.pop();
			continue;
		}

		// Track top-level ESM import declarations so named bindings inside `import { a } from '...'`
		// are not falsely recorded as identifier references.
		if (inImportDecl) {
			if (scopes.length === 1 && (t.type === 'str' || isPunc(t, ';'))) {
				inImportDecl = false;
			}
			continue;
		}
		if (scopes.length === 1 && t.type === 'id' && t.value === 'import' && (!next || (next.value !== '(' && next.value !== '.'))) {
			inImportDecl = true;
			continue;
		}

		// Capture function parameters for the next `{`
		if (t.type === 'id' && t.value === 'function') {
			let q = p + 1;
			if (tokens[q] && tokens[q].value === '*') q++;
			if (tokens[q] && tokens[q].type === 'id') {
				declareInCurrentScope(tokens[q].value);
				q++;
			}
			if (tokens[q] && tokens[q].value === '(') {
				const close = findMatching(tokens, q, '(', ')');
				const params = [];
				for (let m = q + 1; m < close; m++) {
					if (tokens[m].type === 'id' && (!tokens[m - 1] || tokens[m - 1].value !== '.')) {
						params.push(tokens[m].value);
					}
				}
				pendingParams = params;
			}
			continue;
		}

		// Local declarations inside nested scopes shadow imported bindings
		if (scopes.length > 1 && t.type === 'id' && (t.value === 'const' || t.value === 'let' || t.value === 'var' || t.value === 'class')) {
			if (next && next.type === 'id') {
				declareInCurrentScope(next.value);
			} else if (next && (next.value === '{' || next.value === '[')) {
				const close = findMatching(tokens, p + 1, next.value, next.value === '{' ? '}' : ']');
				for (let m = p + 2; m < close; m++) {
					if (tokens[m].type === 'id') {
						if (tokens[m + 1] && tokens[m + 1].value === ':' && tokens[m + 2] && tokens[m + 2].type === 'id') {
							declareInCurrentScope(tokens[m + 2].value);
							m += 2;
						} else {
							declareInCurrentScope(tokens[m].value);
						}
					}
				}
			}
			continue;
		}

		// Dynamic import(expr)
		if (t.type === 'id' && t.value === 'import' && next && next.value === '(') {
			const close = findMatching(tokens, p + 1, '(', ')');
			const folded = evalPathExpr(tokens.slice(p + 2, close), relPath, constPaths, pathHelpers);
			const target = folded ? resolveModuleTarget(relPath, folded, repoFilesSet) : null;
			if (target) {
				addImportEdge(target, folded, t.line, 'dynamic-folded');
			} else {
				dynamicLoads.push({ line: t.line, kind: 'import' });
			}
			continue;
		}

		// Bare require(expr) not already handled
		if (t.type === 'id' && t.value === 'require' && next && next.value === '(' && (!prev || prev.value !== '.')) {
			const close = findMatching(tokens, p + 1, '(', ')');
			const folded = evalPathExpr(tokens.slice(p + 2, close), relPath, constPaths, pathHelpers);
			const target = folded ? resolveModuleTarget(relPath, folded, repoFilesSet) : null;
			if (target) {
				addImportEdge(target, folded, t.line, 'require');
			} else if (!folded) {
				dynamicLoads.push({ line: t.line, kind: 'require' });
			}
			continue;
		}

		// Spawn / child_process calls (B3)
		if (t.type === 'id' && SPAWN_FNS.has(t.value) && next && next.value === '(') {
			const close = findMatching(tokens, p + 1, '(', ')');
			const args = splitTopLevelArgs(tokens, p + 2, close);
			const checkExprForSpawn = (expr) => {
				const folded = evalPathExpr(expr, relPath, constPaths, pathHelpers);
				if (folded) {
					const target = resolveModuleTarget(relPath, folded, repoFilesSet);
					if (target) spawns.push({ target, line: t.line });
				}
			};
			for (const arg of args) {
				if (arg.length >= 2 && arg[0].value === '[') {
					const arrClose = findMatching(arg, 0, '[', ']');
					const items = splitTopLevelArgs(arg, 1, arrClose);
					for (const item of items) checkExprForSpawn(item);
				} else {
					checkExprForSpawn(arg);
				}
			}
		}

		// Scope-resolved identifier references to imported bindings
		if (t.type !== 'id' || SKIP_IDENT_KEYWORDS.has(t.value)) continue;
		if (prev && (prev.value === '.' || prev.value === '?.')) continue;
		if (next && next.value === ':' && prev && (prev.value === '{' || prev.value === ',')) continue;
		if (prev && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'function' || prev.value === 'class')) continue;

		const binding = importBindings.get(t.value);
		if (!binding || isShadowed(t.value)) continue;

		if (binding.kind === 'named') {
			const isCall = Boolean(next && next.value === '(');
			recordUse(binding.target, binding.imported, t.line, isCall ? 'call' : 'ref', 'named');
		} else if (binding.kind === 'namespace' || binding.kind === 'cjsObject') {
			if (next && (next.value === '.' || next.value === '?.') && tokens[p + 2] && tokens[p + 2].type === 'id') {
				const prop = tokens[p + 2].value;
				const isCall = Boolean(tokens[p + 3] && tokens[p + 3].value === '(');
				recordUse(binding.target, prop, t.line, isCall ? 'call' : 'ref', binding.kind);
			}
		} else if (binding.kind === 'default') {
			if (next && (next.value === '.' || next.value === '?.') && tokens[p + 2] && tokens[p + 2].type === 'id') {
				const prop = tokens[p + 2].value;
				const isCall = Boolean(tokens[p + 3] && tokens[p + 3].value === '(');
				recordUse(binding.target, prop, t.line, isCall ? 'call' : 'ref', 'cjsObject');
			} else {
				const isCall = Boolean(next && next.value === '(');
				recordUse(binding.target, 'default', t.line, isCall ? 'call' : 'ref', 'default');
			}
		}
	}

	// Deduplicate imports & spawns
	const uniqImports = [];
	const impSeen = new Set();
	for (const imp of imports) {
		const k = `${imp.target}\0${imp.kind}`;
		if (!impSeen.has(k)) {
			impSeen.add(k);
			uniqImports.push(imp);
		}
	}
	const uniqSpawns = [];
	const spSeen = new Set();
	for (const sp of spawns) {
		const k = `${sp.target}\0${sp.line}`;
		if (!spSeen.has(k)) {
			spSeen.add(k);
			uniqSpawns.push(sp);
		}
	}

	return {
		exports: exportsList,
		imports: uniqImports,
		reexports,
		cjsSpreads,
		spawns: uniqSpawns,
		dynamicLoads,
		uses,
	};
}

// ============================================================================
// B2: Git Discovery, .git/index Binary Reader & Clean-HEAD Pack Cache
// ============================================================================

function runGit(cwd, args, opts = {}) {
	const r = safeSpawn.gitRead(cwd, ['-c', 'core.quotePath=false', ...args], {
		encoding: opts.buffer ? null : 'utf8',
		maxBuffer: 16 * 1024 * 1024,
	});
	if (r.status !== 0) return null;
	return opts.buffer ? r.stdout : (r.stdout || '');
}

function hasSymlinkAncestor(absPath) {
	if (typeof absPath !== 'string' || !absPath) return true;
	let cur = path.resolve(absPath);
	for (;;) {
		try {
			const st = fs.lstatSync(cur);
			if (st.isSymbolicLink()) return true;
		} catch (err) {
			if (!err || err.code !== 'ENOENT') return true;
		}
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return false;
}

function checkCommonDir(dirPath) {
	if (typeof dirPath !== 'string' || !dirPath) return false;
	const abs = path.resolve(dirPath);
	if (hasSymlinkAncestor(abs)) return false;
	const st = lstatSafeNoLink(abs);
	return st.ok && st.stat.isDirectory();
}

function discoverGit(rootDir) {
	const out = runGit(rootDir, ['rev-parse', '--show-toplevel', '--git-common-dir', '--git-dir', 'HEAD']);
	if (!out) return null;
	const lines = out.trim().split(/\r?\n/);
	if (lines.length < 4) return null;
	const [top, commonDir, gitDir, headSha] = lines;
	if (!/^[0-9a-f]{40}$/.test(headSha)) return null;
	const absCommon = path.resolve(rootDir, commonDir);
	const absGit = path.resolve(rootDir, gitDir);
	return {
		repoRoot: path.resolve(top),
		commonDir: checkCommonDir(absCommon) ? absCommon : null,
		gitDir: checkCommonDir(absGit) ? absGit : null,
		headSha,
	};
}

/**
 * Direct binary reader for .git/index (v2 and v3).
 * Returns Map<relPath, { mtimeSec, size, sha1 }> or null on v4 / unsupported.
 */
function readGitIndex(gitDir) {
	if (!checkCommonDir(gitDir)) return null;
	const idxPath = path.join(gitDir, 'index');
	const st = lstatSafeNoLink(idxPath);
	if (!st.ok || !st.stat.isFile()) return null;
	let buf;
	try {
		buf = fs.readFileSync(idxPath);
	} catch {
		return null;
	}
	if (buf.length < 12) return null;
	if (buf.toString('ascii', 0, 4) !== 'DIRC') return null;
	const version = buf.readUInt32BE(4);
	if (version !== 2 && version !== 3) return null; // v4 falls back cleanly
	const count = buf.readUInt32BE(8);
	const entries = new Map();
	let off = 12;
	for (let e = 0; e < count; e++) {
		if (off + 62 > buf.length) return null;
		const mtimeSec = buf.readUInt32BE(off + 8);
		const size = buf.readUInt32BE(off + 36);
		const sha1 = buf.subarray(off + 40, off + 60).toString('hex');
		const flags = buf.readUInt16BE(off + 60);
		let nameOff = off + 62;
		if (version === 3 && (flags & 0x4000)) {
			nameOff += 2;
		}
		const nul = buf.indexOf(0, nameOff);
		if (nul === -1) return null;
		const relPath = buf.toString('utf8', nameOff, nul);
		const entryLen = (nul - off) + 1;
		off += Math.ceil(entryLen / 8) * 8;
		entries.set(relPath, { mtimeSec, size, sha1 });
	}
	return entries;
}

function readCleanHeadBlob(repoRoot, relPath) {
	// Neon R3: Check blob size BEFORE reading content to enforce >512 KB HEAD blob fallback.
	const sizeStr = runGit(repoRoot, ['cat-file', '-s', `HEAD:${relPath}`]);
	if (sizeStr === null) return { ok: false, reason: 'missing' };
	const size = Number(sizeStr.trim());
	if (!Number.isFinite(size) || size > MAX_FILE_BYTES) {
		return { ok: false, reason: 'size_cap', size };
	}
	const buf = runGit(repoRoot, ['cat-file', '-p', `HEAD:${relPath}`], { buffer: true });
	if (!buf) return { ok: false, reason: 'read_error' };
	if (buf.length > MAX_FILE_BYTES) return { ok: false, reason: 'size_cap', size: buf.length };
	return { ok: true, buf, sha1: gitBlobSha(buf), size: buf.length };
}

function readCleanCachePack(commonDir, headSha) {
	if (!checkCommonDir(commonDir)) {
		return { status: 'refused', dirUnsafe: true, shards: null };
	}
	const cacheDir = path.join(commonDir, 'kit-code-map');
	const dirCheck = lstatSafeNoLink(cacheDir);
	if (dirCheck.code === 'SYMLINK') {
		return { status: 'refused', dirUnsafe: true, shards: null };
	}
	if (!dirCheck.ok) {
		return { status: 'miss', dirUnsafe: false, shards: null };
	}
	if (!dirCheck.stat.isDirectory()) {
		return { status: 'refused', dirUnsafe: true, shards: null };
	}
	const packPath = path.join(cacheDir, `map.${headSha.slice(0, 8)}.json`);
	const fileCheck = lstatSafeNoLink(packPath);
	if (fileCheck.code === 'ENOENT') {
		return { status: 'miss', dirUnsafe: false, shards: null };
	}
	if (!fileCheck.ok || !fileCheck.stat.isFile() || fileCheck.stat.nlink !== 1) {
		return { status: 'refused', dirUnsafe: false, shards: null };
	}
	try {
		const raw = fs.readFileSync(packPath, 'utf8');
		const nl = raw.indexOf('\n');
		if (nl === -1) return { status: 'refused', dirUnsafe: false, shards: null };
		const headerLine = raw.slice(0, nl);
		const payloadLine = raw.slice(nl + 1).replace(/\r?\n$/, '');
		const header = JSON.parse(headerLine);
		if (!header || header.version !== CACHE_VERSION || header.headSha !== headSha) {
			return { status: 'refused', dirUnsafe: false, shards: null };
		}
		if (typeof header.sha256 !== 'string' || sha256Hex(payloadLine) !== header.sha256) {
			return { status: 'refused', dirUnsafe: false, shards: null };
		}
		const payload = JSON.parse(payloadLine);
		if (!payload || typeof payload.files !== 'object' || payload.files === null) {
			return { status: 'refused', dirUnsafe: false, shards: null };
		}
		return { status: 'hit', dirUnsafe: false, shards: payload.files, packPath };
	} catch {
		return { status: 'refused', dirUnsafe: false, shards: null };
	}
}

function writeCleanCachePack(commonDir, headSha, cleanShards) {
	if (!checkCommonDir(commonDir)) return false;
	const cacheDir = path.join(commonDir, 'kit-code-map');
	const dirCheck = lstatSafeNoLink(cacheDir);
	if (dirCheck.code === 'SYMLINK') return false;
	if (dirCheck.code === 'ENOENT') {
		try {
			fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
		} catch {
			return false;
		}
	} else if (!dirCheck.ok || !dirCheck.stat.isDirectory()) {
		return false;
	}
	// Re-verify after mkdir
	const verifyDir = lstatSafeNoLink(cacheDir);
	if (!verifyDir.ok || !verifyDir.stat.isDirectory()) return false;

	const packPath = path.join(cacheDir, `map.${headSha.slice(0, 8)}.json`);
	const existing = lstatSafeNoLink(packPath);
	if (existing.code !== 'ENOENT' && (!existing.ok || !existing.stat.isFile() || existing.stat.nlink !== 1)) {
		return false;
	}

	const sortedFiles = {};
	for (const k of Object.keys(cleanShards).sort()) {
		sortedFiles[k] = cleanShards[k];
	}
	const payloadLine = JSON.stringify({ files: sortedFiles });
	const headerLine = JSON.stringify({
		version: CACHE_VERSION,
		headSha,
		sha256: sha256Hex(payloadLine),
	});
	const content = `${headerLine}\n${payloadLine}\n`;

	const tmpName = `.map.${headSha.slice(0, 8)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	const tmpPath = path.join(cacheDir, tmpName);
	try {
		fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
		fs.renameSync(tmpPath, packPath);
		return true;
	} catch {
		try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
		return false;
	}
}

function walkCodeFiles(rootDir) {
	const out = [];
	const walk = (rel) => {
		const abs = rel ? path.join(rootDir, ...rel.split('/')) : rootDir;
		let entries;
		try {
			entries = fs.readdirSync(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of entries) {
			if (SKIP_DIRS.has(ent.name)) continue;
			const childRel = rel ? `${rel}/${ent.name}` : ent.name;
			const st = safeStat(rootDir, childRel);
			if (!st.ok) continue;
			if (st.stat.isDirectory()) {
				walk(childRel);
			} else if (st.stat.isFile() && CODE_EXTS.has(path.posix.extname(childRel))) {
				out.push(childRel);
			}
		}
	};
	walk('');
	return out.sort();
}

// ============================================================================
// Graph Linking (Re-exports, CJS Spreads, Reverse Callers)
// ============================================================================

function linkGraph(parsedFiles) {
	const files = {};
	for (const [rel, data] of Object.entries(parsedFiles)) {
		files[rel] = {
			...data,
			resolvedExports: new Map(),
		};
	}

	// Resolve exports including reexports (named, star, starAs) & cjsSpreads with cycle protection
	const resolveFileExports = (rel, visiting = new Set()) => {
		const info = files[rel];
		if (!info) return new Map();
		if (info._resolvedDone) return info.resolvedExports;
		if (visiting.has(rel)) return info.resolvedExports;
		visiting.add(rel);

		const map = info.resolvedExports;
		// Own direct exports
		for (const exp of info.exports) {
			if (!map.has(exp.name)) {
				map.set(exp.name, { defFile: rel, defSymbol: exp.name, line: exp.line });
			}
		}
		// Re-exports
		for (const re of info.reexports || []) {
			if (re.kind === 'named') {
				const targetMap = resolveFileExports(re.target, visiting);
				const resolved = targetMap.get(re.imported);
				map.set(re.exported, resolved || { defFile: re.target, defSymbol: re.imported, line: re.line });
			} else if (re.kind === 'star') {
				const targetMap = resolveFileExports(re.target, visiting);
				for (const [k, v] of targetMap.entries()) {
					if (k !== 'default' && !map.has(k)) map.set(k, v);
				}
			} else if (re.kind === 'starAs') {
				map.set(re.exported, { defFile: re.target, defSymbol: '*', line: re.line });
			}
		}
		// CJS spreads: module.exports = { ...base }
		for (const sp of info.cjsSpreads || []) {
			const targetMap = resolveFileExports(sp.target, visiting);
			for (const [k, v] of targetMap.entries()) {
				if (k !== 'default' && !map.has(k)) map.set(k, v);
			}
		}

		visiting.delete(rel);
		info._resolvedDone = true;
		return map;
	};

	for (const rel of Object.keys(files)) {
		resolveFileExports(rel);
	}

	// Build reverse indexes:
	// callersBySymbol: "file#symbol" -> [{ file, line, kind, edgeKind }]
	// importersByFile: "file" -> Set<callerFile>
	// spawnersByFile: "file" -> [{ file, line }]
	// exportersByName: "symbol" -> [{ file, symbol, line }]
	const callersBySymbol = new Map();
	const importersByFile = new Map();
	const spawnersByFile = new Map();
	const exportersByName = new Map();

	for (const [rel, info] of Object.entries(files)) {
		for (const exp of info.exports) {
			if (!exportersByName.has(exp.name)) exportersByName.set(exp.name, []);
			exportersByName.get(exp.name).push({ file: rel, symbol: exp.name, line: exp.line });
		}
		for (const imp of info.imports) {
			if (!importersByFile.has(imp.target)) importersByFile.set(imp.target, new Set());
			importersByFile.get(imp.target).add(rel);
		}
		for (const sp of info.spawns) {
			if (!spawnersByFile.has(sp.target)) spawnersByFile.set(sp.target, []);
			spawnersByFile.get(sp.target).push({ file: rel, line: sp.line });
		}
		for (const u of info.uses) {
			const targetInfo = files[u.target];
			let defFile = u.target;
			let defSymbol = u.symbol;
			if (targetInfo && targetInfo.resolvedExports.has(u.symbol)) {
				const resolved = targetInfo.resolvedExports.get(u.symbol);
				defFile = resolved.defFile;
				defSymbol = resolved.defSymbol;
			}
			const key = `${defFile}#${defSymbol}`;
			if (!callersBySymbol.has(key)) callersBySymbol.set(key, []);
			callersBySymbol.get(key).push({
				file: rel,
				line: u.line,
				kind: u.kind,
				edgeKind: u.edgeKind,
			});
		}
	}

	// Sort callers deterministically
	for (const list of callersBySymbol.values()) {
		list.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
	}

	return {
		files,
		callersBySymbol,
		importersByFile,
		spawnersByFile,
		exportersByName,
	};
}

/**
 * Build or load the code map for rootDir.
 * Clean HEAD shards live in <commonDir>/kit-code-map/map.<headSha8>.json.
 * Dirty working-tree edits & untracked files are overlaid in memory only.
 */
export function buildCodeMap(rootDir, opts = {}) {
	const absRoot = path.resolve(rootDir || process.cwd());
	if (isCodeMapDisabled(absRoot)) {
		return { ok: true, disabled: true, reason: 'codeMap.mode is off', rootDir: absRoot };
	}

	const useCache = opts.useCache !== false;
	const gitInfo = discoverGit(absRoot);
	if (gitInfo && gitInfo.repoRoot !== absRoot && isCodeMapDisabled(gitInfo.repoRoot)) {
		return { ok: true, disabled: true, reason: 'codeMap.mode is off', rootDir: gitInfo.repoRoot };
	}
	const skippedFiles = {};
	const cacheStats = {
		hit: false,
		refused: false,
		reusedCount: 0,
		parsedCount: 0,
		dirtyCount: 0,
		packPath: null,
	};

	const parsedFiles = {};

	if (gitInfo && useCache) {
		const cacheRes = readCleanCachePack(gitInfo.commonDir, gitInfo.headSha);
		if (cacheRes.status === 'refused') cacheStats.refused = true;
		if (cacheRes.status === 'hit') {
			cacheStats.hit = true;
			cacheStats.packPath = cacheRes.packPath;
		}

		// List tracked code files and their HEAD blob SHAs (NUL-delimited for non-ASCII safety)
		const headTreeOut = runGit(gitInfo.repoRoot, ['ls-tree', '-r', '-z', 'HEAD']) || '';
		const headFiles = [];
		const headBlobShas = new Map();
		for (const rec of headTreeOut.split('\0')) {
			if (!rec) continue;
			const tab = rec.indexOf('\t');
			if (tab === -1) continue;
			const meta = rec.slice(0, tab).split(' ');
			const blobSha = meta[2] || null;
			const rel = rec.slice(tab + 1);
			if (!rel || !CODE_EXTS.has(path.posix.extname(rel)) || SECRET_FILE.test(rel)) continue;
			headFiles.push(rel);
			if (blobSha) headBlobShas.set(rel, blobSha);
		}

		// List untracked code files (NUL-delimited)
		const untrackedOut = runGit(gitInfo.repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']) || '';
		const untrackedFiles = untrackedOut
			.split('\0')
			.filter((f) => f && CODE_EXTS.has(path.posix.extname(f)) && !SECRET_FILE.test(f));

		// Determine modified/added/renamed/deleted files vs HEAD via git status --porcelain -z -uno
		const dirtySet = new Set();
		const statusOut = runGit(gitInfo.repoRoot, ['status', '--porcelain', '-z', '-uno']) || '';
		const statusTokens = statusOut.split('\0');
		for (let i = 0; i < statusTokens.length; i++) {
			const tok = statusTokens[i];
			if (tok.length < 4) continue;
			const xy = tok.slice(0, 2);
			const rel = tok.slice(3);
			if (rel) dirtySet.add(rel);
			if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
				const orig = statusTokens[i + 1];
				if (orig) dirtySet.add(orig);
				i++;
			}
		}

		const headFilesSet = new Set(headFiles);
		const stagedNonHeadFiles = [];
		for (const rel of dirtySet) {
			if (!headFilesSet.has(rel) && CODE_EXTS.has(path.posix.extname(rel)) && !SECRET_FILE.test(rel)) {
				stagedNonHeadFiles.push(rel);
			}
		}

		const allRepoFiles = new Set([...headFiles, ...untrackedFiles, ...stagedNonHeadFiles]);
		const indexMap = readGitIndex(gitInfo.gitDir);

		const cleanShards = cacheRes.status === 'hit' ? { ...cacheRes.shards } : {};
		let needWritePack = cacheRes.status !== 'hit' && !cacheRes.dirUnsafe;

		for (const rel of headFiles) {
			const expectedBlobSha = headBlobShas.get(rel) || null;
			let cached = cleanShards[rel] || null;
			if (cached && cached.blobSha && expectedBlobSha && cached.blobSha !== expectedBlobSha) {
				cached = null;
				delete cleanShards[rel];
				needWritePack = !cacheRes.dirUnsafe;
			}
			const isDirty = dirtySet.has(rel);

			// Clean-HEAD shard
			let cleanShard = cached;
			if (!cleanShard) {
				if (!isDirty) {
					const st = safeStat(gitInfo.repoRoot, rel);
					if (st.ok && st.stat.isFile()) {
						if (st.stat.size > MAX_FILE_BYTES) {
							cleanShard = { blobSha: null, size: st.stat.size, skipped: 'size_cap' };
						} else {
							const buf = fs.readFileSync(st.absPath);
							const idx = indexMap ? indexMap.get(rel) : null;
							const sha = expectedBlobSha || (
								(idx && idx.size === st.stat.size && idx.mtimeSec === Math.floor(st.stat.mtimeMs / 1000))
									? idx.sha1
									: gitBlobSha(buf)
							);
							cleanShard = {
								blobSha: sha,
								size: buf.length,
								parsed: parseFile(rel, buf.toString('utf8'), allRepoFiles),
							};
							cacheStats.parsedCount++;
						}
						cleanShards[rel] = cleanShard;
						needWritePack = !cacheRes.dirUnsafe;
					}
				} else {
					// Dirty file during cold/rebuild: read clean HEAD blob so pack stays pure clean HEAD
					const blob = readCleanHeadBlob(gitInfo.repoRoot, rel);
					if (blob.ok) {
						cleanShard = {
							blobSha: blob.sha1,
							size: blob.size,
							parsed: parseFile(rel, blob.buf.toString('utf8'), allRepoFiles),
						};
						cacheStats.parsedCount++;
					} else if (blob.reason === 'size_cap') {
						cleanShard = { blobSha: null, size: blob.size || 0, skipped: 'size_cap' };
					}
					if (cleanShard) {
						cleanShards[rel] = cleanShard;
						needWritePack = !cacheRes.dirUnsafe;
					}
				}
			} else if (!isDirty) {
				cacheStats.reusedCount++;
			}

			// Apply to live map: dirty overlay in memory, else clean shard
			if (isDirty) {
				cacheStats.dirtyCount++;
				const st = safeStat(gitInfo.repoRoot, rel);
				if (!st.ok) {
					if (st.code !== 'NOT_FOUND') skippedFiles[rel] = st.code;
					continue;
				}
				if (st.stat.isFile()) {
					if (st.stat.size > MAX_FILE_BYTES) {
						skippedFiles[rel] = 'size_cap';
					} else {
						const src = fs.readFileSync(st.absPath, 'utf8');
						parsedFiles[rel] = parseFile(rel, src, allRepoFiles);
					}
				}
			} else if (cleanShard) {
				if (cleanShard.skipped) {
					skippedFiles[rel] = cleanShard.skipped;
				} else if (cleanShard.parsed) {
					parsedFiles[rel] = cleanShard.parsed;
				}
			}
		}

		// Write clean-HEAD pack atomically if needed and cache dir is safe
		if (needWritePack && !cacheRes.dirUnsafe) {
			writeCleanCachePack(gitInfo.commonDir, gitInfo.headSha, cleanShards);
		}

		// Overlay untracked and staged non-HEAD files in memory only
		const overlayExtra = new Set([...untrackedFiles, ...stagedNonHeadFiles]);
		for (const rel of overlayExtra) {
			const st = safeStat(gitInfo.repoRoot, rel);
			if (!st.ok || !st.stat.isFile()) {
				if (!st.ok && st.code !== 'NOT_FOUND') skippedFiles[rel] = st.code;
				continue;
			}
			if (st.stat.size > MAX_FILE_BYTES) {
				skippedFiles[rel] = 'size_cap';
				continue;
			}
			cacheStats.dirtyCount++;
			const src = fs.readFileSync(st.absPath, 'utf8');
			parsedFiles[rel] = parseFile(rel, src, allRepoFiles);
		}
	} else {
		// Non-git or useCache: false -> direct safe walk
		const codeFiles = walkCodeFiles(absRoot);
		const fileSet = new Set(codeFiles);
		for (const rel of codeFiles) {
			const st = safeStat(absRoot, rel);
			if (!st.ok || !st.stat.isFile()) continue;
			if (st.stat.size > MAX_FILE_BYTES) {
				skippedFiles[rel] = 'size_cap';
				continue;
			}
			const src = fs.readFileSync(st.absPath, 'utf8');
			parsedFiles[rel] = parseFile(rel, src, fileSet);
			cacheStats.parsedCount++;
		}
	}

	const graph = linkGraph(parsedFiles);
	return {
		ok: true,
		disabled: false,
		rootDir: gitInfo ? gitInfo.repoRoot : absRoot,
		headSha: gitInfo ? gitInfo.headSha : null,
		cache: cacheStats,
		skippedFiles,
		...graph,
	};
}

// ============================================================================
// Target Resolution (file, file#symbol, bare symbol, SECRET_PATH, AMBIGUOUS, NOT_FOUND)
// ============================================================================

function resolveTarget(map, rawTarget) {
	if (typeof rawTarget !== 'string' || rawTarget.trim() === '') {
		return { ok: false, code: 'NOT_FOUND', message: 'NOT FOUND: empty target' };
	}
	const spec = rawTarget.trim();
	const hashIdx = spec.indexOf('#');
	const filePart = hashIdx === -1 ? spec : spec.slice(0, hashIdx);
	const symPart = hashIdx === -1 ? null : spec.slice(hashIdx + 1);

	// Check for path-like input (contains /, \, ., :, or secret pattern)
	const looksLikePath = hashIdx !== -1 || filePart.includes('/') || filePart.includes('\\') || filePart.includes('.') || filePart.includes(':') || SECRET_FILE.test(filePart);

	if (looksLikePath) {
		const st = safeStat(map.rootDir, filePart);
		if (!st.ok && (st.code === 'SECRET_PATH' || st.code === 'TRAVERSAL' || st.code === 'INVALID_PATH' || st.code === 'SYMLINK')) {
			return { ok: false, code: st.code, message: `${st.code}: ${st.reason}` };
		}
		const norm = st.ok ? st.relPath : filePart.replace(/^\.\//, '');
		const fileInfo = map.files[norm];
		if (!fileInfo) {
			return { ok: false, code: 'NOT_FOUND', message: `NOT FOUND: ${spec}` };
		}
		if (symPart) {
			const hasOwn = fileInfo.exports.some((e) => e.name === symPart) || fileInfo.resolvedExports.has(symPart);
			if (!hasOwn) {
				return { ok: false, code: 'NOT_FOUND', message: `NOT FOUND: symbol ${symPart} in ${norm}` };
			}
			const resolved = fileInfo.resolvedExports.get(symPart);
			return {
				ok: true,
				file: resolved ? resolved.defFile : norm,
				symbol: resolved ? resolved.defSymbol : symPart,
				queryFile: norm,
			};
		}
		return { ok: true, file: norm, symbol: null, queryFile: norm };
	}

	// Bare symbol lookup across all exporters
	const candidates = map.exportersByName.get(filePart) || [];
	if (candidates.length === 0) {
		return { ok: false, code: 'NOT_FOUND', message: `NOT FOUND: ${spec}` };
	}
	if (candidates.length > 1) {
		return {
			ok: false,
			code: 'AMBIGUOUS',
			message: `AMBIGUOUS: ${filePart} exported by ${candidates.map((c) => `${c.file}#${c.symbol}`).join(', ')}`,
			candidates: candidates.map((c) => `${c.file}#${c.symbol}`),
		};
	}
	return { ok: true, file: candidates[0].file, symbol: candidates[0].symbol, queryFile: candidates[0].file };
}

// ============================================================================
// B3: Spawn-Aware K150 Advisory Test Ranker
// ============================================================================

function isTestFile(relPath) {
	return /^tests\/.*\.test\.(mjs|cjs|js|ts)$/.test(relPath) || /\.test\.(mjs|cjs|js|ts)$/.test(relPath);
}

function getCallersForTarget(map, file, symbol) {
	if (symbol) {
		return map.callersBySymbol.get(`${file}#${symbol}`) || [];
	}
	const out = [];
	const info = map.files[file];
	if (info) {
		for (const exp of info.exports) {
			const list = map.callersBySymbol.get(`${file}#${exp.name}`) || [];
			for (const c of list) out.push({ ...c, symbol: exp.name });
		}
	}
	// Also include side-effect / direct importers without symbol calls
	const importers = map.importersByFile.get(file) || new Set();
	const haveFiles = new Set(out.map((c) => c.file));
	for (const impFile of importers) {
		if (!haveFiles.has(impFile)) {
			const impEntry = (map.files[impFile]?.imports || []).find((x) => x.target === file);
			out.push({ file: impFile, line: impEntry ? impEntry.line : 1, kind: 'import', edgeKind: 'import' });
		}
	}
	// Also include spawners
	for (const sp of map.spawnersByFile.get(file) || []) {
		out.push({ file: sp.file, line: sp.line, kind: 'spawn', edgeKind: 'spawn' });
	}
	out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
	return out;
}

export function queryTests(map, targetOrList, opts = {}) {
	if (map.disabled) return { ok: true, disabled: true, reason: map.reason, advisory: true, tests: [] };
	const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? opts.limit : 2;
	const targets = Array.isArray(targetOrList) ? targetOrList : [targetOrList];
	const resolvedTargets = [];
	for (const t of targets) {
		const res = resolveTarget(map, t);
		if (!res.ok) return res;
		resolvedTargets.push(res);
	}

	const scores = new Map(); // testFile -> { score, reasons: Set, calls }
	const bump = (testFile, pts, reason, calls = 0) => {
		if (!scores.has(testFile)) scores.set(testFile, { file: testFile, score: 0, reasons: new Set(), calls: 0 });
		const entry = scores.get(testFile);
		entry.score += pts;
		if (reason) entry.reasons.add(reason);
		entry.calls += calls;
	};

	for (const rt of resolvedTargets) {
		const targetFile = rt.file;
		const targetBase = path.posix.basename(targetFile, path.posix.extname(targetFile));

		// If target itself is a test file
		if (isTestFile(targetFile)) {
			bump(targetFile, 200, 'self');
		}

		// Direct callers / symbol calls
		const callers = getCallersForTarget(map, targetFile, rt.symbol);
		const callCounts = new Map();
		for (const c of callers) {
			if (isTestFile(c.file)) {
				callCounts.set(c.file, (callCounts.get(c.file) || 0) + 1);
			}
		}
		for (const [tf, cnt] of callCounts.entries()) {
			bump(tf, 100 + Math.min(cnt, 50) * 5, `calls:${cnt}`, cnt);
		}

		// Direct importers
		for (const impFile of map.importersByFile.get(targetFile) || []) {
			if (isTestFile(impFile)) {
				bump(impFile, 80, 'imports');
			}
		}

		// Direct spawners (B3 spawn-aware!)
		for (const sp of map.spawnersByFile.get(targetFile) || []) {
			if (isTestFile(sp.file)) {
				bump(sp.file, 110, 'spawns');
			}
		}

		// 2-hop transitive importers/spawners
		const hop1 = new Set([
			...(map.importersByFile.get(targetFile) || []),
			...(map.spawnersByFile.get(targetFile) || []).map((x) => x.file),
		]);
		for (const mid of hop1) {
			if (isTestFile(mid)) continue;
			for (const h2 of map.importersByFile.get(mid) || []) {
				if (isTestFile(h2)) bump(h2, 30, 'transitive');
			}
			for (const sp2 of map.spawnersByFile.get(mid) || []) {
				if (isTestFile(sp2.file)) bump(sp2.file, 35, 'transitive-spawn');
			}
		}

		// Basename affinity tie-breaker among scored tests
		for (const entry of scores.values()) {
			const tb = path.posix.basename(entry.file).replace(/\.test\.(mjs|cjs|js|ts)$/, '');
			if (tb === targetBase) entry.score += 15;
		}
	}

	const ranked = [...scores.values()]
		.sort((a, b) => (b.score - a.score) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
		.slice(0, limit)
		.map((x) => ({
			file: x.file,
			score: x.score,
			reasons: [...x.reasons].sort(),
		}));

	return {
		ok: true,
		advisory: true,
		target: Array.isArray(targetOrList) ? targetOrList : `${resolvedTargets[0].file}${resolvedTargets[0].symbol ? `#${resolvedTargets[0].symbol}` : ''}`,
		tests: ranked,
	};
}

// ============================================================================
// B4: Queries (callers, impact, focus <= 1,036 B, overview)
// ============================================================================

export function queryCallers(map, target) {
	if (map.disabled) return { ok: true, disabled: true, reason: map.reason };
	const res = resolveTarget(map, target);
	if (!res.ok) return res;
	const callers = getCallersForTarget(map, res.file, res.symbol);
	return {
		ok: true,
		target: `${res.file}${res.symbol ? `#${res.symbol}` : ''}`,
		file: res.file,
		symbol: res.symbol,
		total: callers.length,
		callers,
	};
}

export function queryImpact(map, target, opts = {}) {
	if (map.disabled) return { ok: true, disabled: true, reason: map.reason };
	const res = resolveTarget(map, target);
	if (!res.ok) return res;
	const maxDepth = Number.isFinite(opts.maxDepth) ? opts.maxDepth : 3;
	const visited = new Set([res.file]);
	const impacted = [];
	let frontier = [res.file];
	for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
		const next = [];
		for (const cur of frontier) {
			const neighbors = new Set([
				...(map.importersByFile.get(cur) || []),
				...(map.spawnersByFile.get(cur) || []).map((x) => x.file),
			]);
			for (const nb of neighbors) {
				if (!visited.has(nb)) {
					visited.add(nb);
					impacted.push({ file: nb, depth });
					next.push(nb);
				}
			}
		}
		frontier = next;
	}
	impacted.sort((a, b) => (a.depth - b.depth) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	const testsRes = queryTests(map, `${res.file}${res.symbol ? `#${res.symbol}` : ''}`, { limit: 2 });
	return {
		ok: true,
		target: `${res.file}${res.symbol ? `#${res.symbol}` : ''}`,
		file: res.file,
		symbol: res.symbol,
		files: impacted.map((x) => x.file),
		details: impacted,
		advisoryTests: testsRes.ok ? testsRes.tests : [],
	};
}

function formatCappedList(items, maxItems) {
	if (items.length === 0) return 'none';
	if (items.length <= maxItems) return items.join(', ');
	const kept = items.slice(0, maxItems);
	const rem = items.length - kept.length;
	return `${kept.join(', ')} (+${rem} more)`;
}

export function queryFocus(map, target) {
	if (map.disabled) return { ok: true, disabled: true, reason: map.reason };
	const res = resolveTarget(map, target);
	if (!res.ok) return res;

	const info = map.files[res.file];
	const callers = getCallersForTarget(map, res.file, res.symbol);
	const testsRes = queryTests(map, `${res.file}${res.symbol ? `#${res.symbol}` : ''}`, { limit: 2 });
	const testNames = testsRes.ok ? testsRes.tests.map((t) => t.file) : [];

	const exportNames = info.exports.map((e) => e.name);
	const importNames = [...new Set(info.imports.map((i) => i.target))];
	const callerLabels = callers.map((c) => `${c.file}:${c.line}`);

	const header = res.symbol
		? `FOCUS ${res.file}#${res.symbol}`
		: `FOCUS ${res.file} (${exportNames.length} exports)`;

	const buildCapsule = (expCap, impCap, callCap) => {
		const lines = [header];
		if (!res.symbol) {
			lines.push(`EXPORTS: ${formatCappedList(exportNames, expCap)}`);
		}
		lines.push(`IMPORTS: ${formatCappedList(importNames, impCap)}`);
		lines.push(`CALLERS (${callerLabels.length}): ${formatCappedList(callerLabels, callCap)}`);
		lines.push(`TESTS (advisory): ${testNames.length > 0 ? testNames.join(', ') : 'none'}`);
		if (info.dynamicLoads.length > 0) {
			lines.push(`DYNAMIC: ${info.dynamicLoads.length}`);
		}
		return toAscii(lines.join('\n'));
	};

	let expCap = 8;
	let impCap = 6;
	let callCap = 8;
	let capsule = buildCapsule(expCap, impCap, callCap);

	// Strictly enforce <= 1,036 B UTF-8 cap
	while (Buffer.byteLength(capsule, 'utf8') > MAX_CAPSULE_BYTES && (callCap > 1 || expCap > 1 || impCap > 1)) {
		if (callCap > 1) callCap = Math.max(1, Math.floor(callCap / 2));
		else if (expCap > 1) expCap = Math.max(1, Math.floor(expCap / 2));
		else if (impCap > 1) impCap = Math.max(1, Math.floor(impCap / 2));
		capsule = buildCapsule(expCap, impCap, callCap);
	}
	if (Buffer.byteLength(capsule, 'utf8') > MAX_CAPSULE_BYTES) {
		capsule = capsule.slice(0, MAX_CAPSULE_BYTES - 12) + ' (+more)';
	}

	return {
		ok: true,
		target: `${res.file}${res.symbol ? `#${res.symbol}` : ''}`,
		file: res.file,
		symbol: res.symbol,
		capsule,
		bytes: Buffer.byteLength(capsule, 'utf8'),
		exportsCount: exportNames.length,
		callersCount: callerLabels.length,
		advisoryTests: testNames,
	};
}

export function queryOverview(map) {
	if (map.disabled) return { ok: true, disabled: true, reason: map.reason };
	const fileNames = Object.keys(map.files);
	let totalExports = 0;
	let totalEdges = 0;
	let totalDynamic = 0;
	for (const info of Object.values(map.files)) {
		totalExports += info.exports.length;
		totalEdges += info.imports.length + info.spawns.length;
		totalDynamic += info.dynamicLoads.length;
	}
	const hubs = fileNames
		.map((f) => ({ file: f, importers: (map.importersByFile.get(f) || new Set()).size }))
		.sort((a, b) => (b.importers - a.importers) || (a.file < b.file ? -1 : 1))
		.slice(0, 5);

	return {
		ok: true,
		files: fileNames.length,
		exports: totalExports,
		edges: totalEdges,
		dynamicLoads: totalDynamic,
		skipped: Object.keys(map.skippedFiles).length,
		cache: map.cache,
		hubs,
	};
}

// ============================================================================
// CLI Entrypoint: focus | callers | impact | tests | overview
// ============================================================================

function parseCliArgs(argv) {
	const args = [];
	let json = false;
	let repo = process.cwd();
	let limit = 2;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--json') json = true;
		else if (a === '--repo' && argv[i + 1]) { repo = argv[++i]; }
		else if (a === '--limit' && argv[i + 1]) { limit = Number(argv[++i]) || 2; }
		else args.push(a);
	}
	return { cmd: args[0] || '', target: args[1] || '', json, repo, limit };
}

export function runCli(argv) {
	const { cmd, target, json, repo, limit } = parseCliArgs(argv);
	const validCmds = new Set(['focus', 'callers', 'impact', 'tests', 'overview']);
	if (!validCmds.has(cmd)) {
		const msg = 'Usage: code-map.mjs <focus|callers|impact|tests|overview> [target] [--json] [--repo <dir>] [--limit <n>]';
		return { exitCode: 1, stdout: '', stderr: msg + '\n' };
	}

	const map = buildCodeMap(repo);
	if (map.disabled) {
		const out = json ? JSON.stringify(map) : `DISABLED: ${map.reason}`;
		return { exitCode: 0, stdout: out + '\n', stderr: '' };
	}

	let res;
	if (cmd === 'focus') res = queryFocus(map, target);
	else if (cmd === 'callers') res = queryCallers(map, target);
	else if (cmd === 'impact') res = queryImpact(map, target);
	else if (cmd === 'tests') res = queryTests(map, target, { limit });
	else res = queryOverview(map);

	if (!res.ok) {
		const code = res.code === 'AMBIGUOUS' ? 2 : 1;
		const out = json ? JSON.stringify(res) : (res.message || `${res.code}`);
		return { exitCode: code, stdout: json ? out + '\n' : '', stderr: json ? '' : out + '\n' };
	}

	if (json) {
		return { exitCode: 0, stdout: JSON.stringify(res) + '\n', stderr: '' };
	}

	if (cmd === 'focus') {
		return { exitCode: 0, stdout: res.capsule + '\n', stderr: '' };
	}
	if (cmd === 'callers') {
		const lines = [`CALLERS ${res.target} (${res.total})`];
		for (const c of res.callers) lines.push(`  ${c.file}:${c.line} (${c.edgeKind || c.kind})`);
		return { exitCode: 0, stdout: toAscii(lines.join('\n')) + '\n', stderr: '' };
	}
	if (cmd === 'impact') {
		const lines = [`IMPACT ${res.target} (${res.files.length} files)`];
		for (const d of res.details) lines.push(`  [d${d.depth}] ${d.file}`);
		if (res.advisoryTests.length > 0) {
			lines.push(`TESTS (advisory): ${res.advisoryTests.map((t) => t.file).join(', ')}`);
		}
		return { exitCode: 0, stdout: toAscii(lines.join('\n')) + '\n', stderr: '' };
	}
	if (cmd === 'tests') {
		const lines = [`TESTS (advisory) ${res.target}`];
		for (const t of res.tests) lines.push(`  ${t.file} (score=${t.score} ${t.reasons.join(',')})`);
		return { exitCode: 0, stdout: toAscii(lines.join('\n')) + '\n', stderr: '' };
	}
	// overview
	const lines = [
		`OVERVIEW files=${res.files} exports=${res.exports} edges=${res.edges} dynamic=${res.dynamicLoads} skipped=${res.skipped}`,
		`CACHE hit=${res.cache.hit} refused=${res.cache.refused} reused=${res.cache.reusedCount} parsed=${res.cache.parsedCount} dirty=${res.cache.dirtyCount}`,
		`HUBS: ${res.hubs.map((h) => `${h.file}(${h.importers})`).join(', ') || 'none'}`,
	];
	return { exitCode: 0, stdout: toAscii(lines.join('\n')) + '\n', stderr: '' };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
	const r = runCli(process.argv.slice(2));
	if (r.stdout) process.stdout.write(r.stdout);
	if (r.stderr) process.stderr.write(r.stderr);
	process.exit(r.exitCode);
}
