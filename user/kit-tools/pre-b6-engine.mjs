// Speed & Flow (v2.2.0): the pre-b6 engine. Node built-ins only, pure ASCII, no host paths.
//   #56 HMAC handoff nonces      #57 lead rotation meter       #59 b5b shadow log and routing gate
//   #60 deterministic index      #61 watchdog zombie detector  #62 manifest/handoff parity
// Every gate fails closed and returns { ok: false, code }. A "latch" is a JSON file in the caller's rollback folder:
// once it says active, the gate that wrote it stays refused until a person removes the file.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const HANDOFF_MAX_AGE_MS = 120 * 60 * 1000;
const FAMILIES = ['claude', 'gemini', 'grok', 'openai'];
const SOFT_WARN_TOKENS = 200000;
const HARD_ROTATE_TOKENS = 235000;
const ROW_MAX_BYTES = 400;
const ZOMBIE_IDLE_MS = 30 * 60 * 1000;
const ZOMBIE_STAGES = ['S1', 'S2'];
const ROUTE_ROW_KEYS = ['at', 'route', 'sess'];

export const B5B_SESS_KEYS = Object.freeze([
	'id', 'model', 'family', 'role', 'effort', 'tier', 'tokens', 'turns', 'cacheHit', 'latencyMs', 'status', 'stage', 'lane',
]);

const fail = (code, extra = {}) => ({ ok: false, code, ...extra });
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isCount = (x) => Number.isSafeInteger(x) && x >= 0;
const isAscii = (s) => /^[\x20-\x7e]*$/.test(s);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// lstat, not stat: a link must be seen as a link, so nothing is read or written through it.
function lstat(file) {
	try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
const isPlainOrAbsent = (file) => { const st = lstat(file); return st === null || st.isFile(); };

function latch(rollbackDir, name, reason) {
	const file = path.join(rollbackDir, name);
	const payload = `${JSON.stringify({ active: true, reason, at: new Date().toISOString() })}\n`;
	try {
		fs.mkdirSync(rollbackDir, { recursive: true });
		const st = lstat(file);
		if (st === null) {
			fs.writeFileSync(file, payload, { flag: 'wx' });
			return;
		}
		if (!st.isFile()) return;
		const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (!cur || cur.active !== false) return;
		const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
		try {
			fs.writeFileSync(tmp, payload, { flag: 'wx' });
			fs.renameSync(tmp, file);
		} catch (e) {
			try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup */ }
			throw e;
		}
	} catch { /* an existing active latch keeps its first reason; the caller refuses either way */ }
}

// A latch file that cannot be read or parsed counts as active.
function latched(rollbackDir, name) {
	const file = path.join(rollbackDir, name);
	try {
		const st = lstat(file);
		if (st === null) return false;
		if (!st.isFile()) return true;
		return JSON.parse(fs.readFileSync(file, 'utf8')).active !== false;
	} catch { return true; }
}

function appendPlain(file, text) {
	if (!isPlainOrAbsent(file)) throw new Error('not a plain file');
	fs.appendFileSync(file, text);
}

// --- #56: HMAC handoff nonces ---

const canonFamily = (raw) => {
	const low = typeof raw === 'string' ? raw.toLowerCase() : '';
	return FAMILIES.includes(low) ? low : null;
};

// A fixed field order, so the MAC covers every signed value and nothing depends on key order.
const handoffMac = (h, key) => crypto.createHmac('sha256', key)
	.update(JSON.stringify([h.context, h.family, h.step, h.strict, h.at, h.nonce])).digest('hex');

/**
 * Signs one handoff.
 *
 * Args:
 *     payload: { context, family, step, strict }
 *     hmacKey: shared secret
 *     options: { nowMs } integer milliseconds
 *
 * Returns:
 *     The signed handoff. Throws on a bad field, so nothing invalid is ever signed.
 */
export function signHandoff(payload, hmacKey, { nowMs = Date.now() } = {}) {
	const { context, step, strict } = payload || {};
	const family = canonFamily(payload && payload.family);
	if (!hmacKey) throw new Error('INVALID_HMAC_KEY');
	if (typeof context !== 'string' || !context) throw new Error('INVALID_CONTEXT');
	if (!family) throw new Error('INVALID_FAMILY');
	if (!isCount(step) || typeof strict !== 'boolean' || !isCount(nowMs)) throw new Error('INVALID_HANDOFF_FIELD');
	const body = { context, family, step, strict, at: nowMs, nonce: crypto.randomBytes(16).toString('hex') };
	return { ...body, mac: handoffMac(body, hmacKey) };
}

/**
 * Verifies one handoff and spends its nonce.
 *
 * Args:
 *     signed: the object signHandoff returned
 *     hmacKey: shared secret
 *     options: { spentFile, rollbackDir, nowMs, expectContext }
 *
 * Returns:
 *     { ok: true, family } or { ok: false, code }
 */
