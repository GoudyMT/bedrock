// P2 C4 Self-Improvement Bridge: T1/T2/T3 candidate triggers, pinned proposal writer,
// strict schema validation, carve-out scan, paired red/green T1 verification with ReDoS guard,
// and signed contiguous monotonic-seq 10-run graduation gate.
// Pure Node, zero sqlite, zero daemons, zero network or model calls, zero guard-dir mutations.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { hasSymlinkAncestor, signMemoryRow, verifyMemoryRow } from './contracts.mjs';
import { assertSafeRegularFile, L2_MAX_BYTES, MemorySecurityError } from './memory-core.mjs';
import { findSecretShape, hasCombinedSecret, scanTextField, stripInvisible } from './memory-curator.mjs';
import {
	DEFAULT_TRIGGER_THRESHOLD,
	evaluateTrajectory,
	formatTrajectorySummary,
	parseTrajectoryJsonl,
	scoreTrajectoryFile,
} from './trajectory-eval-core.mjs';

export const BRIDGE_SHADOW_ID = 'shadow-evt-0461-p2-self-improvement-bridge';
export const T4_TRIGGER_THRESHOLD = DEFAULT_TRIGGER_THRESHOLD;
export const GRADUATION_MIN_RUNS = 10;
export const SHADOW_ROW_MAX_BYTES = 400;
export const PROPOSAL_FILE_RE = /^[a-zA-Z0-9._-]{1,64}\.json$/;
export const PROPOSAL_MAX_BYTES = 16384;
export const CAND_MAX_STRING_LEN = 400;
export const CAND_MAX_ARRAY_LEN = 16;
export const REDOS_MAX_PATTERN_LEN = 200;

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const BANNED_TAG_RE = /^(?:security|rule:.*)$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const BACKREF_RE = /\\(?:[1-9]|k<[^>]+>)/;

const CAND_STRING_FIELDS = new Set([
	'id', 'trigger', 'kind', 'class', 'cue', 'do', 'note',
	'pattern', 'redSample', 'greenSample', 'source', 'createdAt',
]);
const CAND_BOOLEAN_FIELDS = new Set(['diffTouchedFix', 'ownerReviewRequired']);
const CAND_NUMBER_FIELDS = new Set(['b', 'count', 'projectCount', 'score', 'triggerThreshold']);
const CAND_ARRAY_FIELDS = new Set(['tags', 'files', 'syms', 'projects']);
const CAND_ALLOWLIST = new Set([
	...CAND_STRING_FIELDS,
	...CAND_BOOLEAN_FIELDS,
	...CAND_NUMBER_FIELDS,
	...CAND_ARRAY_FIELDS,
]);

function isPlainObject(v) {
	if (v === null || typeof v !== 'object' || Array.isArray(v) || Buffer.isBuffer(v)) return false;
	const proto = Object.getPrototypeOf(v);
	return proto === Object.prototype || proto === null;
}

// A failed field scan is a credential (#174) or a carve-out. A credential error names neither the value nor the field:
// a payload key can itself be the secret, so the field path stays out of the message.
function failField(reason) {
	if (/_secret_detected$/.test(reason) || findSecretShape(reason, 'field')) {
		return new MemorySecurityError('proposal failed credential scan: secret_detected', 'PROPOSAL_SECRET_DETECTED');
	}
	return new MemorySecurityError(`proposal field failed carve-out scan: ${reason}`, 'PROPOSAL_CARVE_OUT');
}

function scanPayloadValue(val, field, leaves, keyLeaves, kvLeaves, seen) {
	if (typeof val === 'string') {
		const res = scanTextField(val, field);
		if (!res.ok) throw failField(res.reason);
		leaves.push(val);
		kvLeaves.push(val);
	} else if (Array.isArray(val)) {
		if (seen.has(val)) return;
		seen.add(val);
		for (let i = 0; i < val.length; i += 1) {
			scanPayloadValue(val[i], `${field}[${i}]`, leaves, keyLeaves, kvLeaves, seen);
		}
	} else if (isPlainObject(val)) {
		if (seen.has(val)) return;
		seen.add(val);
		scanPayloadFields(val, field, leaves, keyLeaves, kvLeaves, seen);
	}
}

function scanPayloadFields(obj, prefix = '', leaves = [], keyLeaves = [], kvLeaves = [], seen = new Set()) {
	seen.add(obj);
	for (const key of Object.keys(obj)) {
		if (findSecretShape(key, 'key')) throw failField('key_secret_detected');
		keyLeaves.push(key);
		kvLeaves.push(key);
		const val = obj[key];
		const field = prefix ? `${prefix}.${key}` : key;
		scanPayloadValue(val, field, leaves, keyLeaves, kvLeaves, seen);
	}
	// Only the outermost call joins: a secret split across two fields (or key+value) shows up once they are joined (EVT-0461 R2).
	if (prefix === '' && (hasCombinedSecret(leaves) || hasCombinedSecret(keyLeaves) || hasCombinedSecret(kvLeaves))) {
		throw failField('combined_secret_detected');
	}
}

