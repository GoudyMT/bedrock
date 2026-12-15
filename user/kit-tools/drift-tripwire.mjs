// DriftTripwireGuard & INVARIANT_TABLE.json (B4/C4): stale-SHA detection (observe-only during shadow soak,
// deny when enforced), duplicate read flagging (<= 15T), and rotation trigger (>= 2 dup reads in 10T).
// Node built-ins only; pure ASCII; fail-closed symlink denial; ready for live caller wiring from call-cap.cjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const INVARIANT_MAX_BYTES = 4096;
export const DUP_WINDOW_TURNS = 15;
export const ROTATE_THRESHOLD = 2;
export const ROTATE_WINDOW_TURNS = 10;

const SHA256_RE = /^[0-9a-f]{64}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function makeFault(message, code = 'INVARIANT_SYMLINK_FAULT') {
	const err = new Error(message);
	err.code = code;
	err.exitCode = 2;
	err.hookFault = true;
	return err;
}

function makeCodeError(message, code) {
	const err = new Error(message);
	err.code = code;
	return err;
}

function isPrintableAsciiBuffer(buf) {
	for (let i = 0; i < buf.length; i += 1) {
		const b = buf[i];
		if (b >= 0x20 && b <= 0x7e) continue;
		if (b === 0x0a || b === 0x0d || b === 0x09) continue;
		return false;
	}
	return true;
}

function sha256Hex(content) {
	return crypto.createHash('sha256').update(content).digest('hex');
}

function normalizeRelPath(p) {
	return String(p || '').replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

function validateTableObject(doc) {
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
		throw makeCodeError('INVARIANT_TABLE must be a JSON object', 'INVARIANT_INVALID_SCHEMA');
	}
	if (!Number.isInteger(doc.schemaVersion) || doc.schemaVersion < 1) {
		throw makeCodeError('INVARIANT_TABLE requires integer schemaVersion >= 1', 'INVARIANT_INVALID_SCHEMA');
	}
	if (typeof doc.generatedAt !== 'string' || !doc.generatedAt) {
		throw makeCodeError('INVARIANT_TABLE requires non-empty generatedAt string', 'INVARIANT_INVALID_SCHEMA');
	}
	if (!Array.isArray(doc.entries)) {
		throw makeCodeError('INVARIANT_TABLE requires entries array', 'INVARIANT_INVALID_SCHEMA');
	}
	const cleanEntries = [];
	for (const row of doc.entries) {
		if (!row || typeof row !== 'object' || typeof row.path !== 'string' || !row.path) {
			throw makeCodeError('INVARIANT_TABLE entry requires non-empty path', 'INVARIANT_INVALID_SCHEMA');
		}
		const norm = normalizeRelPath(row.path);
		if (!norm || norm.split('/').includes('..') || path.isAbsolute(row.path) || path.isAbsolute(norm) || /^[A-Za-z]:/.test(norm)) {
			throw makeCodeError(`INVARIANT_TABLE entry must be safe repo-relative path: ${row.path}`, 'INVARIANT_INVALID_SCHEMA');
		}
		if (typeof row.sha256 !== 'string' || !SHA256_RE.test(row.sha256)) {
			throw makeCodeError(`INVARIANT_TABLE entry requires 64-hex sha256: ${row.path}`, 'INVARIANT_INVALID_SCHEMA');
		}
		cleanEntries.push({
			path: norm,
			sha256: row.sha256,
			...(typeof row.invariant === 'string' && row.invariant ? { invariant: row.invariant } : {}),
		});
	}
	return {
		schemaVersion: doc.schemaVersion,
		generatedAt: doc.generatedAt,
		entries: cleanEntries,
	};
}

