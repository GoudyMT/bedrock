// Speed & Flow (v2.2.0): gear dispatch contracts - circuit breaker, budget latch, Stage-2 rollover gate and a DAG
// ready queue. Standalone on Node built-ins only, and every fault closes the gate rather than opening it.
import fs from 'node:fs';
import path from 'node:path';

const ROLLOVER_TOKEN_CAP = 75000;
// Only these roles may carry a warm context forward; test reviewers and checkers must always start cold.
const WARM_ROLES = ['builder', 'tester'];
const EPSILON_USD = 1e-9;

const isAmount = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;

/**
 * Nygard circuit breaker: CLOSED -> OPEN at the failure threshold -> HALF-OPEN after the cooldown (one probe).
 *
 * Args:
 *     failureThreshold: consecutive failures that trip the breaker (positive integer)
 *     cooldownMs: how long OPEN blocks before a probe is allowed
 *
 * Returns:
 *     { state(), allow(nowMs), recordFailure(nowMs), recordSuccess() }
 */
export function createCircuitBreaker({ failureThreshold = 3, cooldownMs = 30000 } = {}) {
	if (!Number.isInteger(failureThreshold) || failureThreshold < 1 || !isAmount(cooldownMs)) {
		throw new Error('circuit breaker needs a positive failureThreshold and a non-negative cooldownMs');
	}
	let state = 'CLOSED';
	let failures = 0;
	let since = 0;
	return {
		state: () => state,
		peek(nowMs = Date.now()) {
			if (!Number.isFinite(nowMs)) return false;
			if (state === 'CLOSED') return true;
			return nowMs - since >= cooldownMs;
		},
		allow(nowMs = Date.now()) {
			if (!Number.isFinite(nowMs)) return false;
			if (state === 'CLOSED') return true;
			// HALF-OPEN also waits out a cooldown, so a probe that never reports cannot wedge the breaker.
			if (nowMs - since < cooldownMs) return false;
			state = 'HALF-OPEN';
			since = nowMs;
			return true;
		},
		recordFailure(nowMs = Date.now()) {
			const at = Number.isFinite(nowMs) ? nowMs : Date.now();
			failures += 1;
			if (state === 'HALF-OPEN' || (state === 'CLOSED' && failures >= failureThreshold)) {
				state = 'OPEN';
				since = at;
			}
		},
		recordSuccess() {
			// A late success from work dispatched before the trip must not close an OPEN breaker.
			if (state === 'OPEN') return;
			state = 'CLOSED';
			failures = 0;
		},
	};
}

// lstat, never stat: a link (or a Windows junction) would send the ledger or the estop somewhere else.
function lstatPlain(file) {
	let st;
	try {
		st = fs.lstatSync(file);
	} catch (err) {
		if (err.code === 'ENOENT') return null;
		throw err;
	}
	if (st.isSymbolicLink()) throw new Error(`symlink rejected: ${path.basename(file)}`);
	if (!st.isFile()) throw new Error(`not a regular file: ${path.basename(file)}`);
	return st;
}

const asciiJson = (value) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * Local spend cap with a JSONL ledger and a latching emergency stop.
 *
 * Args:
 *     ledgerFile: JSONL file, one line per spend
 *     maxUsd: the cap on the ledger's total
 *     estopFile: its presence means stopped
 *
 * Returns:
 *     { escrowCheck(usd), recordSpend(entry), tripEstop(reason), estopTripped() }
 */
export function createBudgetLatch({ ledgerFile, maxUsd, estopFile } = {}) {
	if (!ledgerFile || !estopFile || !isAmount(maxUsd)) {
		throw new Error('budget latch needs ledgerFile, estopFile and a non-negative maxUsd');
	}
	lstatPlain(ledgerFile);
	lstatPlain(estopFile);
	let latched = false;

	const estopTripped = () => {
		if (latched) return true;
		try {
			latched = lstatPlain(estopFile) !== null;
		} catch {
			return true;
		}
		return latched;
	};

	// Throws on any unreadable row: an unknown total is never treated as zero.
	const spent = () => {
		if (lstatPlain(ledgerFile) === null) return 0;
		let total = 0;
		for (const line of fs.readFileSync(ledgerFile, 'utf8').split('\n')) {
			if (!line.trim()) continue;
			const { usd } = JSON.parse(line);
			if (!isAmount(usd)) throw new Error('bad ledger row');
			total += usd;
		}
		return total;
	};

	return {
		estopTripped,
		escrowCheck(usd) {
			if (!isAmount(usd) || estopTripped()) return false;
			try {
				return spent() + usd <= maxUsd + EPSILON_USD;
			} catch {
				return false;
			}
		},
		recordSpend({ usd, unit, note } = {}) {
			if (!isAmount(usd)) throw new Error('recordSpend needs a non-negative usd');
			lstatPlain(ledgerFile);
			fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
			fs.appendFileSync(ledgerFile, `${asciiJson({ usd, unit, note, ts: new Date().toISOString() })}\n`, 'utf8');
		},
		tripEstop(reason) {
			// Latch in memory first, so a failed write still stops this process.
			latched = true;
			lstatPlain(estopFile);
			fs.mkdirSync(path.dirname(estopFile), { recursive: true });
			fs.writeFileSync(estopFile, `${asciiJson({ reason: String(reason ?? ''), ts: new Date().toISOString() })}\n`, 'utf8');
		},
	};
}