export function verifyHandoff(signed, hmacKey, { spentFile, rollbackDir, nowMs = Date.now(), expectContext } = {}) {
	if (!rollbackDir) return fail('ROLLBACK_DIR_REQUIRED');
	if (latched(rollbackDir, 'hs56-rollback.json')) return fail('ROLLBACK_ACTIVE');
	if ((typeof hmacKey !== 'string' && !Buffer.isBuffer(hmacKey)) || !hmacKey.length || !spentFile || !isObject(signed)) return fail('INVALID_INPUT');
	const { context, family, step, strict, at, nonce, mac } = signed;
	if (typeof context !== 'string' || !context || !FAMILIES.includes(family) || !isCount(step) || typeof strict !== 'boolean') return fail('INVALID_HANDOFF_FIELD');
	if (!isCount(at) || !isCount(nowMs) || typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) return fail('INVALID_HANDOFF_FIELD');
	const want = Buffer.from(handoffMac(signed, hmacKey));
	const got = Buffer.from(typeof mac === 'string' ? mac : '');
	if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return fail('BAD_SIGNATURE');
	if (expectContext !== context) return fail('CONTEXT_MISMATCH');
	const age = nowMs - at;
	if (age < 0 || age > HANDOFF_MAX_AGE_MS) return fail('STALE_HANDOFF');
	const why = spendNonce(spentFile, nonce);
	return why ? fail(why) : { ok: true, family };
}

// Adds the nonce to the spent list, under an exclusive lock so two processes cannot both read the list before either
// writes it. A lock left by a crash refuses until a person removes it. Returns why it was refused, or null.
function spendNonce(spentFile, nonce) {
	const lock = `${spentFile}.lock`;
	try {
		fs.writeFileSync(lock, '', { flag: 'wx' });
	} catch {
		return 'SPENT_FILE_LOCKED';
	}
	try {
		if (!isPlainOrAbsent(spentFile)) return 'SPENT_FILE_UNSAFE';
		const spent = lstat(spentFile) ? JSON.parse(fs.readFileSync(spentFile, 'utf8')) : [];
		if (!Array.isArray(spent)) return 'SPENT_FILE_CORRUPT';
		if (spent.includes(nonce)) return 'NONCE_REPLAY';
		fs.writeFileSync(spentFile, `${JSON.stringify([...spent, nonce])}\n`);
		return null;
	} catch {
		return 'SPENT_FILE_CORRUPT';
	} finally {
		fs.rmSync(lock, { force: true });
	}
}

// --- #57: Lead rotation meter ---

/**
 * Says whether the lead should warn or rotate. 200K/235K is the only active cap; a lower pair runs in shadow mode.
 *
 * Args:
 *     input: { tokens, softWarn, hardRotate, mode: 'active'|'shadow', nS } where nS is the runway in steps
 *     options: { rollbackDir }
 *
 * Returns:
 *     { ok: true, softWarn, hardRotate, action } (shadow: shadow flags and emittedRotations: []) or { ok: false, code }
 */
export function evaluateRotationMeter(input, { rollbackDir } = {}) {
	if (!rollbackDir) return fail('ROLLBACK_DIR_REQUIRED');
	const { tokens, softWarn, hardRotate, mode, nS } = input || {};
	if (!Number.isSafeInteger(nS) || nS <= 0 || !isCount(tokens)) return fail('INVALID_RUNWAY_INPUT');
	if (!['active', 'shadow'].includes(mode) || !isCount(softWarn) || !isCount(hardRotate) || softWarn === 0 || softWarn >= hardRotate) return fail('INVALID_ROTATION_CAP');
	const over = { softWarn: tokens >= softWarn, hardRotate: tokens >= hardRotate };
	if (mode === 'shadow') {
		return { ok: true, mode, softWarn: false, hardRotate: false, action: 'none', shadow: over, emittedRotations: [] };
	}
	if (softWarn !== SOFT_WARN_TOKENS || hardRotate !== HARD_ROTATE_TOKENS) {
		latch(rollbackDir, 'rot200k-rollback.json', 'INVALID_ROTATION_CAP');
		return fail('INVALID_ROTATION_CAP');
	}
	if (latched(rollbackDir, 'rot200k-rollback.json')) return fail('ROLLBACK_ACTIVE');
	const action = over.hardRotate ? 'rotate' : over.softWarn ? 'warn' : 'none';
	return { ok: true, mode, ...over, action, emittedRotations: over.hardRotate ? ['rotate'] : [] };
}

// --- #59: b5b shadow log and routing gate ---

const isScalar = (v) => v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v);