function cleanAscii(v, maxLen) {
	return stripInvisible(String(v || '')).replace(/[^\x20-\x7e]/g, '').trim().slice(0, maxLen);
}

function writeAtomic(filePath, content) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
	const fd = fs.openSync(tmp, 'wx', 0o600);
	try {
		fs.writeFileSync(fd, content, 'utf8');
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(tmp, filePath);
}

/**
 * Create a proposal writer pinned permanently to <commonDir>/kit-memory/proposals.
 * The returned writeProposalSafe(fileName, payload) accepts no dir/root override.
 */
export function createProposalWriter(commonDir) {
	if (typeof commonDir !== 'string' || commonDir.trim() === '') {
		throw new MemorySecurityError('commonDir is required for proposal writer', 'INVALID_COMMON_DIR');
	}
	const COMMON = path.resolve(commonDir);
	if (hasSymlinkAncestor(COMMON)) {
		throw new MemorySecurityError(`commonDir traverses symlink or junction: ${COMMON}`, 'SYMLINK_REJECTED');
	}
	let COMMON_REAL;
	try {
		COMMON_REAL = fs.realpathSync.native(COMMON);
	} catch {
		throw new MemorySecurityError(`commonDir does not exist or is unreadable: ${COMMON}`, 'INVALID_COMMON_DIR');
	}
	const PROP_DIR = path.join(COMMON, 'kit-memory', 'proposals');

	function ensurePropDirSafe() {
		if (hasSymlinkAncestor(PROP_DIR, COMMON)) {
			throw new MemorySecurityError(`proposals dir traverses symlink or junction: ${PROP_DIR}`, 'SYMLINK_REJECTED');
		}
		fs.mkdirSync(PROP_DIR, { recursive: true });
		if (hasSymlinkAncestor(PROP_DIR, COMMON)) {
			throw new MemorySecurityError(`proposals dir became symlink or junction: ${PROP_DIR}`, 'SYMLINK_REJECTED');
		}
		const propReal = fs.realpathSync.native(PROP_DIR);
		const prefix = COMMON_REAL.endsWith(path.sep) ? COMMON_REAL : `${COMMON_REAL}${path.sep}`;
		const left = process.platform === 'win32' ? propReal.toLowerCase() : propReal;
		const right = process.platform === 'win32' ? prefix.toLowerCase() : prefix;
		if (!left.startsWith(right)) {
			throw new MemorySecurityError(`proposals dir escaped pinned commonDir: ${propReal}`, 'PATH_ESCAPE');
		}
	}

	return function writeProposalSafe(fileName, payload) {
		if (arguments.length > 2) {
			throw new MemorySecurityError('writeProposalSafe accepts no dir/root override', 'PINNED_PATH_OVERRIDE');
		}
		if (
			typeof fileName !== 'string'
			|| !PROPOSAL_FILE_RE.test(fileName)
			|| fileName.includes('/')
			|| fileName.includes('\\')
			|| fileName.includes('..')
			|| path.basename(fileName) !== fileName
		) {
			throw new MemorySecurityError(`invalid proposal fileName: ${String(fileName)}`, 'INVALID_PROPOSAL_NAME');
		}
		if (!isPlainObject(payload)) {
			throw new MemorySecurityError('proposal payload must be a plain object', 'INVALID_PROPOSAL_PAYLOAD');
		}
		const proto = Object.getPrototypeOf(payload);
		if (proto !== Object.prototype && proto !== null) {
			throw new MemorySecurityError('proposal payload must have a plain prototype', 'INVALID_PROPOSAL_PAYLOAD');
		}

		let rawJson;
		try {
			rawJson = JSON.stringify(payload);
		} catch {
			throw new MemorySecurityError('proposal payload is not JSON-serializable', 'INVALID_PROPOSAL_PAYLOAD');
		}
		if (typeof rawJson !== 'string' || rawJson.length === 0) {
			throw new MemorySecurityError('proposal payload serialized to empty/invalid JSON', 'INVALID_PROPOSAL_PAYLOAD');
		}
		const json = `${rawJson}\n`;
		const body = rawJson;
		if (!PRINTABLE_ASCII.test(body)) {
			throw new MemorySecurityError('proposal payload must be pure printable ASCII', 'NON_ASCII_PROPOSAL');
		}
		const bytes = Buffer.byteLength(json, 'utf8');
		if (bytes > PROPOSAL_MAX_BYTES) {
			throw new MemorySecurityError(`proposal exceeds ${PROPOSAL_MAX_BYTES} bytes`, 'PROPOSAL_OVERSIZE');
		}
		// R1-F3: scan the parsed serialized JSON so non-plain / toJSON() objects cannot bypass scans.
		let parsed;
		try {
			parsed = JSON.parse(rawJson);
		} catch {
			throw new MemorySecurityError('proposal payload serialized to invalid JSON', 'INVALID_PROPOSAL_PAYLOAD');
		}
		if (!isPlainObject(parsed)) {
			throw new MemorySecurityError('proposal payload must serialize to a JSON object', 'INVALID_PROPOSAL_PAYLOAD');
		}
		scanPayloadFields(parsed);

		ensurePropDirSafe();
		const targetPath = path.join(PROP_DIR, fileName);
		if (hasSymlinkAncestor(targetPath, COMMON)) {
			throw new MemorySecurityError(`proposal target traverses symlink or junction: ${targetPath}`, 'SYMLINK_REJECTED');
		}
		if (fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
			throw new MemorySecurityError(`proposal already exists (no-clobber): ${fileName}`, 'PROPOSAL_EXISTS');
		}

		// R1: the credential scan of the final serialized JSON, right before the atomic write. It sees what the field scans
		// cannot (an object key name), and it is the last check before bytes reach disk.
		if (findSecretShape(json, 'serialized')) {
			throw failField('serialized_secret_detected');
		}

		const tmpName = `.tmp-${crypto.randomBytes(12).toString('hex')}.json`;
		const tmpPath = path.join(PROP_DIR, tmpName);
		let tmpCreated = false;
		try {
			const fd = fs.openSync(tmpPath, 'wx', 0o600);
			tmpCreated = true;
			try {
				fs.writeFileSync(fd, json, 'utf8');
			} finally {
				fs.closeSync(fd);
			}
			try {
				fs.linkSync(tmpPath, targetPath);
			} catch (err) {
				if (err && err.code === 'EEXIST') {
					throw new MemorySecurityError(`proposal already exists (no-clobber): ${fileName}`, 'PROPOSAL_EXISTS');
				}
				throw new MemorySecurityError(`failed to link proposal: ${err.message}`, 'PROPOSAL_LINK_FAULT');
			}
		} finally {
			if (tmpCreated) {
				try { fs.unlinkSync(tmpPath); } catch { /* verified below */ }
			}
		}

		const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
			throw new MemorySecurityError(`proposal integrity check failed (nlink=${st ? st.nlink : 'missing'})`, 'PROPOSAL_NLINK_FAULT');
		}
		return { ok: true, path: targetPath, bytes, nlink: st.nlink };
	};
}

