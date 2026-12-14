// Surface-A context and turn budget (#52): the math and the output masking, with no side effect but one latch read.
// Every number that decides a cut fails closed: a value that cannot be read never counts as "within budget".
import fs from 'node:fs';
import path from 'node:path';

export const STRICT_BOOT_MAX = 50000;
export const S_MAX_PCT_AT_M0 = 10.0;
const WARN_CAP = 100000;
const ROT_CAP = 135000;
const KEEP_LAST = 2;
const MAX_BYTES = 1500;
const LATCH_NAME = 'mask52-rollback.json';
const LATCH_MAX = 4096;
// Cut shares of the output budget: cons is CCoT's measured 48.7%; strict is the 3,900 -> 1,050 tok/turn target.
export const PROFILES = Object.freeze({
	cons: Object.freeze({ mode: 'cons', cutPct: 48.7, keepLast: KEEP_LAST, maxBytes: MAX_BYTES, requiresRuler: false }),
	strict: Object.freeze({ mode: 'strict', cutPct: 73, keepLast: KEEP_LAST, maxBytes: MAX_BYTES, requiresRuler: true }),
});

const count = (x) => (Number.isFinite(x) && x >= 0 ? x : Infinity);

/**
 * The strict boot size: startup tokens plus MCP schema tokens.
 *
 * Args:
 *     s: startup tokens
 *     m: MCP tokens
 *
 * Returns:
 *     tokens, or Infinity when either is not a count
 */
export function strictBootTok(s, m) {
	return count(s) + count(m);
}

/**
 * Judge a boot against the strict ceiling and the slip limit.
 *
 * Args:
 *     input: { startupTok, mcpTok, slipPct }
 *
 * Returns:
 *     { ok, bootTok, maxTok, slipPct, maxSlipPct, reasons }
 */
export function evaluateStrictBoot({ startupTok, mcpTok, slipPct } = {}) {
	const bootTok = strictBootTok(startupTok, mcpTok);
	const reasons = [];
	if (!(bootTok <= STRICT_BOOT_MAX)) reasons.push(`boot ${bootTok} is over ${STRICT_BOOT_MAX} tokens`);
	if (!(count(slipPct) <= S_MAX_PCT_AT_M0)) reasons.push(`slip ${slipPct}% is over ${S_MAX_PCT_AT_M0.toFixed(1)}%`);
	return { ok: reasons.length === 0, bootTok, maxTok: STRICT_BOOT_MAX, slipPct, maxSlipPct: S_MAX_PCT_AT_M0, reasons };
}

const ERROR_LINE = /error|fail|exception|assert|traceback|panic|exit code|^\s+at /i;
const TAIL_LINES = 3;

// The last `max` bytes of a text, never starting inside a UTF-8 character.
function tailBytes(text, max) {
	const buf = Buffer.from(text, 'utf8');
	if (buf.length <= max) return text;
	let from = buf.length - Math.max(0, max);
	while (from < buf.length && (buf[from] & 0xc0) === 0x80) from++;
	return buf.toString('utf8', from);
}

/**
 * Shrink one large tool output, keeping its error lines and its last lines, newest first.
 *
 * Args:
 *     text: the output
 *     opts: { maxBytes }
 *
 * Returns:
 *     { text, masked, origBytes, maskedBytes, preservedErrors }
 */
export function maskObservation(text, { maxBytes = MAX_BYTES } = {}) {
	const raw = String(text ?? '');
	const origBytes = Buffer.byteLength(raw, 'utf8');
	if (origBytes <= maxBytes) return { text: raw, masked: false, origBytes, maskedBytes: origBytes, preservedErrors: false };
	const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/);
	const note = `[masked: ${origBytes} B of tool output; error and last lines kept]`;
	const tail = lines.map((_, i) => i).slice(-TAIL_LINES);
	const errors = lines.map((l, i) => (ERROR_LINE.test(l) ? i : -1)).filter((i) => i >= 0);
	const kept = new Map();
	let room = maxBytes - Buffer.byteLength(note, 'utf8');
	for (const i of [...tail.reverse(), ...errors.reverse()]) {
		if (kept.has(i) || room <= 1) continue;
		const line = tailBytes(lines[i], Math.min(room - 1, 400));
		kept.set(i, line);
		room -= Buffer.byteLength(line, 'utf8') + 1;
	}
	const body = [...kept.keys()].sort((a, b) => a - b).map((i) => kept.get(i));
	const out = tailBytes([note, ...body].join('\n'), maxBytes);
	return { text: out, masked: true, origBytes, maskedBytes: Buffer.byteLength(out, 'utf8'), preservedErrors: errors.some((i) => kept.has(i)) };
}