// The row's one-line JSON, or why it is refused. undefined is refused because JSON.stringify drops it silently.
function routeRow(row) {
	if (!isObject(row)) return { why: 'ROW_SHAPE' };
	const sess = row.sess;
	if (!isObject(sess)) return { why: 'ROW_SHAPE' };
	const rowKeys = Object.keys(row);
	const sessKeys = Object.keys(sess);
	const cleanRow = Object.create(null);
	const cleanSess = Object.create(null);
	for (const k of rowKeys) cleanRow[k] = k === 'sess' ? sess : row[k];
	for (const k of sessKeys) cleanSess[k] = sess[k];
	const values = [...Object.values(cleanRow), ...Object.values(cleanSess)];
	if (values.some((v) => v === undefined)) return { why: 'UNDEFINED_FIELD' };
	if (rowKeys.includes('evRef')) return { why: 'EVREF_FORBIDDEN' };
	if (rowKeys.some((k) => !ROUTE_ROW_KEYS.includes(k))) return { why: 'ROW_KEY' };
	if (sessKeys.some((k) => !B5B_SESS_KEYS.includes(k))) return { why: 'SESS_KEY' };
	// Scalars only, so a nested object or circular sess cannot carry a key the whitelist never sees.
	if (rowKeys.some((k) => k !== 'sess' && !isScalar(cleanRow[k]))) return { why: 'ROW_VALUE' };
	if (sessKeys.some((k) => !isScalar(cleanSess[k]))) return { why: 'ROW_VALUE' };
	cleanRow.sess = cleanSess;
	let line;
	try {
		line = JSON.stringify(cleanRow);
	} catch {
		return { why: 'ROW_VALUE' };
	}
	if (!isAscii(line)) return { why: 'NON_ASCII' };
	if (Buffer.byteLength(line) > ROW_MAX_BYTES) return { why: 'OVERSIZE' };
	return { line };
}

/**
 * Appends one shadow routing row. A refused row latches b5b-routing-rollback.json.
 *
 * Args:
 *     file: the b5b-shadow.jsonl path
 *     row: { at, route, sess } with sess keys from B5B_SESS_KEYS
 *     options: { rollbackDir }
 *
 * Returns:
 *     { ok: true } or { ok: false, code }
 */
export function appendB5bShadowRow(file, row, { rollbackDir } = {}) {
	if (!rollbackDir) return fail('ROLLBACK_DIR_REQUIRED');
	const refuse = (code) => { latch(rollbackDir, 'b5b-routing-rollback.json', code); return fail(code); };
	if (latched(rollbackDir, 'b5b-routing-rollback.json')) return fail('ROLLBACK_ACTIVE');
	const { line, why } = routeRow(row);
	if (why) return refuse(why);
	try { appendPlain(file, `${line}\n`); } catch { return refuse('UNSAFE_TARGET'); }
	return { ok: true };
}

/**
 * The routing gate: every row must pass the same checks an append does.
 *
 * Args:
 *     rows: array of shadow rows
 *     options: { rollbackDir }
 *
 * Returns:
 *     { ok: true, rows: <count> } or { ok: false, code }
 */
export function evaluateB5bRouting(rows, { rollbackDir } = {}) {
	if (!rollbackDir) return fail('ROLLBACK_DIR_REQUIRED');
	if (latched(rollbackDir, 'b5b-routing-rollback.json')) return fail('ROLLBACK_ACTIVE');
	if (!Array.isArray(rows)) return fail('INVALID_INPUT');
	for (const row of rows) {
		const { why } = routeRow(row);
		if (why) { latch(rollbackDir, 'b5b-routing-rollback.json', why); return fail(why); }
	}
	return { ok: true, rows: rows.length };
}

// --- #60: Deterministic index ---

// Base names, not full paths, so the same files give the same digest in any checkout.
const indexEntries = (files) => files
	.map((f) => ({ name: path.basename(f), sha: sha256(fs.readFileSync(f)) }))
	.sort((a, b) => (a.name + a.sha < b.name + b.sha ? -1 : a.name + a.sha > b.name + b.sha ? 1 : 0));
const detShaOf = (entries) => sha256(JSON.stringify(entries));

/**
 * Indexes files by content. Timings are kept beside the digest, never inside it.
 *
 * Args:
 *     files: file paths, in any order
 *     timing: { nowMs, durationMs }
 *
 * Returns:
 *     { entries, detSha, timing }
 */
export function buildDeterministicIndex(files, { nowMs = Date.now(), durationMs = 0 } = {}) {
	const entries = indexEntries(files);
	return { entries, detSha: detShaOf(entries), timing: { nowMs, durationMs } };
}

/** Writes an index as JSON. Throws when the target is a link or not a file. */
export function saveDeterministicIndex(indexFile, index) {
	if (!isPlainOrAbsent(indexFile)) throw new Error('INDEX_FILE_UNSAFE');
	fs.writeFileSync(indexFile, `${JSON.stringify(index)}\n`);
}