/**
 * Validate a bridge candidate against strict allowlists, pure ASCII <=400 char strings,
 * and scalar type hygiene (rejects unknown keys and nested Array/Object/Buffer/null scalars).
 */
export function validateCandSchema(cand) {
	if (!isPlainObject(cand)) {
		return { ok: false, errors: ['candidate must be a plain object'] };
	}
	const errors = [];
	for (const key of Object.keys(cand)) {
		if (FORBIDDEN_KEYS.has(key) || !CAND_ALLOWLIST.has(key)) {
			errors.push(`unknown_key:${key}`);
			continue;
		}
		const val = cand[key];
		if (val === undefined) continue;
		if (CAND_STRING_FIELDS.has(key)) {
			if (typeof val !== 'string') {
				errors.push(`${key}:must_be_string`);
			} else if (val.length > CAND_MAX_STRING_LEN) {
				errors.push(`${key}:exceeds_${CAND_MAX_STRING_LEN}_chars`);
			} else if (!PRINTABLE_ASCII.test(val)) {
				errors.push(`${key}:non_ascii_or_control`);
			}
		} else if (CAND_BOOLEAN_FIELDS.has(key)) {
			if (typeof val !== 'boolean') {
				errors.push(`${key}:must_be_boolean`);
			}
		} else if (CAND_NUMBER_FIELDS.has(key)) {
			if (typeof val !== 'number' || !Number.isFinite(val)) {
				errors.push(`${key}:must_be_finite_number`);
			}
		} else if (CAND_ARRAY_FIELDS.has(key)) {
			if (!Array.isArray(val)) {
				errors.push(`${key}:must_be_array`);
			} else if (val.length > CAND_MAX_ARRAY_LEN) {
				errors.push(`${key}:exceeds_${CAND_MAX_ARRAY_LEN}_items`);
			} else {
				for (let i = 0; i < val.length; i += 1) {
					const elem = val[i];
					if (typeof elem !== 'string') {
						errors.push(`${key}[${i}]:must_be_string`);
					} else if (elem.length > CAND_MAX_STRING_LEN) {
						errors.push(`${key}[${i}]:exceeds_${CAND_MAX_STRING_LEN}_chars`);
					} else if (!PRINTABLE_ASCII.test(elem)) {
						errors.push(`${key}[${i}]:non_ascii_or_control`);
					}
				}
			}
		}
	}
	return { ok: errors.length === 0, errors };
}

