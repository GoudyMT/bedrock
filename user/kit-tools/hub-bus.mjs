// The notification bus (#54): a durable event log and a small status index on disk, so a hub reads what changed instead of
// being sent it. C0 is silent, C1 wakes with a pointer and coalesces by key, C2 wakes urgently. Every write is made under a
// mkdir lock, and a link in place of the folder or a file is refused.
import fs from 'node:fs';
import path from 'node:path';

export const EVENT_MAX_BYTES = 400;
export const INDEX_MAX_BYTES = 800;
export const C1_PTR_MAX_BYTES = 120;
export const BUS_CLASSES = Object.freeze(['C0', 'C1', 'C2']);
export const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const THREAD_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const GROUP_KEY_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
export const DEFAULT_COOLDOWN_MS = 5000;

const REQUIRED_FIELDS = ['id', 'cls', 'at', 'from', 'to', 'key', 'msg'];
const OPTIONAL_FIELDS = ['requestId', 'threadId'];
const FIELDS = [...REQUIRED_FIELDS, ...OPTIONAL_FIELDS];
const PRINTABLE = /^[\x20-\x7e]+$/;
const ISO = /^\d{4}-\d{2}-\d{2}T/;
const COOLDOWN_KEY_RE = /^(?:ask|gate)(?:[:._/-]|$)/i;
const LOCK_TIMEOUT_MS = 2000;
const TAIL = 3;
const COOLDOWN_FILE = 'cooldown-state.json';
const COOLDOWN_MAX_GROUPS = 256;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** One bus event: seven required fields plus optional requestId and threadId, printable ASCII, at most 400 bytes, a C1 msg at most 120. */
export function validateBusEvent(row) {
	if (!isObject(row)) return { ok: false, errors: ['the event is not an object'] };
	const errors = [];
	for (const k of Object.keys(row)) if (!FIELDS.includes(k)) errors.push(`key ${JSON.stringify(k)} is not an event field`);
	for (const k of REQUIRED_FIELDS) {
		if (typeof row[k] !== 'string' || row[k].trim() === '') errors.push(`${k} is not a non-empty string`);
		else if (!PRINTABLE.test(row[k])) errors.push(`${k} holds a line break, a control character or non-ASCII text`);
	}
	if (row.requestId !== undefined) {
		if (typeof row.requestId !== 'string' || !REQUEST_ID_RE.test(row.requestId)) {
			errors.push('requestId must be 1 to 64 ASCII characters matching [A-Za-z0-9._-]');
		}
	}
	if (row.threadId !== undefined) {
		if (typeof row.threadId !== 'string' || !THREAD_ID_RE.test(row.threadId)) {
			errors.push('threadId must be 1 to 64 ASCII characters matching [A-Za-z0-9._-]');
		}
	}
	if (!BUS_CLASSES.includes(row.cls)) errors.push(`cls is not one of ${BUS_CLASSES.join(', ')}`);
	if (typeof row.at === 'string' && !(ISO.test(row.at) && Number.isFinite(Date.parse(row.at)))) errors.push('at is not an ISO time');
	if (row.cls === 'C1' && typeof row.msg === 'string' && Buffer.byteLength(row.msg) > C1_PTR_MAX_BYTES) errors.push(`a C1 msg is over ${C1_PTR_MAX_BYTES} bytes`);
	if (Buffer.byteLength(JSON.stringify(row)) > EVENT_MAX_BYTES) errors.push(`the event is over ${EVENT_MAX_BYTES} bytes`);
	return { ok: errors.length === 0, errors };
}

// The fault of a bus folder or one of its files: a link, or the wrong kind of entry. null when sound or absent.
function pathFault(dir) {
	const d = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (d && (d.isSymbolicLink() || !d.isDirectory())) return 'the bus folder is a link or not a folder';
	for (const name of ['events.jsonl', 'status-index.json', COOLDOWN_FILE]) {
		const st = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
		if (st && (st.isSymbolicLink() || !st.isFile())) return `${name} is a link or not a plain file`;
	}
	return null;
}

// Take the lock, waiting up to timeoutMs. Windows can answer EPERM while another holder's folder is being removed.
function takeLock(lock, timeoutMs) {
	const end = Date.now() + timeoutMs;
	for (;;) {
		try {
			fs.mkdirSync(lock);
			return true;
		} catch (e) {
			if (!['EEXIST', 'EPERM', 'EACCES'].includes(e.code)) throw e;
			if (Date.now() >= end) return false;
			sleep(5);
		}
	}
}