/**
 * Loads a saved index and checks it against the files on disk.
 *
 * Args:
 *     indexFile: the saved index
 *     expectedFiles: the files it must describe
 *     options: { rollbackDir }
 *
 * Returns:
 *     { ok: true, index } or { ok: false, code }
 */
export function loadDeterministicIndex(indexFile, expectedFiles, { rollbackDir } = {}) {
	if (!rollbackDir) return fail('ROLLBACK_DIR_REQUIRED');
	try {
		if (!lstat(indexFile)?.isFile()) return fail('INDEX_FILE_UNSAFE');
		const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
		if (!isObject(index) || !Array.isArray(index.entries) || detShaOf(index.entries) !== index.detSha) return fail('INDEX_CORRUPT');
		if (detShaOf(indexEntries(expectedFiles)) !== index.detSha) return fail('INDEX_MISMATCH');
		return { ok: true, index };
	} catch {
		return fail('INDEX_CORRUPT');
	}
}

// --- #61: Watchdog S1/S2 zombie detector ---

/**
 * Reports running S1/S2 spans with no heartbeat for 30 minutes. It only reports: nothing is ever killed.
 *
 * Args:
 *     runs: [{ spanId, stage, status, startedAt, lastHeartbeatAt, canary }]
 *     options: { nowMs, spanFile, rollbackDir }
 *
 * Returns:
 *     { ok: true, zombies, autoKills: 0 } or { ok: false, code, autoKills: 0 }
 */
export function scanWatchdogZombies(runs, { nowMs = Date.now(), spanFile, rollbackDir } = {}) {
	const no = (code) => fail(code, { autoKills: 0 });
	if (!rollbackDir) return no('ROLLBACK_DIR_REQUIRED');
	if (latched(rollbackDir, 'watchdog-rollback.json')) return no('ROLLBACK_ACTIVE');
	if (!Array.isArray(runs) || !spanFile || !isCount(nowMs)) return no('INVALID_INPUT');
	const zombies = [];
	const lines = [];
	for (const run of runs) {
		if (!isObject(run) || run.status !== 'running' || !ZOMBIE_STAGES.includes(run.stage)) continue;
		const beat = run.lastHeartbeatAt ?? run.startedAt;
		if (!isCount(beat) || nowMs - beat < ZOMBIE_IDLE_MS) continue;
		const row = { at: new Date(nowMs).toISOString(), spanId: String(run.spanId), status: 'zombie', ageMs: nowMs - beat, stage: run.stage, canary: run.canary === true };
		const line = JSON.stringify(row);
		if (!isAscii(line) || Buffer.byteLength(line) > ROW_MAX_BYTES) return no('INVALID_SPAN_ROW');
		zombies.push(row);
		lines.push(`${line}\n`);
	}
	try { appendPlain(spanFile, lines.join('')); } catch { return no('UNSAFE_TARGET'); }
	return { ok: true, zombies, autoKills: 0 };
}

// --- #62: Manifest/handoff parity ---

const markerSet = (list) => (Array.isArray(list) && list.every((m) => typeof m === 'string' && m) ? [...new Set(list)] : null);

/**
 * Checks that a manifest and its handoff name the same build, path and markers.
 *
 * Args:
 *     manifest: { build, handoffPath, markers }
 *     handoff: { handoffPath, expectBuild, markers }
 *     options: { rollbackDir }
 *
 * Returns:
 *     { ok: true, markers } or { ok: false, code }; a failed parity latches hub-ops-rollback.json
 */
export function checkManifestHandoffParity(manifest, handoff, { rollbackDir } = {}) {
	if (!rollbackDir) return fail('ROLLBACK_DIR_REQUIRED');
	if (latched(rollbackDir, 'hub-ops-rollback.json')) return fail('ROLLBACK_ACTIVE');
	const refuse = (code) => { latch(rollbackDir, 'hub-ops-rollback.json', code); return fail(code); };
	if (!isObject(manifest) || !isObject(handoff)) return refuse('MANIFEST_OR_HANDOFF_MISSING');
	const { handoffPath, expectBuild } = handoff;
	if (typeof handoffPath !== 'string' || !handoffPath || manifest.handoffPath !== handoffPath) return refuse('HANDOFF_PATH_MISMATCH');
	// The handoff's file name is the build's name, so a manifest and handoff cannot agree on some other build.
	const normPath = handoffPath.replace(/\\/g, '/');
	if (typeof expectBuild !== 'string' || path.posix.basename(normPath, path.posix.extname(normPath)) !== expectBuild || manifest.build !== expectBuild) return refuse('BUILD_MISMATCH');
	const wanted = markerSet(handoff.markers);
	const have = markerSet(manifest.markers);
	if (!wanted || !have || wanted.length !== have.length || wanted.some((m) => !have.includes(m))) return refuse('MARKER_MISMATCH');
	return { ok: true, markers: wanted };
}