function readRegularFileBytes(filePath, label = 'file', maxBytes = null) {
	let st;
	try {
		st = fs.lstatSync(filePath);
	} catch (e) {
		throw e;
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		throw makeFault(`${label} is a symlink or non-file: ${filePath}`);
	}
	if (maxBytes !== null && st.size > maxBytes) {
		throw makeCodeError(`${label} exceeds ${maxBytes} bytes`, 'INVARIANT_SIZE_EXCEEDED');
	}
	let fd;
	try {
		fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
		return fs.readFileSync(fd);
	} catch (e) {
		if (e && e.code === 'ELOOP') {
			throw makeFault(`${label} symlink loop: ${filePath}`);
		}
		throw e;
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* ignore */ }
		}
	}
}

function serializeInvariantTable(table) {
	const valid = validateTableObject(table);
	const payload = JSON.stringify(valid) + '\n';
	const buf = Buffer.from(payload, 'utf8');
	if (buf.length > INVARIANT_MAX_BYTES) {
		throw makeCodeError(`INVARIANT_TABLE exceeds ${INVARIANT_MAX_BYTES} bytes`, 'INVARIANT_SIZE_EXCEEDED');
	}
	if (!isPrintableAsciiBuffer(buf)) {
		throw makeCodeError('INVARIANT_TABLE must be pure ASCII', 'INVARIANT_NON_ASCII');
	}
	return { valid, buf };
}

export function buildInvariantTable(rootDir, relPaths = [], { generatedAt = new Date().toISOString(), schemaVersion = 1 } = {}) {
	const entries = [];
	for (const item of relPaths) {
		const rel = normalizeRelPath(typeof item === 'string' ? item : item && item.path);
		if (!rel || rel.split('/').includes('..') || path.isAbsolute(rel)) {
			throw makeCodeError(`invalid relative path in invariant table: ${rel}`, 'INVARIANT_INVALID_SCHEMA');
		}
		const full = path.join(rootDir, rel);
		const buf = readRegularFileBytes(full, 'pinned file');
		const row = { path: rel, sha256: sha256Hex(buf) };
		if (item && typeof item === 'object' && typeof item.invariant === 'string' && item.invariant) {
			row.invariant = item.invariant;
		}
		entries.push(row);
	}
	const { valid } = serializeInvariantTable({ schemaVersion, generatedAt, entries });
	return valid;
}

export function writeInvariantTable(filePath, table) {
	try {
		const st = fs.lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw makeFault(`INVARIANT_TABLE target is symlink or non-file: ${filePath}`);
		}
	} catch (e) {
		if (!e || e.code !== 'ENOENT') throw e;
	}
	const { valid, buf } = serializeInvariantTable(table);
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
	try {
		fs.writeSync(fd, buf);
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmpPath, filePath);
	} catch (e) {
		try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
		throw e;
	}
	return { ok: true, bytes: buf.length, entries: valid.entries.length };
}

export function readInvariantTable(filePath) {
	const buf = readRegularFileBytes(filePath, 'INVARIANT_TABLE', INVARIANT_MAX_BYTES);
	if (buf.length > INVARIANT_MAX_BYTES) {
		throw makeCodeError(`INVARIANT_TABLE exceeds ${INVARIANT_MAX_BYTES} bytes`, 'INVARIANT_SIZE_EXCEEDED');
	}
	if (!isPrintableAsciiBuffer(buf)) {
		throw makeCodeError('INVARIANT_TABLE must be pure ASCII', 'INVARIANT_NON_ASCII');
	}
	let doc;
	try {
		doc = JSON.parse(buf.toString('utf8'));
	} catch {
		throw makeCodeError('INVARIANT_TABLE is not valid JSON', 'INVARIANT_INVALID_SCHEMA');
	}
	return validateTableObject(doc);
}

export class DriftTripwireGuard {
	constructor({
		mode = 'observe',
		table = null,
		rootDir = null,
		dupWindowTurns = DUP_WINDOW_TURNS,
		rotateThreshold = ROTATE_THRESHOLD,
		rotateWindowTurns = ROTATE_WINDOW_TURNS,
	} = {}) {
		this.mode = mode === 'enforce' ? 'enforce' : 'observe';
		this.rootDir = rootDir;
		this.dupWindowTurns = Math.max(1, Number(dupWindowTurns) || DUP_WINDOW_TURNS);
		this.rotateThreshold = Math.max(1, Number(rotateThreshold) || ROTATE_THRESHOLD);
		this.rotateWindowTurns = Math.max(1, Number(rotateWindowTurns) || ROTATE_WINDOW_TURNS);
		this.pins = new Map();
		this.lastReadTurn = new Map();
		this.dupEvents = [];
		this.observations = [];

		if (table) this.loadTable(table);
	}

