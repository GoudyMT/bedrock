// The springboard formatter (#38): a refusal says what, where, how to fix it and what to run next, in a bounded number of
// bytes. A clean allow says nothing. A security hold never carries a way around itself, so its fix and next are fixed text
// written here, never the caller's.
export const CLI_MAX_BYTES = 250;
export const HOOK_MAX_BYTES = 128;
export const LANES = Object.freeze(['mechanical', 'security']);
export const SECURITY_HOLDS = Object.freeze(['security', 'test-integrity', 'protected']);

const MECHANICAL_KINDS = new Set(['mechanical', 'lint']);
const BYPASS = /--no-verify|--force|--unlock-gate|--admin|\bcommit\s+(?:[^\n]*\s)?-n\b|core\.hooksPath|KIT_OWNER_PUSH|auto-?fix|bypass|\b(rm|del|remove|delete|unlink)\b[^|;]*lock|[;&`$]|\|(?!\s*(?:at |fix: |next: ))/i;
const SAFE_FIX = 'stop and ask the owner';
const SAFE_NEXT = 'wait for the owner';
const SAFE_WHAT = 'hold triggered';
const SAFE_WHERE = 'see the hold log';

const SHA40_RE = /^[0-9a-f]{40}$/i;
const INT_RE = /^\d+$/;

const validSha = (v) => (typeof v === 'string' && SHA40_RE.test(v) ? v.toLowerCase() : null);
const validInt = (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? String(v) : (typeof v === 'string' && INT_RE.test(v) ? v : null));

/** Frozen closed allowlist table for mechanical `next` commands (40-hex SHA or integer args only). */
export const SPRINGBOARD_NEXT_TABLE = Object.freeze({
	'forward-walk': (a = {}) => {
		const sha = validSha(a.sha);
		return sha ? `node scripts/forward-walk.mjs --base ${sha}` : 'node scripts/forward-walk.mjs --base HEAD';
	},
	'ci-map-resolve': (a = {}) => {
		const sha = validSha(a.sha);
		return sha ? `node scripts/ci-map-resolve.mjs --base ${sha} --mode sizing` : null;
	},
	'ci-budget': (a = {}) => {
		const shards = a.shards === undefined ? null : validInt(a.shards);
		if (a.shards !== undefined && shards === null) return null;
		return shards ? `node scripts/ci-budget.mjs --shards ${shards}` : 'node scripts/ci-budget.mjs --jobs jobs.json';
	},
	'tag-parity': (a = {}) => {
		const sha = validSha(a.sha);
		return sha ? `node scripts/release-tag-verify.mjs --mode pr --base ${sha}` : null;
	},
	'plan-check': () => 'node user/kit-tools/plan-check.mjs --preflight',
	'merge-gate': (a = {}) => {
		const pr = validInt(a.pr);
		return pr ? `node user/kit-tools/merge-gate.mjs check ${pr}` : null;
	},
	'pre-push': (a = {}) => {
		const sha = validSha(a.sha);
		return sha ? `node scripts/verify.mjs --ci-parity ${sha}` : null;
	},
	'test-integrity': (a = {}) => {
		const sha = validSha(a.sha);
		return sha ? `node scripts/test-integrity.mjs ${sha}` : null;
	},
	'patch-chain': (a = {}) => {
		const count = validInt(a.count);
		return count ? `audit main chain (${count}) before next PR` : null;
	},
	lint: () => 'node scripts/order-lint.mjs --root .',
});

/** Resolve a mechanical `next` command strictly from SPRINGBOARD_NEXT_TABLE[gate]; fails closed to SAFE_NEXT. */
export function resolveMechanicalNext(gate, nextArgs = {}) {
	if (typeof gate !== 'string' || !Object.hasOwn(SPRINGBOARD_NEXT_TABLE, gate)) return SAFE_NEXT;
	if (nextArgs !== null && nextArgs !== undefined && (typeof nextArgs !== 'object' || Array.isArray(nextArgs))) return SAFE_NEXT;
	const args = nextArgs || {};
	for (const [k, v] of Object.entries(args)) {
		if (v === undefined) continue;
		const ok = k === 'sha' ? validSha(v) !== null : validInt(v) !== null;
		if (!ok) return SAFE_NEXT;
	}
	const rendered = SPRINGBOARD_NEXT_TABLE[gate](args);
	if (typeof rendered !== 'string' || !rendered || hasBypassHint(rendered)) return SAFE_NEXT;
	return clean(rendered);
}

/** The text of a clean allow: nothing. */
export function formatAllow() {
	return '';
}

/** The lane of a hold kind. Only a known mechanical kind is mechanical; anything else fails closed to security. */
export function classifyHoldLane(holdKind) {
	return MECHANICAL_KINDS.has(holdKind) ? 'mechanical' : 'security';
}

/** True when the text names a way around a guard. */
export function hasBypassHint(text) {
	return BYPASS.test(String(text ?? ''));
}

// One line of printable ASCII.
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').replace(/[^\x20-\x7e]/g, '?').trim();
const cut = (s, n) => (s.length <= n ? s : n <= 2 ? s.slice(0, n) : `${s.slice(0, n - 2)}..`);

// The parts joined under their labels, the longest part shortened first until the whole fits.
function fit(parts, max) {
	const labels = ['', ' | at ', ' | fix: ', ' | next: '];
	const vals = [...parts];
	const join = () => vals.map((v, i) => (v ? labels[i] + v : '')).join('');
	let text = join();
	while (text.length > max) {
		const longest = vals.reduce((a, v, i) => (v.length > vals[a].length ? i : a), 0);
		if (vals[longest].length <= 3) return text.slice(0, max);
		vals[longest] = cut(vals[longest], vals[longest].length - 1);
		text = join();
	}
	return text;
}

/**
 * One refusal as a springboard line.
 *
 * Args:
 *     opts: { lane?, holdKind?, surface?, what, where, fix?, next? }; surface is 'cli' (default) or 'hook'
 *
 * Returns:
 *     { ok, text, bytes, lane, surface, errors }
 */
export function formatSpringboard({ lane, holdKind, surface = 'cli', what, where, fix, next, gate, nextArgs, escalate = false } = {}) {
	const kinds = [lane, holdKind].filter((k) => k !== undefined && k !== null);
	const resolved = kinds.length && kinds.every((k) => classifyHoldLane(k) === 'mechanical') ? 'mechanical' : 'security';
	// An unknown surface gets the smaller cap.
	const on = surface === 'cli' ? 'cli' : 'hook';
	const errors = [];
	let parts = [clean(what), clean(where), clean(fix), clean(next)];
	if (!parts[0]) errors.push('what is missing');
	if (!parts[1]) errors.push('where is missing');
	if (resolved === 'security') {
		parts = [
			hasBypassHint(parts[0]) || !parts[0] ? SAFE_WHAT : parts[0],
			hasBypassHint(parts[1]) || !parts[1] ? SAFE_WHERE : parts[1],
			SAFE_FIX,
			SAFE_NEXT,
		];
	} else {
		if (hasBypassHint(parts[2])) parts[2] = SAFE_FIX;
		if (escalate) {
			parts[3] = SAFE_NEXT;
		} else if (gate !== undefined) {
			parts[3] = resolveMechanicalNext(gate, nextArgs);
		} else if (hasBypassHint(parts[3])) {
			parts[3] = SAFE_NEXT;
		}
	}
	const text = fit(parts, on === 'cli' ? CLI_MAX_BYTES : HOOK_MAX_BYTES);
	return { ok: errors.length === 0, text, bytes: Buffer.byteLength(text), lane: resolved, surface: on, errors };
}