/**
 * Whether a finished Stage-2 worker may take the next unit on its warm context.
 *
 * Args:
 *     state: { tokens, compactions, retries, rolloverCount, role, nextRole, lane, nextLane }
 *
 * Returns:
 *     { ok: true } or { ok: false, reason }
 */
export function canRollover(state) {
	const no = (reason) => ({ ok: false, reason });
	if (!state || typeof state !== 'object') return no('no worker state');
	const { tokens, compactions, retries, rolloverCount, role, nextRole, lane, nextLane } = state;
	if (!isAmount(tokens) || tokens >= ROLLOVER_TOKEN_CAP) return no(`tokens must be under ${ROLLOVER_TOKEN_CAP}`);
	if (compactions !== 0) return no('worker context was compacted');
	if (retries !== 0) return no('worker has retried');
	if (rolloverCount !== 0) return no('worker already rolled over');
	if (!WARM_ROLES.includes(role)) return no('role must start cold');
	if (role !== nextRole) return no('role mismatch');
	if (typeof lane !== 'string' || !lane || lane !== nextLane) return no('lane mismatch');
	return { ok: true };
}

// Plan paths normalize via POSIX rules and reject absolute or parent-escaping spellings, so one file cannot be locked twice.
function fileKey(f) {
	if (typeof f !== 'string') throw new Error('invalid file path');
	const raw = f.trim().replace(/\\/g, '/');
	if (!raw || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw)) throw new Error('invalid file path');
	const norm = path.posix.normalize(raw).replace(/\/+$/, '');
	if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
		throw new Error('invalid file path');
	}
	return norm.toLowerCase();
}
const fileKeys = (files) => (files instanceof Set || Array.isArray(files) ? [...files].map(fileKey) : []);

/**
 * The units that may be dispatched now: dependencies done, files disjoint from in-flight and from each other.
 *
 * Args:
 *     source: plan-graph shape { units: [{ id, files, runs, after }] } or the adapter shape { planSha256, units, deps }
 *     options: { completed: ids, inFlight: [{ id, files }], breaker, budget, nowMs }
 *
 * Returns:
 *     { ok, ready: [units], reason? } - ok false means dispatch is halted and ready is empty
 */
export function planReadyQueue(source, { completed = [], inFlight = [], breaker, budget, nowMs = Date.now() } = {}) {
	const halt = (reason) => ({ ok: false, ready: [], reason });
	try {
		if (!breaker || !budget) return halt('breaker and budget are required');
		if (budget.estopTripped()) return halt('estop tripped');
		const units = source && source.units;
		if (!Array.isArray(units) || units.some((u) => !u || !u.id)) return halt('plan has no valid units');
		if (new Set(units.map((u) => u.id)).size !== units.length) return halt('duplicate unit id');

		const done = new Set(completed);
		const byId = new Map(units.map((u) => [u.id, u]));
		const running = new Set();
		const locked = new Set();
		// A unit that runs alone, or names no files, cannot be proven disjoint from anything.
		const isExclusive = (u) => u.runs === 'alone' || fileKeys(u.files).length === 0;
		let exclusive = false;
		let inFlightCost = 0;
		for (const entry of inFlight) {
			const id = typeof entry === 'string' ? entry : entry.id;
			const unit = { ...byId.get(id), ...(typeof entry === 'string' ? {} : entry) };
			const usd = unit.estimatedUsd ?? 0;
			if (!isAmount(usd)) return halt('bad estimatedUsd');
			inFlightCost += usd;
			running.add(id);
			if (isExclusive(unit)) exclusive = true;
			for (const key of fileKeys(unit.files)) locked.add(key);
		}

		let ready = [];
		for (const unit of units) {
			if (exclusive) break;
			if (done.has(unit.id) || running.has(unit.id) || unit.unknownAfter) continue;
			const adapterDeps = source.deps && Object.hasOwn(source.deps, unit.id) ? source.deps[unit.id] : [];
			if (![...(unit.after || []), ...adapterDeps].every((d) => done.has(d))) continue;
			const keys = fileKeys(unit.files);
			if (keys.some((k) => locked.has(k))) continue;
			if (isExclusive(unit)) {
				if (running.size || ready.length) continue;
				exclusive = true;
			}
			ready.push(unit);
			for (const k of keys) locked.add(k);
		}

		const state = typeof breaker.state === 'function' ? breaker.state() : breaker.state;
		if (ready.length === 0) {
			// Peek on an empty wave so an elapsed cooldown does not spend the HALF-OPEN probe with zero work.
			if (state === 'OPEN') {
				const canProbe = typeof breaker.peek === 'function' ? breaker.peek(nowMs) : false;
				if (!canProbe) return halt('circuit breaker is open');
			}
			return { ok: true, ready: [] };
		}

		const candidate = state === 'CLOSED' ? ready : ready.slice(0, 1);
		let cost = inFlightCost;
		for (const unit of candidate) {
			const usd = unit.estimatedUsd ?? 0;
			if (!isAmount(usd)) return halt('bad estimatedUsd');
			cost += usd;
		}
		// Check escrow before calling breaker.allow() so a budget denial never spends a HALF-OPEN probe.
		if (!budget.escrowCheck(cost)) return halt('budget escrow denied');
		if (!breaker.allow(nowMs)) return halt('circuit breaker is open');
		const after = typeof breaker.state === 'function' ? breaker.state() : breaker.state;
		ready = after === 'HALF-OPEN' ? candidate.slice(0, 1) : candidate;
		return { ok: true, ready };
	} catch {
		return halt('dispatch fault');
	}
}