	loadTable(table) {
		const valid = validateTableObject(table);
		this.pins.clear();
		for (const row of valid.entries) {
			this.pins.set(row.path, row.sha256);
		}
		return this.pins.size;
	}

	resolveRelPath(filePath) {
		const raw = String(filePath || '');
		if (!raw) return '';
		if (this.rootDir && (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw))) {
			const rel = normalizeRelPath(path.relative(path.resolve(this.rootDir), path.resolve(raw)));
			if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
				return '';
			}
			return rel;
		}
		return normalizeRelPath(raw);
	}

	toState() {
		return {
			lastReadTurn: Object.fromEntries(this.lastReadTurn.entries()),
			dupEvents: this.dupEvents.map((e) => ({ path: e.path, turn: e.turn })),
			observations: this.observations.slice(-64),
		};
	}

	fromState(state) {
		if (!state || typeof state !== 'object') return this;
		this.lastReadTurn.clear();
		if (state.lastReadTurn && typeof state.lastReadTurn === 'object') {
			for (const [k, v] of Object.entries(state.lastReadTurn)) {
				if (Number.isFinite(Number(v))) this.lastReadTurn.set(normalizeRelPath(k), Number(v));
			}
		}
		this.dupEvents = Array.isArray(state.dupEvents)
			? state.dupEvents
				.filter((e) => e && typeof e.path === 'string' && Number.isFinite(Number(e.turn)))
				.map((e) => ({ path: normalizeRelPath(e.path), turn: Number(e.turn) }))
			: [];
		this.observations = Array.isArray(state.observations) ? state.observations.slice(-64) : [];
		return this;
	}

	checkFilePin(relPath, actualShaOrContent, { isSha = null } = {}) {
		const norm = this.resolveRelPath(relPath);
		if (!norm || !this.pins.has(norm)) {
			return { allow: true, decision: 'allow', staleSha: false, pinned: false, path: norm };
		}
		const expectedSha = this.pins.get(norm);
		let actualSha = '';
		if (isSha === true && typeof actualShaOrContent === 'string') {
			actualSha = actualShaOrContent;
		} else if (isSha === false && actualShaOrContent !== undefined && actualShaOrContent !== null) {
			actualSha = sha256Hex(Buffer.isBuffer(actualShaOrContent) ? actualShaOrContent : Buffer.from(String(actualShaOrContent), 'utf8'));
		} else if (typeof actualShaOrContent === 'string' && SHA256_RE.test(actualShaOrContent)) {
			actualSha = actualShaOrContent;
		} else if (actualShaOrContent !== undefined && actualShaOrContent !== null) {
			actualSha = sha256Hex(Buffer.isBuffer(actualShaOrContent) ? actualShaOrContent : Buffer.from(String(actualShaOrContent), 'utf8'));
		} else if (this.rootDir) {
			const buf = readRegularFileBytes(path.join(this.rootDir, norm), 'pinned file');
			actualSha = sha256Hex(buf);
		}

		if (actualSha === expectedSha) {
			return { allow: true, decision: 'allow', staleSha: false, pinned: true, path: norm, expectedSha, actualSha };
		}

		const event = { kind: 'stale_sha', path: norm, expectedSha, actualSha, mode: this.mode };
		this.observations.push(event);
		if (this.mode === 'observe') {
			return {
				allow: true,
				decision: 'observe',
				staleSha: true,
				pinned: true,
				path: norm,
				expectedSha,
				actualSha,
				reason: `stale SHA observed for ${norm}`,
			};
		}
		return {
			allow: false,
			decision: 'deny',
			staleSha: true,
			pinned: true,
			path: norm,
			expectedSha,
			actualSha,
			reason: `stale SHA denied for ${norm}`,
		};
	}

	verifyAllPins(rootDir = this.rootDir) {
		const results = [];
		for (const rel of this.pins.keys()) {
			const buf = readRegularFileBytes(path.join(rootDir, rel), 'pinned file');
			results.push(this.checkFilePin(rel, sha256Hex(buf)));
		}
		const stale = results.filter((r) => r.staleSha);
		return {
			ok: stale.length === 0,
			allow: this.mode === 'observe' ? true : stale.length === 0,
			checked: results.length,
			staleCount: stale.length,
			results,
		};
	}

	recordRead({ path: filePath, turn }) {
		const norm = this.resolveRelPath(filePath) || normalizeRelPath(filePath);
		const t = Number(turn) || 0;
		const prev = this.lastReadTurn.has(norm) ? this.lastReadTurn.get(norm) : null;
		const dupRead = prev !== null && t - prev >= 0 && t - prev <= this.dupWindowTurns;
		this.lastReadTurn.set(norm, t);

		if (dupRead) {
			this.dupEvents.push({ path: norm, turn: t });
		}
		// Keep sliding window of dup reads within rotateWindowTurns.
		this.dupEvents = this.dupEvents.filter((e) => t - e.turn >= 0 && t - e.turn <= this.rotateWindowTurns);
		const dupCountInWindow = this.dupEvents.length;
		const rotate = dupCountInWindow >= this.rotateThreshold;

		if (dupRead || rotate) {
			this.observations.push({ kind: rotate ? 'rotate_signal' : 'dup_read', path: norm, turn: t, dupCountInWindow });
		}
		return {
			path: norm,
			turn: t,
			dupRead,
			dupCountInWindow,
			rotate,
		};
	}

	// Single entry point for live PreToolUse hook callers (call-cap.cjs).
	evaluateToolCall({ toolName = 'Read', filePath = '', turn = 0, actualSha256 = null, content = null } = {}) {
		const norm = this.resolveRelPath(filePath);
		const pinRes = actualSha256 !== null
			? this.checkFilePin(norm, actualSha256, { isSha: true })
			: this.checkFilePin(norm, content, { isSha: false });
		const isReadTool = /^(read|read_file|view_file)$/i.test(String(toolName || ''));
		const readRes = isReadTool && norm
			? this.recordRead({ path: norm, turn })
			: { path: norm, turn: Number(turn) || 0, dupRead: false, dupCountInWindow: this.dupEvents.length, rotate: false };

		return {
			allow: pinRes.allow,
			decision: pinRes.decision,
			staleSha: pinRes.staleSha,
			expectedSha: pinRes.expectedSha,
			actualSha: pinRes.actualSha,
			reason: pinRes.reason || '',
			dupRead: readRes.dupRead,
			dupCountInWindow: readRes.dupCountInWindow,
			rotate: readRes.rotate,
		};
	}
}

export const DRIFT_OBSERVATIONS_FILE = 'kit-drift-observations.jsonl';

/**
 * Read bounded ASCII JSONL drift observation rows written by call-cap.cjs under git-common.
 */
export function readDriftObservations(commonDir) {
	if (!commonDir || typeof commonDir !== 'string') return [];
	const filePath = path.join(commonDir, DRIFT_OBSERVATIONS_FILE);
	let st;
	try {
		st = fs.lstatSync(filePath);
	} catch (err) {
		if (err && err.code === 'ENOENT') return [];
		throw err;
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		const err = new Error(`${DRIFT_OBSERVATIONS_FILE} is a symlink or non-file`);
		err.exitCode = 2;
		err.hookFault = true;
		throw err;
	}
	const raw = fs.readFileSync(filePath, 'utf8');
	const rows = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const obj = JSON.parse(trimmed);
			if (obj && typeof obj === 'object') rows.push(obj);
		} catch { /* skip malformed trailing row */ }
	}
	return rows;
}