// Every valid event of the log, in file order with 1-based seq and byte offsets, and how many lines were not valid.
function readLogEntries(dir) {
	let buf;
	try {
		buf = fs.readFileSync(path.join(dir, 'events.jsonl'));
	} catch (e) {
		if (e.code === 'ENOENT') return { entries: [], badLines: [], totalBytes: 0, nextOffset: 0, nextSeq: 0 };
		throw e;
	}
	const entries = [];
	const badLines = [];
	let pos = 0;
	let seq = 0;
	let nextOffset = 0;
	while (pos < buf.length) {
		const nl = buf.indexOf(0x0a, pos);
		const hasNl = nl !== -1;
		const lineEnd = hasNl ? nl + 1 : buf.length;
		const raw = buf.subarray(pos, hasNl ? nl : buf.length).toString('utf8');
		if (raw === '') {
			if (hasNl) nextOffset = lineEnd;
			pos = lineEnd;
			continue;
		}
		let row;
		try { row = JSON.parse(raw); } catch { row = null; }
		if (row && validateBusEvent(row).ok) {
			seq += 1;
			entries.push({ event: row, seq, startOffset: pos, endOffset: lineEnd });
			nextOffset = lineEnd;
		} else if (hasNl) {
			badLines.push({ startOffset: pos, endOffset: lineEnd });
			nextOffset = lineEnd;
		} else {
			// Half-written trailing line without newline: keep nextOffset before it so a later resume reads it once complete.
			break;
		}
		pos = lineEnd;
	}
	return { entries, badLines, totalBytes: buf.length, nextOffset, nextSeq: seq };
}

function readLog(dir) {
	const { entries, badLines } = readLogEntries(dir);
	return { events: entries.map((e) => e.event), bad: badLines.length };
}

// The index of the last three events, their long fields shortened until it fits.
function indexOf(events) {
	for (let cap = 80; ; cap = Math.floor(cap / 2)) {
		const tail = events.slice(-TAIL).map((e) => ({ id: e.id.slice(0, cap), cls: e.cls, at: e.at.slice(0, 32), key: e.key.slice(0, cap), msg: e.msg.slice(0, cap) }));
		const index = { count: events.length, tail };
		if (Buffer.byteLength(JSON.stringify(index)) <= INDEX_MAX_BYTES || cap === 0) return index;
	}
}

// Write a JSON file atomically via temp file + rename, so a reader never sees half of it.
function writeJsonAtomic(file, doc) {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.rmSync(tmp, { force: true });
	fs.writeFileSync(tmp, JSON.stringify(doc), { flag: 'wx' });
	for (let tries = 0; ; tries++) {
		try {
			fs.renameSync(tmp, file);
			return;
		} catch (e) {
			if (tries >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
				fs.rmSync(tmp, { force: true });
				throw e;
			}
			sleep(5);
		}
	}
}

function writeIndex(dir, index) {
	writeJsonAtomic(path.join(dir, 'status-index.json'), index);
}

function readCooldownState(dir) {
	try {
		const doc = JSON.parse(fs.readFileSync(path.join(dir, COOLDOWN_FILE), 'utf8'));
		if (isObject(doc) && isObject(doc.groups)) {
			const groups = Object.create(null);
			for (const [k, v] of Object.entries(doc.groups)) {
				if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') groups[k] = v;
			}
			return { groups };
		}
	} catch (e) {
		if (e.code !== 'ENOENT') throw e;
	}
	return { groups: Object.create(null) };
}

function pruneCooldownGroups(groups, nowMs) {
	const entries = Object.entries(groups).filter(([k, v]) => (
		k !== '__proto__' && k !== 'constructor' && k !== 'prototype'
		&& isObject(v)
		&& typeof v.lastEmittedMs === 'number'
		&& Number.isFinite(v.lastEmittedMs)
		&& typeof v.cooldownMs === 'number'
		&& (nowMs - v.lastEmittedMs) < Math.max(v.cooldownMs * 2, DEFAULT_COOLDOWN_MS)
	));
	if (entries.length > COOLDOWN_MAX_GROUPS) {
		entries.sort((a, b) => b[1].lastEmittedMs - a[1].lastEmittedMs);
		entries.length = COOLDOWN_MAX_GROUPS;
	}
	const out = Object.create(null);
	for (const [k, v] of entries) out[k] = v;
	return out;
}