function readQuantifierAt(pattern, idx) {
	const ch = pattern[idx];
	if (ch === '+' || ch === '*' || ch === '?') {
		const isUnbounded = ch === '+' || ch === '*';
		return { len: 1, repeating: isUnbounded, unbounded: isUnbounded };
	}
	if (ch === '{') {
		let j = idx + 1;
		while (j < pattern.length && pattern[j] !== '}') j += 1;
		if (j < pattern.length && /^\{(\d+)(?:,(\d*))?\}$/.test(pattern.slice(idx, j + 1))) {
			const body = pattern.slice(idx + 1, j);
			const parts = body.split(',');
			const min = Number(parts[0]);
			const isUnbounded = parts.length === 2 && parts[1] === '';
			const max = parts.length === 2 ? (isUnbounded ? Infinity : Number(parts[1])) : min;
			return { len: j - idx + 1, repeating: max > 1, unbounded: isUnbounded };
		}
	}
	return null;
}

/**
 * Reject regex patterns with ReDoS risk: length > 200, backreferences, stacked quantifiers,
 * nested quantifiers such as (a+)+ or (.+)*, any repeating group containing alternation,
 * more than 2 unbounded quantifiers in total, or invalid syntax.
 */
export function checkRedosRisk(pattern) {
	if (typeof pattern !== 'string' || pattern.length === 0) {
		return { ok: false, reason: 't1:invalid-regex' };
	}
	if (pattern.length > REDOS_MAX_PATTERN_LEN) {
		return { ok: false, reason: 't1:redos-too-long' };
	}
	if (BACKREF_RE.test(pattern)) {
		return { ok: false, reason: 't1:redos-backreference' };
	}

	const stack = [{ hasQuantifier: false, hasAlt: false, branches: [''] }];
	let inClass = false;
	let unboundedCount = 0;
	let i = 0;

	while (i < pattern.length) {
		const ch = pattern[i];
		if (ch === '\\') {
			const top = stack[stack.length - 1];
			top.branches[top.branches.length - 1] += pattern.slice(i, i + 2);
			i += 2;
			continue;
		}
		if (inClass) {
			const top = stack[stack.length - 1];
			top.branches[top.branches.length - 1] += ch;
			if (ch === ']') inClass = false;
			i += 1;
			continue;
		}
		if (ch === '[') {
			inClass = true;
			const top = stack[stack.length - 1];
			top.branches[top.branches.length - 1] += ch;
			i += 1;
			continue;
		}
		if (ch === '(') {
			stack.push({ hasQuantifier: false, hasAlt: false, branches: [''] });
			if (pattern[i + 1] === '?') {
				const next = pattern[i + 2];
				if (next === ':') {
					i += 3;
					continue;
				}
				if (next === '=' || next === '!') {
					i += 3;
					continue;
				}
				if (next === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
					i += 4;
					continue;
				}
			}
			i += 1;
			continue;
		}
		if (ch === ')') {
			if (stack.length <= 1) {
				return { ok: false, reason: 't1:invalid-regex' };
			}
			const frame = stack.pop();
			const parent = stack[stack.length - 1];
			const q = readQuantifierAt(pattern, i + 1);
			if (q) {
				if (q.unbounded) {
					unboundedCount += 1;
					if (unboundedCount > 2) {
						return { ok: false, reason: 't1:redos-too-many-quantifiers' };
					}
				}
				if (frame.hasQuantifier && q.repeating) {
					return { ok: false, reason: 't1:redos-nested-quantifier' };
				}
				if (q.repeating && (frame.hasAlt || frame.branches.length > 1)) {
					return { ok: false, reason: 't1:redos-quantifier-alt' };
				}
				const qAfter = readQuantifierAt(pattern, i + 1 + q.len);
				if (qAfter && qAfter.len > 0 && pattern[i + 1 + q.len] !== '?') {
					return { ok: false, reason: 't1:redos-stacked-quantifier' };
				}
				if (q.repeating || frame.hasQuantifier) {
					parent.hasQuantifier = true;
				}
				if (frame.hasAlt || frame.branches.length > 1) {
					parent.hasAlt = true;
				}
				i += 1 + q.len;
				continue;
			}
			if (frame.hasQuantifier) {
				parent.hasQuantifier = true;
			}
			if (frame.hasAlt || frame.branches.length > 1) {
				parent.hasAlt = true;
			}
			i += 1;
			continue;
		}
		if (ch === '|') {
			const top = stack[stack.length - 1];
			top.hasAlt = true;
			top.branches.push('');
			i += 1;
			continue;
		}
		const q = readQuantifierAt(pattern, i);
		if (q) {
			if (q.unbounded) {
				unboundedCount += 1;
				if (unboundedCount > 2) {
					return { ok: false, reason: 't1:redos-too-many-quantifiers' };
				}
			}
			const top = stack[stack.length - 1];
			if (q.repeating) top.hasQuantifier = true;
			const nextIdx = i + q.len;
			const qAfter = readQuantifierAt(pattern, nextIdx);
			if (qAfter && pattern[nextIdx] !== '?') {
				return { ok: false, reason: 't1:redos-stacked-quantifier' };
			}
			top.branches[top.branches.length - 1] += pattern.slice(i, i + q.len);
			i += q.len;
			continue;
		}
		const top = stack[stack.length - 1];
		top.branches[top.branches.length - 1] += ch;
		i += 1;
	}

	if (stack.length !== 1 || inClass) {
		return { ok: false, reason: 't1:invalid-regex' };
	}
	try {
		new RegExp(pattern);
	} catch {
		return { ok: false, reason: 't1:invalid-regex' };
	}
	return { ok: true, reason: null };
}

