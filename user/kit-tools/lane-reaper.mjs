#!/usr/bin/env node
// Warm-lane reaper (L5): DEAD_CUT on zero remaining lane-role units or Checker roles, <=9 pings / 40.5m Claude /
// 5m AGY idle bounds, >30% 5-unit flush breaker disabling lookahead, capsuleDrop cold-mode fallback, and fail-closed
// <git-common>/evt-0401-rollback.json latch reader. Pure ASCII, Node built-ins only.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readRollbackLatch } from './lane-ctl.mjs';

export const MAX_CLAUDE_PINGS = 9;
export const CLAUDE_MAX_IDLE_MS = 40.5 * 60 * 1000;
export const AGY_MAX_IDLE_MS = 5 * 60 * 1000;
export const FLUSH_WINDOW_UNITS = 5;
export const FLUSH_BREAKER_THRESHOLD = 0.30;

const CHECKER_ROLE_RE = /^(?:checker|test-reviewer)$/i;
const AGY_PROVIDER_RE = /^(?:agy|antigravity|gemini)$/i;

export function evaluateWorkerReap({
	provider = 'claude',
	role = 'builder',
	remainingInLaneRoleUnits = 0,
	idleMs = 0,
	pingsSent = 0,
	commonDir = null,
	rollback = null,
} = {}) {
	const latch = rollback !== null ? rollback : (commonDir ? readRollbackLatch(commonDir) : { active: false });
	if (latch && latch.active) {
		return {
			action: 'DEAD_CUT',
			reason: latch.reason || 'rollback_active',
			coldMode: true,
			durationMs: 0,
			costUsd: 0,
			canPing: false,
			exitCode: latch.exitCode,
			hookFault: latch.hookFault,
		};
	}

	const cleanRole = String(role || '').trim().toLowerCase();
	if (CHECKER_ROLE_RE.test(cleanRole)) {
		return {
			action: 'DEAD_CUT',
			reason: 'checker_zero_rollover',
			durationMs: 0,
			costUsd: 0,
			canPing: false,
		};
	}

	const remaining = Number(remainingInLaneRoleUnits);
	if (!Number.isFinite(remaining) || remaining <= 0) {
		return {
			action: 'DEAD_CUT',
			reason: 'no_remaining_units',
			durationMs: 0,
			costUsd: 0,
			canPing: false,
		};
	}

	const idle = Math.max(0, Number(idleMs) || 0);
	const pings = Math.max(0, Number(pingsSent) || 0);
	const prov = String(provider || 'claude').trim().toLowerCase();

	if (AGY_PROVIDER_RE.test(prov)) {
		if (pings > 0) {
			return { action: 'DEAD_CUT', reason: 'agy_no_ping_allowed', durationMs: 0, costUsd: 0, canPing: false };
		}
		if (idle > AGY_MAX_IDLE_MS) {
			return { action: 'DEAD_CUT', reason: 'agy_idle_exceeded', durationMs: 0, costUsd: 0, canPing: false };
		}
		return { action: 'KEEP_ALIVE', reason: 'within_budget', canPing: false };
	}

	if (pings > MAX_CLAUDE_PINGS) {
		return { action: 'DEAD_CUT', reason: 'claude_ping_cap_exceeded', durationMs: 0, costUsd: 0, canPing: false };
	}
	if (idle > CLAUDE_MAX_IDLE_MS) {
		return { action: 'DEAD_CUT', reason: 'claude_idle_exceeded', durationMs: 0, costUsd: 0, canPing: false };
	}
	return {
		action: 'KEEP_ALIVE',
		reason: 'within_budget',
		canPing: pings < MAX_CLAUDE_PINGS && idle <= CLAUDE_MAX_IDLE_MS,
	};
}

export function evaluateFlushBreaker(history = [], {
	windowSize = FLUSH_WINDOW_UNITS,
	threshold = FLUSH_BREAKER_THRESHOLD,
	capsuleDrop = 0,
} = {}) {
	if (Number(capsuleDrop) > 0) {
		return {
			tripped: true,
			coldMode: true,
			lookaheadEnabled: false,
			flushRate: 1,
			flushedCount: 0,
			windowCount: 0,
			reason: 'capsule_drop',
		};
	}
	const list = Array.isArray(history) ? history : [];
	const win = Math.max(1, Number(windowSize) || FLUSH_WINDOW_UNITS);
	const recent = list.slice(-win);
	const flushedCount = recent.filter((x) => (typeof x === 'boolean' ? x : Boolean(x && x.flushed))).length;
	const flushRate = recent.length > 0 ? flushedCount / recent.length : 0;
	const tripped = recent.length >= win && flushRate > threshold;
	return {
		tripped,
		coldMode: false,
		lookaheadEnabled: !tripped,
		flushRate,
		flushedCount,
		windowCount: recent.length,
		reason: tripped ? 'flush_rate_exceeded' : 'ok',
	};
}

export function reapSession({ commonDir = null, workers = [], history = [], capsuleDrop = 0 } = {}) {
	const latch = commonDir ? readRollbackLatch(commonDir) : { active: false };
	const breaker = evaluateFlushBreaker(history, { capsuleDrop });
	const decisions = (Array.isArray(workers) ? workers : []).map((w) => ({
		id: w && w.id ? String(w.id) : '',
		...evaluateWorkerReap({ ...(w || {}), commonDir, rollback: latch }),
	}));
	return {
		rollbackActive: Boolean(latch.active),
		exitCode: latch.exitCode,
		hookFault: latch.hookFault,
		breaker,
		lookaheadEnabled: !latch.active && breaker.lookaheadEnabled,
		decisions,
	};
}

function runDirectly() {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (runDirectly()) {
	const get = (f) => {
		const i = process.argv.indexOf(f);
		return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
	};
	const commonDir = get('--common');
	const payloadRaw = get('--reap');
	if (payloadRaw) {
		const input = JSON.parse(payloadRaw);
		const res = reapSession({ commonDir, ...input });
		process.stdout.write(`${JSON.stringify(res)}\n`);
		process.exitCode = res.hookFault ? 2 : 0;
	} else {
		const latch = readRollbackLatch(commonDir);
		process.stdout.write(`${JSON.stringify({ rollbackActive: latch.active, reason: latch.reason || '' })}\n`);
		process.exitCode = latch.hookFault ? 2 : 0;
	}
}