/** True when an event is eligible for C2/ask/gate burst cooldown deduplication (#207-P1). */
export function isCooldownEligible(event) {
	if (!isObject(event)) return false;
	if (event.cls === 'C2') return true;
	if (event.kind === 'ask' || event.kind === 'gate') return true;
	if (typeof event.key === 'string' && COOLDOWN_KEY_RE.test(event.key)) return true;
	return false;
}

/** Derives the deduplication group key for C2/ask/gate cooldown routing (#207-P1). */
export function cooldownGroupKey(event, explicitGroupKey) {
	if (typeof explicitGroupKey === 'string' && explicitGroupKey.trim() !== '') {
		return explicitGroupKey.trim();
	}
	const cls = typeof event.cls === 'string' ? event.cls : (typeof event.kind === 'string' ? event.kind : 'ev');
	const to = typeof event.to === 'string' ? event.to : 'all';
	const key = typeof event.key === 'string' ? event.key : (typeof event.stream === 'string' ? event.stream : 'default');
	return `${cls}:${to}:${key}`;
}

/**
 * In-memory C2/ask/gate cooldown router (#207-P1) for SSE/board burst coalescing.
 *
 * Args:
 *     opts: { cooldownMs?, cooldownAll? }
 *
 * Returns:
 *     { route, reset, getStats }
 */
export function createCooldownRouter(opts = {}) {
	const defaultCooldownMs = typeof opts.cooldownMs === 'number' && Number.isFinite(opts.cooldownMs) && opts.cooldownMs > 0
		? opts.cooldownMs
		: DEFAULT_COOLDOWN_MS;
	const defaultCooldownAll = opts.cooldownAll === true;
	const groups = new Map();
	let totalRouted = 0;
	let totalSuppressed = 0;

	function route(event, routeOpts = {}) {
		totalRouted += 1;
		const cooldownMs = typeof routeOpts.cooldownMs === 'number' && Number.isFinite(routeOpts.cooldownMs) && routeOpts.cooldownMs > 0
			? routeOpts.cooldownMs
			: defaultCooldownMs;
		const eligible = routeOpts.force === true || defaultCooldownAll || isCooldownEligible(event);
		const groupKey = cooldownGroupKey(event || {}, routeOpts.groupKey);
		if (!eligible) {
			return {
				emit: true,
				suppressed: false,
				groupKey,
				cooldownMs,
				suppressedCount: 0,
				retryAfterMs: 0,
				event,
			};
		}
		const parsedAt = isObject(event) && typeof event.at === 'string' ? Date.parse(event.at) : Number.NaN;
		const nowMs = Number.isFinite(routeOpts.nowMs) ? routeOpts.nowMs : (Number.isFinite(parsedAt) ? parsedAt : Date.now());
		const prev = groups.get(groupKey);
		if (prev && (nowMs - prev.lastEmittedMs) >= 0 && (nowMs - prev.lastEmittedMs) < cooldownMs) {
			prev.suppressedCount += 1;
			totalSuppressed += 1;
			return {
				emit: false,
				suppressed: true,
				groupKey,
				cooldownMs,
				suppressedCount: prev.suppressedCount,
				retryAfterMs: Math.max(0, cooldownMs - (nowMs - prev.lastEmittedMs)),
				lastEmittedAt: prev.lastEmittedAt,
				lastEventId: prev.lastEventId,
				event,
			};
		}
		const prevSuppressed = prev ? prev.suppressedCount : 0;
		const emittedAt = isObject(event) && typeof event.at === 'string' ? event.at : new Date(nowMs).toISOString();
		const eventId = isObject(event) && typeof event.id === 'string' ? event.id : null;
		groups.set(groupKey, { lastEmittedMs: nowMs, lastEmittedAt: emittedAt, lastEventId: eventId, suppressedCount: 0 });
		return {
			emit: true,
			suppressed: false,
			groupKey,
			cooldownMs,
			suppressedCount: prevSuppressed,
			retryAfterMs: 0,
			lastEmittedAt: emittedAt,
			lastEventId: eventId,
			event,
		};
	}

	function reset(groupKey) {
		if (groupKey === undefined) groups.clear();
		else groups.delete(groupKey);
	}

	function getStats() {
		return {
			activeGroups: groups.size,
			totalRouted,
			totalSuppressed,
			cooldownMs: defaultCooldownMs,
		};
	}

	return { route, reset, getStats };
}