function execRegexWithTimeout(re, sample) {
	try {
		return { ok: true, matched: Boolean(vm.runInNewContext('re.test(s)', { re, s: sample }, { timeout: 50 })) };
	} catch (err) {
		if (err && (err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /Script execution timed out/i.test(String(err.message || '')))) {
			return { ok: false, reason: 't1:redos-timeout' };
		}
		return { ok: false, reason: 't1:invalid-regex' };
	}
}

/**
 * Paired redSample/greenSample verification for T1 patterns.
 * Rejects ReDoS patterns, executes regex with a 50ms VM timeout, and returns t1:sample-mismatch
 * if regex fails to match redSample or matches greenSample.
 */
export function checkT1Pattern(pattern, redSample, greenSample) {
	if (typeof redSample !== 'string' || redSample === '' || typeof greenSample !== 'string' || greenSample === '') {
		return { ok: false, reason: 't1:sample-mismatch' };
	}
	if (redSample.length > CAND_MAX_STRING_LEN || greenSample.length > CAND_MAX_STRING_LEN) {
		return { ok: false, reason: 't1:sample-too-long' };
	}
	const risk = checkRedosRisk(pattern);
	if (!risk.ok) return risk;
	const re = new RegExp(pattern);
	const redRes = execRegexWithTimeout(re, redSample);
	if (!redRes.ok) return redRes;
	const greenRes = execRegexWithTimeout(re, greenSample);
	if (!greenRes.ok) return greenRes;
	if (!redRes.matched || greenRes.matched) {
		return { ok: false, reason: 't1:sample-mismatch' };
	}
	return { ok: true, reason: null };
}

function scanCandidateText(cand) {
	for (const field of ['id', 'class', 'cue', 'do', 'note', 'redSample', 'greenSample']) {
		if (cand[field] === undefined) continue;
		const res = scanTextField(cand[field], field);
		if (!res.ok) return res;
	}
	for (const arrField of ['tags', 'files', 'syms', 'projects']) {
		const arr = cand[arrField];
		if (!Array.isArray(arr)) continue;
		for (let i = 0; i < arr.length; i += 1) {
			const res = scanTextField(arr[i], `${arrField}[${i}]`);
			if (!res.ok) return res;
		}
	}
	return { ok: true, reason: null };
}

function hasBannedTag(tags) {
	if (!Array.isArray(tags)) return false;
	return tags.some((t) => BANNED_TAG_RE.test(String(t ?? '').trim()));
}

/**
 * T1: repeat-2 failures -> mine-rules proposal, with ReDoS check, paired red/green samples,
 * schema validation, carve-out scan, and hard ownerReviewRequired: true.
 */