/**
 * Mask older observations and keep the most recent ones whole.
 *
 * Args:
 *     items: [{ text, ... }], oldest first
 *     opts: { keepLast, maxBytes }
 *
 * Returns:
 *     new items, each with text and masked
 */
export function maskObservations(items, { keepLast = KEEP_LAST, maxBytes = MAX_BYTES } = {}) {
	return items.map((item, i) => {
		if (i >= items.length - keepLast) return { ...item, masked: false };
		const r = maskObservation(item.text, { maxBytes });
		return { ...item, text: r.text, masked: r.masked };
	});
}

/**
 * The output budget of a turn. Strict is used only with a RULER approval; without one it stays cons.
 *
 * Args:
 *     input: { baseOutTok, mode, rulerApproved }
 *
 * Returns:
 *     { mode, outTok, cutPct, requiresRuler }
 */
export function codTaleBudget({ baseOutTok, mode = 'cons', rulerApproved = false } = {}) {
	const asked = mode === 'strict';
	const used = asked && rulerApproved === true ? PROFILES.strict : PROFILES.cons;
	const base = Number.isFinite(baseOutTok) && baseOutTok > 0 ? baseOutTok : 0;
	return { mode: used.mode, outTok: Math.floor((base * (100 - used.cutPct)) / 100), cutPct: used.cutPct, requiresRuler: asked };
}

/**
 * Whole turns left before the warn and rot lines.
 *
 * Args:
 *     input: { startTok, growthPerTurn, warnCap, rotCap }
 *
 * Returns:
 *     { warnTurns, rotTurns }
 */
export function runwayTurns({ startTok, growthPerTurn, warnCap = WARN_CAP, rotCap = ROT_CAP } = {}) {
	const turns = (cap) => (growthPerTurn > 0 && startTok >= 0 ? Math.max(0, Math.floor((cap - startTok) / growthPerTurn)) : 0);
	return { warnTurns: turns(warnCap), rotTurns: turns(rotCap) };
}

/**
 * Where a context size stands against the warn and rot lines.
 *
 * Args:
 *     input: { tokens, warnCap, rotCap }
 *
 * Returns:
 *     { state: 'ok' | 'warn' | 'rot', tokens, warnCap, rotCap }
 */
export function contextRotState({ tokens, warnCap = WARN_CAP, rotCap = ROT_CAP } = {}) {
	const n = count(tokens);
	const state = n >= rotCap ? 'rot' : n >= warnCap ? 'warn' : 'ok';
	return { state, tokens, warnCap, rotCap };
}

/**
 * The rollback latch in the git common folder. Only no file, or a small plain file saying active: false, is not latched.
 *
 * Args:
 *     commonDir: the git common folder
 *
 * Returns:
 *     { latched, reason, path }
 */
export function readRollbackLatch(commonDir) {
	if (typeof commonDir !== 'string' || !commonDir.trim()) return { latched: true, reason: 'missing git common dir', path: '' };
	const file = path.join(commonDir, LATCH_NAME);
	const held = (latched, reason) => ({ latched, reason, path: file });
	try {
		const st = fs.lstatSync(file);
		if (st.isSymbolicLink()) return held(true, 'the latch is a symlink');
		if (!st.isFile()) return held(true, 'the latch is not a plain file');
		if (st.size > LATCH_MAX) return held(true, 'the latch is oversized');
		const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (rec && rec.active === false) return held(false, 'inactive');
		return held(true, String((rec && rec.reason) || 'rollback active'));
	} catch (e) {
		if (e && e.code === 'ENOENT') return held(false, 'no latch');
		return held(true, 'the latch cannot be read');
	}
}