function noticeFor(event) {
	if (event.cls === 'C0') return null;
	const urgent = event.cls === 'C2';
	const pointer = `${event.cls} ${event.key} ${event.id}: ${event.msg}`.slice(0, C1_PTR_MAX_BYTES);
	return { wake: true, coalesced: !urgent, urgent, pointer };
}

function buildRow(event) {
	const row = {};
	for (const k of REQUIRED_FIELDS) row[k] = event[k];
	for (const k of OPTIONAL_FIELDS) {
		if (event[k] !== undefined) row[k] = event[k];
	}
	return row;
}

/**
 * Append one event and refresh the status index, under the lock.
 *
 * Args:
 *     dir: the bus folder
 *     event: { id, cls, at, from, to, key, msg, requestId?, threadId? }
 *     opts: { unlocked?, lockTimeoutMs?, cooldownMs?, groupKey?, cooldownAll?, nowMs? }; an unlocked write is always refused
 *
 * Returns:
 *     { ok, event, index, notice, wake, cooldown?, suppressed? } or { ok: false, errors }
 */
export function busEmit(dir, event, opts = {}) {
	const deny = (...errors) => ({ ok: false, errors });
	if (opts.unlocked === true) return deny('an unlocked write is refused');
	const v = validateBusEvent(event);
	if (!v.ok) return deny(...v.errors);
	const hasCooldown = opts.cooldownMs !== undefined && opts.cooldownMs !== null && opts.cooldownMs !== 0;
	if (hasCooldown && (typeof opts.cooldownMs !== 'number' || !Number.isFinite(opts.cooldownMs) || opts.cooldownMs < 0)) {
		return deny('cooldownMs must be a positive finite number');
	}
	if (opts.groupKey !== undefined && (typeof opts.groupKey !== 'string' || !GROUP_KEY_RE.test(opts.groupKey))) {
		return deny('groupKey must be 1 to 64 ASCII characters matching [A-Za-z0-9._:/-]');
	}
	try {
		let fault = pathFault(dir);
		if (fault) return deny(fault);
		fs.mkdirSync(dir, { recursive: true });
		const lock = path.join(dir, '.lock');
		if (!takeLock(lock, opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS)) return deny('the bus lock is held');
		try {
			fault = pathFault(dir);
			if (fault) return deny(fault);
			const row = buildRow(event);
			let cooldownMeta = null;
			if (hasCooldown && (opts.cooldownAll === true || isCooldownEligible(row))) {
				const state = readCooldownState(dir);
				const groupKey = cooldownGroupKey(row, opts.groupKey);
				const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.parse(row.at);
				const prev = state.groups[groupKey];
				if (prev && typeof prev.lastEmittedMs === 'number' && (nowMs - prev.lastEmittedMs) >= 0 && (nowMs - prev.lastEmittedMs) < opts.cooldownMs) {
					prev.suppressedCount = (Number(prev.suppressedCount) || 0) + 1;
					prev.lastSuppressedAt = row.at;
					prev.lastSuppressedId = row.id;
					state.groups[groupKey] = prev;
					writeJsonAtomic(path.join(dir, COOLDOWN_FILE), { groups: pruneCooldownGroups(state.groups, nowMs) });
					const index = indexOf(readLog(dir).events);
					cooldownMeta = {
						active: true,
						suppressed: true,
						groupKey,
						cooldownMs: opts.cooldownMs,
						suppressedCount: prev.suppressedCount,
						retryAfterMs: Math.max(0, opts.cooldownMs - (nowMs - prev.lastEmittedMs)),
						lastEmittedAt: prev.lastEmittedAt,
						lastEventId: prev.lastEventId,
					};
					return { ok: true, suppressed: true, coalesced: true, event: row, index, notice: null, wake: false, cooldown: cooldownMeta };
				}
				const prevSuppressed = prev ? (Number(prev.suppressedCount) || 0) : 0;
				state.groups[groupKey] = {
					lastEmittedMs: nowMs,
					lastEmittedAt: row.at,
					lastEventId: row.id,
					cooldownMs: opts.cooldownMs,
					suppressedCount: 0,
				};
				writeJsonAtomic(path.join(dir, COOLDOWN_FILE), { groups: pruneCooldownGroups(state.groups, nowMs) });
				cooldownMeta = {
					active: false,
					suppressed: false,
					groupKey,
					cooldownMs: opts.cooldownMs,
					suppressedCount: prevSuppressed,
					retryAfterMs: 0,
					lastEmittedAt: row.at,
					lastEventId: row.id,
				};
			}
			fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify(row)}\n`);
			const index = indexOf(readLog(dir).events);
			writeIndex(dir, index);
			const baseNotice = noticeFor(row);
			const notice = baseNotice && cooldownMeta ? { ...baseNotice, cooldown: cooldownMeta } : baseNotice;
			return cooldownMeta
				? { ok: true, suppressed: false, event: row, index, notice, wake: notice !== null, cooldown: cooldownMeta }
				: { ok: true, event: row, index, notice, wake: notice !== null };
		} finally {
			fs.rmdirSync(lock);
		}
	} catch (e) {
		return deny(`the bus write failed: ${e.code || e.message}`);
	}
}

/** The status index: { ok, index, tail, count }, empty before the first event. */
export function busPeek(dir) {
	try {
		const fault = pathFault(dir);
		if (fault) return { ok: false, errors: [fault] };
		let index;
		try {
			index = JSON.parse(fs.readFileSync(path.join(dir, 'status-index.json'), 'utf8'));
		} catch (e) {
			if (e.code !== 'ENOENT') throw e;
			index = { count: 0, tail: [] };
		}
		return { ok: true, index, tail: index.tail, count: index.count };
	} catch (e) {
		return { ok: false, errors: [`the bus index cannot be read: ${e.code || e.message}`] };
	}
}

/**
 * The events a reader still owes a look: C0 left out, and of the C1 events of one reader and key only the latest.
 * Supports byte-offset (byteOffset / sinceOffset) and afterSeq cursor resume (#242), plus optional requestId/threadId filters.
 *
 * Args:
 *     dir: the bus folder
 *     opts: { to?, cls?, includeC0?, afterSeq?, byteOffset?, sinceOffset?, requestId?, threadId? }
 *
 * Returns:
 *     { ok, events, coalesced, nextOffset, nextSeq, errors }; coalesced counts the C1 events collapsed into a later one
 */
export function busInbox(dir, { to, cls, includeC0 = false, afterSeq, byteOffset, sinceOffset, requestId, threadId } = {}) {
	const fail = (msg) => ({ ok: false, events: [], coalesced: 0, nextOffset: 0, nextSeq: 0, errors: [msg] });
	const rawOffset = byteOffset !== undefined ? byteOffset : sinceOffset;
	if (rawOffset !== undefined && (!Number.isInteger(rawOffset) || rawOffset < 0)) {
		return fail('byteOffset must be a non-negative integer');
	}
	if (afterSeq !== undefined && (!Number.isInteger(afterSeq) || afterSeq < 0)) {
		return fail('afterSeq must be a non-negative integer');
	}
	try {
		const fault = pathFault(dir);
		if (fault) return fail(fault);
		const { entries, badLines, totalBytes, nextOffset, nextSeq } = readLogEntries(dir);
		const effectiveOffset = rawOffset === undefined ? 0 : (rawOffset > totalBytes ? 0 : rawOffset);
		const sliced = entries.filter((entry) => (
			entry.startOffset >= effectiveOffset
			&& (afterSeq === undefined || entry.seq > afterSeq)
		));
		const bad = badLines.filter((b) => b.startOffset >= effectiveOffset).length;
		const wanted = sliced
			.map((entry) => entry.event)
			.filter((e) => (
				(to === undefined || e.to === to)
				&& (cls === undefined ? includeC0 || e.cls !== 'C0' : e.cls === cls)
				&& (requestId === undefined || e.requestId === requestId)
				&& (threadId === undefined || e.threadId === threadId)
			));
		const keyOf = (e) => JSON.stringify([e.to, e.key]);
		const latest = new Map();
		for (const e of wanted) if (e.cls === 'C1') latest.set(keyOf(e), e);
		const kept = wanted.filter((e) => e.cls !== 'C1' || latest.get(keyOf(e)) === e);
		return {
			ok: true,
			events: kept,
			coalesced: wanted.length - kept.length,
			nextOffset,
			nextSeq,
			errors: bad ? [`${bad} log lines are not events`] : [],
		};
	} catch (e) {
		return fail(`the bus log cannot be read: ${e.code || e.message}`);
	}
}