export function evaluateT1(failures = []) {
	const groups = new Map();
	for (const row of Array.isArray(failures) ? failures : []) {
		if (!isPlainObject(row)) continue;
		const key = String(row.key || row.class || row.id || '').trim();
		if (!key) continue;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(row);
	}
	const proposals = [];
	const rejected = [];
	for (const [key, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		if (items.length < 2) continue;
		const first = items[0];
		const cand = {
			id: `t1-${cleanAscii(key, 48) || 'rule'}`,
			trigger: 'T1',
			kind: first.kind || 'trap',
			class: cleanAscii(first.class || key, 64),
			cue: first.cue,
			...(first.note !== undefined ? { note: first.note } : {}),
			pattern: first.pattern,
			redSample: first.redSample,
			greenSample: first.greenSample,
			count: items.length,
			ownerReviewRequired: true,
		};
		const schema = validateCandSchema(cand);
		if (!schema.ok) {
			rejected.push({ key, trigger: 'T1', reason: schema.errors.join('; ') });
			continue;
		}
		const patCheck = checkT1Pattern(first.pattern, first.redSample, first.greenSample);
		if (!patCheck.ok) {
			rejected.push({ key, trigger: 'T1', reason: patCheck.reason });
			continue;
		}
		const scan = scanCandidateText(cand);
		if (!scan.ok) {
			rejected.push({ key, trigger: 'T1', reason: scan.reason });
			continue;
		}
		proposals.push(cand);
	}
	return { ok: true, proposals, rejected };
}

/**
 * T2: mem:miss clusters >= 2, #95 b===0 gate, banned standalone tag check,
 * carve-out scan, and hard ownerReviewRequired: true.
 */
export function evaluateT2(misses = []) {
	const groups = new Map();
	for (const row of Array.isArray(misses) ? misses : []) {
		if (!isPlainObject(row) || row.kind !== 'mem:miss' || row.b === undefined) continue;
		const cluster = String(
			row.cluster || row.class || (Array.isArray(row.files) ? [...row.files].sort().join('|') : ''),
		).trim();
		if (!cluster) continue;
		if (!groups.has(cluster)) groups.set(cluster, []);
		groups.get(cluster).push(row);
	}
	const proposals = [];
	const rejected = [];
	for (const [cluster, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		if (items.length < 2) continue;
		const first = items.find((it) => typeof it.cue === 'string' && it.cue.trim() !== '') || items[0];
		const tags = items.flatMap((it) => (Array.isArray(it.tags) ? it.tags : []));
		if (hasBannedTag(tags)) {
			rejected.push({ cluster, trigger: 'T2', reason: 'banned_tag' });
			continue;
		}
		const allBaselineZero = items.every((it) => typeof it.b === 'number' && Number.isFinite(it.b) && it.b === 0);
		if (!allBaselineZero) {
			rejected.push({ cluster, trigger: 'T2', reason: 'baseline_b_nonzero' });
			continue;
		}
		const uniqueTags = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, CAND_MAX_ARRAY_LEN);
		const cand = {
			id: `t2-${cleanAscii(cluster, 48) || 'cluster'}`,
			trigger: 'T2',
			kind: first.cardKind || 'trap',
			class: cleanAscii(first.class || cluster, 64),
			cue: first.cue,
			...(first.note !== undefined ? { note: first.note } : {}),
			b: 0,
			count: items.length,
			tags: uniqueTags,
			ownerReviewRequired: true,
		};
		const schema = validateCandSchema(cand);
		if (!schema.ok) {
			rejected.push({ cluster, trigger: 'T2', reason: schema.errors.join('; ') });
			continue;
		}
		const scan = scanCandidateText(cand);
		if (!scan.ok) {
			rejected.push({ cluster, trigger: 'T2', reason: scan.reason });
			continue;
		}
		proposals.push(cand);
	}
	return { ok: true, proposals, rejected };
}

/**
 * T3: verified cross-project Repo saves >= 3, requiring diffTouchedFix: true
 * and always stamping ownerReviewRequired: true.
 */
export function evaluateT3(saves = []) {
	const groups = new Map();
	for (const row of Array.isArray(saves) ? saves : []) {
		if (!isPlainObject(row) || row.verified !== true) continue;
		const key = String(row.key || row.class || row.id || '').trim();
		if (!key) continue;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(row);
	}
	const proposals = [];
	const rejected = [];
	for (const [key, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		const projects = [...new Set(items.map((it) => String(it.project || '').trim()).filter(Boolean))].sort();
		if (projects.length < 3) continue;
		if (!items.every((it) => it.diffTouchedFix === true)) {
			rejected.push({ key, trigger: 'T3', reason: 'missing_diffTouchedFix' });
			continue;
		}
		const first = items[0];
		const cand = {
			id: `t3-${cleanAscii(key, 48) || 'save'}`,
			trigger: 'T3',
			kind: first.kind || 'recipe',
			class: cleanAscii(first.class || key, 64),
			cue: first.cue,
			...(first.note !== undefined ? { note: first.note } : {}),
			count: items.length,
			projectCount: projects.length,
			projects: projects.slice(0, CAND_MAX_ARRAY_LEN),
			diffTouchedFix: true,
			ownerReviewRequired: true,
		};
		const schema = validateCandSchema(cand);
		if (!schema.ok) {
			rejected.push({ key, trigger: 'T3', reason: schema.errors.join('; ') });
			continue;
		}
		const scan = scanCandidateText(cand);
		if (!scan.ok) {
			rejected.push({ key, trigger: 'T3', reason: scan.reason });
			continue;
		}
		proposals.push(cand);
	}
	return { ok: true, proposals, rejected };
}

/**
 * #141 T4: trajectory-eval bridge wired to U6 trajectory-eval-core.mjs with a locked trigger threshold (0.7).
 * Deterministic across repeated/reordered runs and fail-closed on malformed trajectory input or threshold overrides.
 */
export function evaluateT4(input, opts = {}) {
	if (opts && Object.hasOwn(opts, 'threshold') && opts.threshold !== undefined && opts.threshold !== T4_TRIGGER_THRESHOLD) {
		throw new MemorySecurityError(
			`T4 trigger threshold is locked at ${T4_TRIGGER_THRESHOLD}`,
			'T4_THRESHOLD_LOCKED',
		);
	}

	const failClosed = (reason, evaluation = null, extra = {}) => ({
		ok: false,
		trigger: 'T4',
		triggered: Boolean(evaluation && evaluation.triggered),
		blocked: true,
		threshold: T4_TRIGGER_THRESHOLD,
		evaluation,
		proposals: [],
		rejected: [{ trigger: 'T4', reason, ...extra }],
		summary: formatTrajectorySummary(evaluation),
	});

	let records = null;
	let evalRes = null;

	if (Array.isArray(input)) {
		records = input;
		evalRes = evaluateTrajectory(records, { threshold: T4_TRIGGER_THRESHOLD });
	} else if (typeof input === 'string') {
		const parsed = parseTrajectoryJsonl(input);
		records = parsed.records;
		evalRes = evaluateTrajectory(records, {
			threshold: T4_TRIGGER_THRESHOLD,
			malformedCount: parsed.malformedCount,
		});
	} else if (isPlainObject(input) && typeof input.filePath === 'string') {
		evalRes = scoreTrajectoryFile(input.filePath, { threshold: T4_TRIGGER_THRESHOLD });
		if (evalRes.ok) {
			try {
				records = parseTrajectoryJsonl(fs.readFileSync(input.filePath, 'utf8')).records;
			} catch {
				return failClosed('t4:file-reread-failed', evalRes);
			}
		}
	} else {
		return failClosed('t4:malformed-input');
	}

	if (!evalRes || !evalRes.ok) {
		return failClosed(evalRes?.reason || 't4:insufficient-data', evalRes);
	}
	if (evalRes.malformedCount > 0) {
		return failClosed('t4:malformed-trajectory-records', evalRes, { malformedCount: evalRes.malformedCount });
	}

	if (!evalRes.triggered) {
		return {
			ok: true,
			trigger: 'T4',
			triggered: false,
			blocked: false,
			threshold: T4_TRIGGER_THRESHOLD,
			evaluation: evalRes,
			proposals: [],
			rejected: [],
			summary: formatTrajectorySummary(evalRes),
		};
	}

	// Canonical order-independent digest so repeated or reordered trajectory runs produce identical proposals.
	const canonicalRows = (Array.isArray(records) ? records : [])
		.filter((r) => isPlainObject(r))
		.map((r) => JSON.stringify({
			gateId: typeof r.gateId === 'string' ? r.gateId : '',
			outcome: typeof r.outcome === 'string' ? r.outcome : '',
			retries: Number.isInteger(r.retries) ? r.retries : 0,
			rework: Number.isInteger(r.rework) ? r.rework : 0,
			runId: typeof r.runId === 'string' ? r.runId : '',
			score: typeof r.score === 'number' && Number.isFinite(r.score) ? r.score : null,
		}))
		.sort();
	const digest12 = crypto.createHash('sha256').update(canonicalRows.join('\n'), 'utf8').digest('hex').slice(0, 12);
	const gates = [...new Set((Array.isArray(records) ? records : [])
		.map((r) => (isPlainObject(r) && typeof r.gateId === 'string' ? cleanAscii(r.gateId, 32) : ''))
		.filter(Boolean))].sort();
	const gateSlug = (gates[0] || 'trajectory').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 28) || 'trajectory';

	const cand = {
		id: `t4-${gateSlug}-${digest12}`,
		trigger: 'T4',
		kind: 'trap',
		class: cleanAscii(`t4-${gateSlug}`, 64),
		cue: cleanAscii(
			`Investigate recurring trajectory degradation on ${gateSlug} (score ${evalRes.score} below ${T4_TRIGGER_THRESHOLD})`,
			CAND_MAX_STRING_LEN,
		),
		note: cleanAscii(formatTrajectorySummary(evalRes), CAND_MAX_STRING_LEN),
		b: 0,
		count: evalRes.validCount,
		score: evalRes.score,
		triggerThreshold: T4_TRIGGER_THRESHOLD,
		ownerReviewRequired: true,
	};

	const schema = validateCandSchema(cand);
	if (!schema.ok) {
		return failClosed(schema.errors.join('; '), evalRes);
	}
	const scan = scanCandidateText(cand);
	if (!scan.ok) {
		return failClosed(scan.reason, evalRes);
	}

	return {
		ok: true,
		trigger: 'T4',
		triggered: true,
		blocked: false,
		threshold: T4_TRIGGER_THRESHOLD,
		evaluation: evalRes,
		proposals: [cand],
		rejected: [],
		summary: formatTrajectorySummary(evalRes),
	};
}

function readShadowRows(logPath, key, stopAt) {
	const abs = path.resolve(logPath);
	const st = assertSafeRegularFile(abs, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) return [];
	const raw = fs.readFileSync(abs, 'utf8');
	const lines = raw.split('\n');
	const rows = [];
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
		if (line === '') continue;
		if (!PRINTABLE_ASCII.test(line) || Buffer.byteLength(line, 'utf8') > SHADOW_ROW_MAX_BYTES) {
			throw new MemorySecurityError(`bridge shadow row ${i + 1} violates ASCII/400B contract`, 'INVALID_SHADOW_ROW');
		}
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new MemorySecurityError(`bridge shadow row ${i + 1} is invalid JSON`, 'CORRUPT_SHADOW_LOG');
		}
		if (!verifyMemoryRow(parsed, key)) {
			throw new MemorySecurityError(`bridge shadow row ${i + 1} HMAC verification failed`, 'SHADOW_HMAC_TAMPER');
		}
		rows.push({ rawLine: line, obj: parsed });
	}
	return rows;
}

