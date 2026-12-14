// The notification bus (#54): a durable event log and a small status index on disk, so a hub reads what changed instead of
// being sent it. C0 is silent, C1 wakes with a pointer and coalesces by key, C2 wakes urgently. Every write is made under a
// mkdir lock, and a link in place of the folder or a file is refused.
import fs from 'node:fs';
import path from 'node:path';

export const EVENT_MAX_BYTES = 400;
export const INDEX_MAX_BYTES = 800;
export const C1_PTR_MAX_BYTES = 120;
export const BUS_CLASSES = Object.freeze(['C0', 'C1', 'C2']);

const FIELDS = ['id', 'cls', 'at', 'from', 'to', 'key', 'msg'];
const PRINTABLE = /^[\x20-\x7e]+$/;
const ISO = /^\d{4}-\d{2}-\d{2}T/;
const LOCK_TIMEOUT_MS = 2000;
const TAIL = 3;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** One bus event: exactly the seven fields, printable ASCII, at most 400 bytes, a C1 msg at most 120. */
export function validateBusEvent(row) {
	if (!isObject(row)) return { ok: false, errors: ['the event is not an object'] };
	const errors = [];
	for (const k of Object.keys(row)) if (!FIELDS.includes(k)) errors.push(`key ${JSON.stringify(k)} is not an event field`);
	for (const k of FIELDS) {
		if (typeof row[k] !== 'string' || row[k].trim() === '') errors.push(`${k} is not a non-empty string`);
		else if (!PRINTABLE.test(row[k])) errors.push(`${k} holds a line break, a control character or non-ASCII text`);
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
	for (const name of ['events.jsonl', 'status-index.json']) {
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

// Every valid event of the log, in file order, and how many lines were not one.
function readLog(dir) {
	let text;
	try {
		text = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
	} catch (e) {
		if (e.code === 'ENOENT') return { events: [], bad: 0 };
		throw e;
	}
	const events = [];
	let bad = 0;
	for (const line of text.split('\n')) {
		if (line === '') continue;
		let row;
		try { row = JSON.parse(line); } catch { row = null; }
		if (row && validateBusEvent(row).ok) events.push(row);
		else bad++;
	}
	return { events, bad };
}

// The index of the last three events, their long fields shortened until it fits.
function indexOf(events) {
	for (let cap = 80; ; cap = Math.floor(cap / 2)) {
		const tail = events.slice(-TAIL).map((e) => ({ id: e.id.slice(0, cap), cls: e.cls, at: e.at.slice(0, 32), key: e.key.slice(0, cap), msg: e.msg.slice(0, cap) }));
		const index = { count: events.length, tail };
		if (Buffer.byteLength(JSON.stringify(index)) <= INDEX_MAX_BYTES || cap === 0) return index;
	}
}

// Write the index to a new temp file, then rename it over the old one, so a reader never sees half of it.
function writeIndex(dir, index) {
	const file = path.join(dir, 'status-index.json');
	const tmp = `${file}.${process.pid}.tmp`;
	fs.rmSync(tmp, { force: true });
	fs.writeFileSync(tmp, JSON.stringify(index), { flag: 'wx' });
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

function noticeFor(event) {
	if (event.cls === 'C0') return null;
	const urgent = event.cls === 'C2';
	const pointer = `${event.cls} ${event.key} ${event.id}: ${event.msg}`.slice(0, C1_PTR_MAX_BYTES);
	return { wake: true, coalesced: !urgent, urgent, pointer };
}

/**
 * Append one event and refresh the status index, under the lock.
 *
 * Args:
 *     dir: the bus folder
 *     event: { id, cls, at, from, to, key, msg }
 *     opts: { unlocked?, lockTimeoutMs? }; an unlocked write is always refused
 *
 * Returns:
 *     { ok, event, index, notice, wake } or { ok: false, errors }
 */
export function busEmit(dir, event, opts = {}) {
	const deny = (...errors) => ({ ok: false, errors });
	if (opts.unlocked === true) return deny('an unlocked write is refused');
	const v = validateBusEvent(event);
	if (!v.ok) return deny(...v.errors);
	try {
		let fault = pathFault(dir);
		if (fault) return deny(fault);
		fs.mkdirSync(dir, { recursive: true });
		const lock = path.join(dir, '.lock');
		if (!takeLock(lock, opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS)) return deny('the bus lock is held');
		try {
			fault = pathFault(dir);
			if (fault) return deny(fault);
			const row = Object.fromEntries(FIELDS.map((k) => [k, event[k]]));
			fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify(row)}\n`);
			const index = indexOf(readLog(dir).events);
			writeIndex(dir, index);
			const notice = noticeFor(row);
			return { ok: true, event: row, index, notice, wake: notice !== null };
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
 *
 * Args:
 *     dir: the bus folder
 *     opts: { to?, cls?, includeC0? }
 *
 * Returns:
 *     { ok, events, coalesced, errors }; coalesced counts the C1 events collapsed into a later one
 */
export function busInbox(dir, { to, cls, includeC0 = false } = {}) {
	try {
		const fault = pathFault(dir);
		if (fault) return { ok: false, events: [], coalesced: 0, errors: [fault] };
		const { events, bad } = readLog(dir);
		const wanted = events.filter((e) => (to === undefined || e.to === to)
			&& (cls === undefined ? includeC0 || e.cls !== 'C0' : e.cls === cls));
		const keyOf = (e) => JSON.stringify([e.to, e.key]);
		const latest = new Map();
		for (const e of wanted) if (e.cls === 'C1') latest.set(keyOf(e), e);
		const kept = wanted.filter((e) => e.cls !== 'C1' || latest.get(keyOf(e)) === e);
		return { ok: true, events: kept, coalesced: wanted.length - kept.length, errors: bad ? [`${bad} log lines are not events`] : [] };
	} catch (e) {
		return { ok: false, events: [], coalesced: 0, errors: [`the bus log cannot be read: ${e.code || e.message}`] };
	}
}
