// Shared helpers for pr-body-audit.mjs, pr-body-audit-lean.mjs, and release-check.mjs.
import crypto from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';

export function semverParts(ver) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(ver ?? ''));
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function semverAtLeast(ver, floor) {
	const p = semverParts(ver);
	if (!p) return false;
	return p[0] > floor[0] || (p[0] === floor[0] && (p[1] > floor[1] || (p[1] === floor[1] && p[2] >= floor[2])));
}

export function ensurePlainShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}

export function writeShadowFile(file, fields) {
	let fd = null;
	try {
		if (!ensurePlainShadowDir(path.dirname(file))) { process.stderr.write('hookFault\n'); return; }
		const pre = lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) { process.stderr.write('hookFault\n'); return; }
		const clean = {};
		for (const k of Object.keys(fields).sort()) clean[k] = fields[k];
		const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex');
		const line = JSON.stringify({ ...fields, rowSha256 });
		if (Buffer.byteLength(line) > 400 || /[^\x20-\x7e]/.test(line)) { process.stderr.write('hookFault\n'); return; }
		const nof = fsConstants.O_NOFOLLOW || 0;
		const flags = pre
			? (fsConstants.O_APPEND | fsConstants.O_WRONLY | nof)
			: (fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_APPEND | fsConstants.O_WRONLY | nof);
		fd = openSync(file, flags, 0o600);
		const fst = fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) { process.stderr.write('hookFault\n'); return; }
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) { process.stderr.write('hookFault\n'); return; }
		if (!pre) {
			const post = lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) { process.stderr.write('hookFault\n'); return; }
		}
		writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { chmodSync(file, 0o600); } catch { /* Windows keeps the mode it can */ } }
	} catch { process.stderr.write('hookFault\n'); } finally {
		if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
	}
}

// One raw line with its HTML comments cut out; a marker inside a code span is text, and a span runs over the soft
// breaks of its paragraph. Only a line-start `<!--` (an HTML block), or an inline one that closes later in the same
// paragraph, holds comment state over the lines after it; an inline one that never closes is text.
export function cutComments(l, st, restOf) {
	let text = '';
	let i = 0;
	while (i < l.length) {
		if (st.comment) {
			const end = l.indexOf('-->', i);
			if (end < 0) return text;
			i = end + 3;
			st.comment = false;
			continue;
		}
		if (st.span) {
			const end = l.indexOf(st.span, i);
			if (end < 0) return text + l.slice(i);
			text += l.slice(i, end + st.span.length);
			i = end + st.span.length;
			st.span = '';
			continue;
		}
		const ticks = /^`+/.exec(l.slice(i));
		if (ticks) {
			const close = l.indexOf(ticks[0], i + ticks[0].length);
			if (close < 0 && restOf().some((r) => r.includes(ticks[0]))) {
				st.span = ticks[0];
				return text + l.slice(i);
			}
			const stop = close < 0 ? i + ticks[0].length : close + ticks[0].length;
			text += l.slice(i, stop);
			i = stop;
		} else if (l.startsWith('<!--', i)) {
			if (l.indexOf('-->', i + 4) >= 0 || /^ {0,3}$/.test(l.slice(0, i)) || restOf().some((r) => r.includes('-->'))) st.comment = true;
			else text += '<!--';
			i += 4;
		} else {
			text += l[i++];
		}
	}
	return text;
}

// The raw lines that follow in the same paragraph: up to a blank line or a fence opener.
export function paragraphRest(all, i) {
	const rest = [];
	for (let j = i + 1; j < all.length && all[j].trim() !== '' && !/^ {0,3}(`{3,}|~{3,})/.test(all[j]); j++) rest.push(all[j]);
	return rest;
}

// A reference definition is a whole line: a destination (in <> or bare; a bare one does not start with < and its
// parentheses balance) and an optional title.
export function isDefinition(l) {
	const m = /^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*(<[^<>]*>|[^\s<]\S*)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/.exec(l);
	if (!m) return false;
	if (m[1][0] === '<') return true;
	let depth = 0;
	for (const c of m[1]) {
		if (c === '(') depth++;
		else if (c === ')' && --depth < 0) return false;
	}
	return depth === 0;
}

export function shownLines(all) {
	let fence = null;
	let code = false;
	let prevBlank = true;
	let prevDef = false;
	const st = { comment: false, span: '' };
	const page = [];
	const out = all.map((l, i) => {
		const blank = l.trim() === '';
		let keep = l;
		let isDef = false;
		// A line that starts inside an HTML comment is comment text: a fence marker there opens or closes nothing.
		if (st.comment) {
			code = false;
		} else if (fence) {
			if (new RegExp(`^ {0,3}${fence.ch}{${fence.len},}[ \\t]*$`).test(l)) fence = null;
			keep = '';
		} else {
			const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
			if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
				fence = { ch: open[1][0], len: open[1].length, line: i + 1 };
				code = false;
				keep = '';
			} else if (!blank && /^(    |\t)/.test(l) && (prevBlank || code)) {
				code = true;
				keep = '';
			} else if (!blank) {
				code = false;
				// A definition cannot interrupt a paragraph, and [^n]: is a footnote GitHub shows. Only a whole line (a
				// destination and an optional title) is a definition; words after the destination make a paragraph.
				if (isDefinition(l) && (prevBlank || prevDef)) { keep = ''; isDef = true; }
			}
		}
		prevBlank = blank;
		prevDef = isDef;
		if (keep === '') page.push('');
		else {
			page.push(cutComments(l, st, () => paragraphRest(all, i)));
		}
		return keep;
	});
	return { out, page, unclosed: fence ? fence.line : 0 };
}

export const CLOSER = /^(?:closed|fixed|resolved)\b[: -]*(.*)$/i;
export function closes(c, t) {
	const rest = (CLOSER.exec(c.trim()) || [, ''])[1].trim();
	const mine = t.trim();
	const [short, long] = rest.length <= mine.length ? [rest, mine] : [mine, rest];
	return rest === mine || (short.length >= 12 && long.includes(short));
}