/**
 * Append one signed shadow-evt-0461-p2-self-improvement-bridge run row with strictly contiguous seq 1..N.
 */
export function recordBridgeRun({
	logPath,
	key,
	kid = 'k1',
	seq,
	clean = true,
	nonEmpty = true,
	runId,
	at,
	stopAt = null,
} = {}) {
	if (key === null || key === undefined) {
		throw new MemorySecurityError('signing key required for bridge shadow log', 'NULL_KEY');
	}
	if (!Number.isInteger(seq) || seq < 1) {
		throw new MemorySecurityError(`invalid bridge shadow seq: ${seq}`, 'INVALID_SHADOW_SEQ');
	}
	const abs = path.resolve(logPath);
	if (hasSymlinkAncestor(abs, stopAt)) {
		throw new MemorySecurityError(`shadow log traverses symlink or junction: ${abs}`, 'SYMLINK_REJECTED');
	}
	const existing = readShadowRows(abs, key, stopAt);
	const expectedSeq = existing.length + 1;
	if (seq !== expectedSeq) {
		throw new MemorySecurityError(
			`bridge shadow seq gap/rollback: got ${seq}, expected ${expectedSeq}`,
			'SHADOW_SEQ_GAP',
		);
	}
	const isoAt = at && !Number.isNaN(Date.parse(at)) ? String(at) : new Date().toISOString();
	const baseRow = {
		at: isoAt,
		shadow: BRIDGE_SHADOW_ID,
		seq,
		clean: Boolean(clean),
		nonEmpty: Boolean(nonEmpty),
		runId: cleanAscii(runId || `run-${seq}`, 48) || `run-${seq}`,
		rollbackLatchPath: null,
	};
	const signed = signMemoryRow(baseRow, key, kid);
	const line = JSON.stringify(signed);
	if (!PRINTABLE_ASCII.test(line) || Buffer.byteLength(line, 'utf8') > SHADOW_ROW_MAX_BYTES) {
		throw new MemorySecurityError('bridge shadow row violates ASCII/400B contract', 'INVALID_SHADOW_ROW');
	}
	const prefix = existing.length > 0 ? `${existing.map((e) => e.rawLine).join('\n')}\n` : '';
	writeAtomic(abs, `${prefix}${line}\n`);
	return { ok: true, seq, row: signed, logPath: abs };
}

