// Speed & Flow (v2.2.0): warm worktree slots with disjoint file locks, test-run dedup and sharding, and the velocity
// scorecard. CLI: node worktree-pool.mjs --scorecard <file> (exit 0 PASS, 1 HOLD V2.1).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_SLOTS = 4;
const DEFAULT_SHARDS = 4;

// Same spelling rule as the ready queue: POSIX normalize and reject absolute or parent-escaping paths.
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

/**
 * A pool of reusable slots, where no two active slots hold the same file.
 *
 * Args:
 *     maxSlots: the most slots active at once
 *
 * Returns:
 *     { acquire({ unitId, files }), release(slotId) }
 */
export function createWorktreePool({ maxSlots = DEFAULT_SLOTS } = {}) {
	if (!Number.isInteger(maxSlots) || maxSlots < 1) throw new Error('maxSlots must be a positive integer');
	const active = new Map();
	const free = [];
	let created = 0;
	return {
		acquire({ unitId, files } = {}) {
			const no = (reason) => ({ ok: false, reason });
			if (!unitId || !Array.isArray(files) || files.length === 0) return no('acquire needs a unitId and files');
			let keys;
			try {
				keys = files.map(fileKey);
			} catch {
				return no('invalid file path');
			}
			for (const slot of active.values()) {
				if (slot.unitId === unitId) return no('unit already holds a slot');
				if (keys.some((k) => slot.keys.has(k))) return no(`files are locked by ${slot.unitId}`);
			}
			if (active.size >= maxSlots) return no('no free slot');
			// A released slot is reused first: its worktree is already warm.
			const slotId = free.length ? free.pop() : `slot-${++created}`;
			active.set(slotId, { unitId, keys: new Set(keys) });
			return { ok: true, slotId };
		},
		release(slotId) {
			if (!active.delete(slotId)) return { ok: false, reason: 'slot is not active' };
			free.push(slotId);
			return { ok: true };
		},
	};
}

/**
 * Drop units whose SHA already ran, then deal the remaining test files evenly across shards.
 *
 * Args:
 *     units: [{ id, sha, tests }]
 *     options: { lastRunShas: { id: sha }, shards }
 *
 * Returns:
 *     { skipped: [ids], shards: [[test files]] }
 */
export function dedupTestRuns(units, { lastRunShas = {}, shards = DEFAULT_SHARDS } = {}) {
	if (!Number.isInteger(shards) || shards < 1) throw new Error('shards must be a positive integer');
	const skipped = [];
	const tests = new Set();
	for (const unit of units) {
		// A unit with no SHA is never skipped: nothing shows it is unchanged.
		if (unit.sha && Object.hasOwn(lastRunShas, unit.id) && lastRunShas[unit.id] === unit.sha) skipped.push(unit.id);
		else for (const t of unit.tests || []) tests.add(t);
	}
	const out = Array.from({ length: shards }, () => []);
	[...tests].sort().forEach((t, i) => out[i % shards].push(t));
	return { skipped, shards: out };
}

/**
 * The speed gate: it passes only when nothing escaped review.
 *
 * Args:
 *     input: { escapedFindings, medianCycleMin?, cacheHitRate? }
 *
 * Returns:
 *     { ok, verdict: 'PASS' | 'HOLD V2.1', advisors, reason? } - advisors are notes and never change the verdict
 */
export function evaluateVelocityScorecard(input) {
	const advisors = {};
	for (const key of ['medianCycleMin', 'cacheHitRate']) {
		if (input && Number.isFinite(input[key])) advisors[key] = input[key];
	}
	if (input && typeof input === 'object' && Object.hasOwn(input, 'escapedFindings') && input.escapedFindings === 0) {
		return { ok: true, verdict: 'PASS', advisors };
	}
	return { ok: false, verdict: 'HOLD V2.1', advisors, reason: 'escapedFindings must be the integer 0' };
}

function main(argv) {
	const file = argv[0] === '--scorecard' ? argv[1] : undefined;
	let input = null;
	try {
		if (file) {
			const text = fs.readFileSync(file, 'utf8');
			// PowerShell writes a byte order mark, which JSON.parse refuses.
			input = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
		}
	} catch {
		input = null;
	}
	const res = evaluateVelocityScorecard(input);
	process.stdout.write(`${JSON.stringify(res)}\n`);
	process.exitCode = res.ok ? 0 : 1;
}

// Real paths on both sides, so a run through a linked folder still counts as a direct run.
const isCli = () => {
	try {
		return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
};
if (isCli()) main(process.argv.slice(2));