/**
 * Verify signed bridge shadow log: contiguous monotonic seq 1..N, n >= 10 clean non-empty runs,
 * and rollbackLatchPath === null.
 */
export function checkBridgeGraduation({ logPath, key, stopAt = null } = {}) {
	if (key === null || key === undefined) {
		throw new MemorySecurityError('signing key required to verify bridge graduation', 'NULL_KEY');
	}
	const abs = path.resolve(logPath);
	const st = assertSafeRegularFile(abs, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) {
		return {
			graduated: false,
			reason: 'missing_log',
			shadow: BRIDGE_SHADOW_ID,
			cleanRuns: 0,
			totalRuns: 0,
			rollbackLatchPath: null,
		};
	}
	const rows = readShadowRows(abs, key, stopAt);
	let cleanRuns = 0;
	let dirtyRuns = 0;
	for (let i = 0; i < rows.length; i += 1) {
		const r = rows[i].obj;
		if (r.shadow !== BRIDGE_SHADOW_ID) {
			return {
				graduated: false,
				reason: 'wrong_shadow_id',
				shadow: BRIDGE_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: null,
			};
		}
		if (r.rollbackLatchPath !== null) {
			return {
				graduated: false,
				reason: 'rollback_latch_present',
				shadow: BRIDGE_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: r.rollbackLatchPath,
			};
		}
		if (r.seq !== i + 1) {
			return {
				graduated: false,
				reason: 'seq_gap',
				shadow: BRIDGE_SHADOW_ID,
				cleanRuns,
				totalRuns: rows.length,
				rollbackLatchPath: null,
			};
		}
		if (r.clean !== true) {
			dirtyRuns += 1;
		} else if (r.nonEmpty === true) {
			cleanRuns += 1;
		}
	}
	if (dirtyRuns > 0) {
		return {
			graduated: false,
			reason: 'unclean_run',
			shadow: BRIDGE_SHADOW_ID,
			cleanRuns,
			dirtyRuns,
			totalRuns: rows.length,
			rollbackLatchPath: null,
		};
	}
	if (cleanRuns < GRADUATION_MIN_RUNS) {
		return {
			graduated: false,
			reason: 'insufficient_clean_runs',
			shadow: BRIDGE_SHADOW_ID,
			cleanRuns,
			totalRuns: rows.length,
			rollbackLatchPath: null,
		};
	}
	return {
		graduated: true,
		reason: null,
		shadow: BRIDGE_SHADOW_ID,
		cleanRuns,
		totalRuns: rows.length,
		rollbackLatchPath: null,
	};
}
