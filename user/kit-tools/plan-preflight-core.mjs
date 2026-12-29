// The preflight grammar of a batch plan, read in one place: the "## Contracts" section, the "## Prior Rollover
// Accounting" table, the P0 receipt that lets a plan pass the unit cap, and a line of kit-release-checks.jsonl.
// Every export is a pure function of its arguments and nothing here reads the time, so two runs on one plan agree.
// plan-check.mjs --preflight turns the faults into refusals.

import path from 'node:path';
import { scrubText } from './safe-read.mjs';

export const UNIT_CAP = 15;
export const DISPOSITIONS = Object.freeze(['carried', 'deferred-horizon', 'closed-invalid']);
const CONTRACT_KEYS = ['CI 6.1a', 'CI 6.1b', 'Budgets', 'Pre-build Micro-PR', 'mustCoverIds'];
const CHECK_E_FIELDS = ['schema', 'producer', 'consumer', 'producer_fields', 'consumer_reads'];
const ROW_MAX = 512;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SEMVER_PARTS = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
export const LIVE_BASE_MIN_VERSION = '2.5.1';
export const RECALL_FLOOR_MIN = 14;

// The lines under a level-2 heading, up to the next heading of level 1 or 2; null when the plan has no such heading.
function sectionLines(text, heading) {
	const lines = String(text).split(/\r?\n/);
	const at = lines.findIndex((l) => heading.test(l));
	if (at < 0) return null;
	const out = [];
	for (const l of lines.slice(at + 1)) {
		if (/^#{1,2} /.test(l)) break;
		out.push(l);
	}
	return out;
}

const contractsOf = (text) => sectionLines(text, /^## Contracts\s*$/);
// A line with its list mark and its bold or code marks taken out, so "- **Budgets:** x" reads as "Budgets: x".
const bare = (line) => line.replace(/^\s*(?:[-*+]\s+)?/, '').replace(/[*`]/g, '').trim();
const valueOf = (lines, key) => {
	const line = lines.map(bare).find((l) => l.startsWith(`${key}:`));
	return line === undefined ? null : line.slice(key.length + 1).trim();
};
const listOf = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);

function checkELines(lines) {
	return lines.map(bare).filter((l) => l.startsWith('Check-E:')).map((l) => {
		const pairs = new Map(l.slice('Check-E:'.length).split('|').map((p) => {
			const eq = p.indexOf('=');
			return eq < 0 ? [p.trim(), ''] : [p.slice(0, eq).trim(), p.slice(eq + 1).trim()];
		}));
		return {
			schema: pairs.get('schema') || '',
			producer: pairs.get('producer') || '',
			consumer: pairs.get('consumer') || '',
			producer_fields: listOf(pairs.get('producer_fields')),
			consumer_reads: listOf(pairs.get('consumer_reads')),
		};
	});
}

/**
 * The "## Contracts" section of a plan.
 *
 * Args:
 *     text: the plan text
 *
 * Returns:
 *     { microPr, mustCoverIds, checkE }; empty values when the plan has no section
 */
export function parseContracts(text) {
	const lines = contractsOf(text) || [];
	return { microPr: valueOf(lines, 'Pre-build Micro-PR') || '', mustCoverIds: listOf(valueOf(lines, 'mustCoverIds')), checkE: checkELines(lines) };
}

/**
 * The faults of a plan's "## Contracts" section: a line it owes, or a consumer that reads what its producer does not write.
 *
 * Args:
 *     text: the plan text
 *
 * Returns:
 *     plain fault lines; none for a plan with no section
 */
export function contractFaults(text) {
	const lines = contractsOf(text);
	if (lines === null) return [];
	const faults = CONTRACT_KEYS.filter((key) => !valueOf(lines, key)).map((key) => `## Contracts has no "${key}:" line with a value`);
	for (const e of checkELines(lines)) {
		const empty = CHECK_E_FIELDS.filter((f) => !e[f].length);
		if (empty.length) {
			faults.push(`## Contracts Check-E line (schema=${e.schema || '?'}) has no ${empty.join(', ')}`);
			continue;
		}
		const unwritten = e.consumer_reads.filter((f) => !e.producer_fields.includes(f));
		if (unwritten.length) faults.push(`## Contracts Check-E schema=${e.schema}: ${e.consumer} reads ${unwritten.join(', ')}, which ${e.producer} does not write`);
	}
	return faults;
}

/**
 * Whether every deferred row of the last release is decided in "## Prior Rollover Accounting". Row n of the deferred list
 * is "D<n>" in the table's Ref column.
 *
 * Args:
 *     text: the plan text
 *     deferred: the last build record's sweep.deferred list
 *
 * Returns:
 *     { total, accounted, faults }
 */
export function rolloverAccounting(text, deferred) {
	const total = Array.isArray(deferred) ? deferred.length : 0;
	const rows = (sectionLines(text, /^## Prior Rollover Accounting\s*$/) || [])
		.filter((l) => /^\s*\|/.test(l))
		.map((l) => l.trim().split(/(?<!\\)\|/).slice(1, -1).map((c) => c.replace(/[*_`]/g, '').trim()));
	const faults = [];
	let accounted = 0;
	for (let n = 1; n <= total; n++) {
		const ref = `D${n}`;
		const mine = rows.filter((r) => (r[0] || '').toUpperCase() === ref);
		const wrong = mine.find((r) => !DISPOSITIONS.includes((r[1] || '').toLowerCase()));
		if (!mine.length) faults.push(`deferred row ${ref} has no line in "## Prior Rollover Accounting"`);
		else if (wrong) faults.push(`deferred row ${ref} has the disposition "${wrong[1] || ''}", which is not ${DISPOSITIONS.join(', ')}`);
		else accounted++;
	}
	return { total, accounted, faults };
}

// Why a P0 receipt does not cover the units past the cap, or null when it does.
function receiptFault(receipt, ids) {
	if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) return 'it is not an object';
	for (const key of ['id', 'reason', 'approvedBy']) if (typeof receipt[key] !== 'string' || !receipt[key].trim()) return `${key} is empty`;
	if (receipt.severity !== 'P0') return 'severity is not P0';
	const added = receipt.addedUnitIds;
	if (!Array.isArray(added) || !added.length) return 'addedUnitIds is empty';
	const known = new Set(ids.map((i) => String(i).toUpperCase()));
	const named = new Set(added.map((i) => String(i).toUpperCase()));
	const unknown = [...named].filter((i) => !known.has(i));
	if (unknown.length) return `addedUnitIds names ${unknown.join(', ')}, which the plan has no unit for`;
	if (ids.length - named.size > UNIT_CAP) return `it covers ${named.size} of the ${ids.length - UNIT_CAP} units past the cap`;
	return null;
}

/**
 * The K198 pass floor for a set of size n (mirror of scripts/recall.mjs floorOf): half-point rounding of 95%,
 * never under min. 29 -> 28, 17 -> 16.
 *
 * Args:
 *     n: whole set size
 *     min: minimum floor (default 14)
 *
 * Returns:
 *     integer floor, or null when n or min is not a whole number or n < min
 */
export function floorOf(n, min = RECALL_FLOOR_MIN) {
	if (!Number.isInteger(n) || !Number.isInteger(min) || n < min) return null;
	return Math.max(min, Math.ceil(n * 0.95 - 0.5));
}

/**
 * Parses a strict SemVer 2.0.0 string (no leading "v", no trailing junk).
 *
 * Args:
 *     text: version string
 *
 * Returns:
 *     { major, minor, patch, prerelease, build } or null
 */
export function parseSemver(text) {
	if (typeof text !== 'string') return null;
	const trimmed = text.trim();
	const m = SEMVER_PARTS.exec(trimmed);
	if (!m) return null;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		prerelease: m[4] || '',
		build: m[5] || '',
	};
}

/**
 * Compares two SemVer strings or parsed objects per SemVer 2.0.0 precedence.
 *
 * Returns:
 *     -1, 0, 1, or null when either side is invalid
 */
export function compareSemver(a, b) {
	const pa = typeof a === 'object' && a !== null ? a : parseSemver(a);
	const pb = typeof b === 'object' && b !== null ? b : parseSemver(b);
	if (!pa || !pb) return null;
	for (const k of ['major', 'minor', 'patch']) {
		if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
	}
	if (pa.prerelease === pb.prerelease) return 0;
	if (!pa.prerelease) return 1;
	if (!pb.prerelease) return -1;
	const la = pa.prerelease.split('.');
	const lb = pb.prerelease.split('.');
	for (let i = 0; i < Math.max(la.length, lb.length); i++) {
		if (i >= la.length) return -1;
		if (i >= lb.length) return 1;
		const na = /^\d+$/.test(la[i]);
		const nb = /^\d+$/.test(lb[i]);
		if (na && nb) {
			const diff = Number(la[i]) - Number(lb[i]);
			if (diff !== 0) return diff < 0 ? -1 : 1;
		} else if (na !== nb) {
			return na ? -1 : 1;
		} else if (la[i] !== lb[i]) {
			return la[i] < lb[i] ? -1 : 1;
		}
	}
	return 0;
}

/**
 * Returns true iff versionText is valid strict SemVer and >= minVersion.
 */
export function isVersionAtLeast(versionText, minVersion = LIVE_BASE_MIN_VERSION) {
	const cmp = compareSemver(versionText, minVersion);
	return cmp !== null && cmp >= 0;
}

// Strips fenced code blocks and HTML comments so examples never act as declared metadata.
function stripCommentsAndFences(text) {
	const kept = [];
	let fence = null;
	for (const line of String(text || '').replace(/\\/g, '/').split(/\r?\n/)) {
		const m = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fence === null) {
			if (m) fence = m[1];
			else kept.push(line);
		} else if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
			fence = null;
		}
	}
	let out = kept.join('\n');
	let prev;
	do {
		prev = out;
		out = out.replace(/<!--[\s\S]*?-->/g, '');
	} while (out !== prev);
	return out;
}

/**
 * Extracts a declared liveBaseVersion (or "Live Base:") value from plan/brief prose, normalizing slashes and
 * ignoring HTML comments and fenced code blocks. Enforces token boundaries.
 *
 * Args:
 *     text: plan or brief markdown text
 *
 * Returns:
 *     normalized version string (leading "v" stripped), or null when absent
 */
export function extractLiveBaseVersion(text) {
	const clean = stripCommentsAndFences(text);
	const patterns = [
		/\bliveBaseVersion\s*:\s*v?([^\s,;)\]]+)/,
		/\bLive Base\s*:\s*v?([^\s,;)\]]+)/,
	];
	for (const line of clean.split(/\n/)) {
		const stripped = line.replace(/[*`]/g, '');
		for (const re of patterns) {
			const m = re.exec(stripped);
			if (m) return m[1].replace(/[.)]+$/, '');
		}
	}
	return null;
}

/**
 * Adopter-safe gate for the #190 S2 live-base check. Never gates default --preflight on an adopter's VERSION.
 * Enforces ONLY when explicitFlag is true OR inside Bedrock (scripts/kit.mjs + docs/evals/gate-anchors.json
 * AND VERSION >= 2.5.1, or corrupt/unreadable VERSION inside Bedrock so tampering fails closed).
 *
 * Args:
 *     opts: { explicitFlag, hasKitMjs, hasGateAnchors, versionText }
 *
 * Returns:
 *     boolean
 */
export function shouldCheckLiveBase({ explicitFlag = false, hasKitMjs = false, hasGateAnchors = false, versionText = '' } = {}) {
	if (explicitFlag === true) return true;
	if (hasKitMjs !== true) return false;
	const trimmed = String(versionText ?? '').trim();
	if (!parseSemver(trimmed)) return true;
	return isVersionAtLeast(trimmed, LIVE_BASE_MIN_VERSION);
}

/**
 * The unit cap: more than UNIT_CAP units needs a whole P0 receipt that names the ones past it.
 *
 * Args:
 *     unitIds: the plan's unit ids
 *     receipt: the parsed --p0-receipt file, if any
 *
 * Returns:
 *     { faults, overrides }
 */
export function p0Faults({ unitIds, receipt }) {
	if (unitIds.length <= UNIT_CAP) return { faults: [], overrides: [] };
	const head = `the plan has ${unitIds.length} units, over the cap of ${UNIT_CAP}`;
	if (receipt === undefined || receipt === null) return { faults: [`${head}: cut it, or pass --p0-receipt with a P0 receipt`], overrides: [] };
	const why = receiptFault(receipt, unitIds);
	if (why !== null) return { faults: [`${head}, and the P0 receipt does not cover it: ${why}`], overrides: [] };
	const { id, severity, reason, approvedBy, addedUnitIds } = receipt;
	return { faults: [], overrides: [{ id, severity, reason, approvedBy, addedUnitIds: [...addedUnitIds] }] };
}

/**
 * The line of kit-release-checks.jsonl that says a version's release check is complete.
 *
 * Args:
 *     jsonlText: the file's text
 *     version: the version asked for, as x.y.z
 *
 * Returns:
 *     the first row of at most 512 ASCII bytes with at, tag "v<version>" and that version (a partial check, full false,
 *     does not count), or null
 */
export function releaseRow(jsonlText, version) {
	if (typeof version !== 'string' || !SEMVER.test(version)) return null;
	for (const line of String(jsonlText).split(/\r?\n/)) {
		if (!line || line.length > ROW_MAX || !/^[\x20-\x7e\t]+$/.test(line)) continue;
		let row;
		try { row = JSON.parse(line); } catch { continue; }
		if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
		if (typeof row.at !== 'string' || !row.at || row.full === false) continue;
		if (row.version === version && row.tag === `v${version}`) return row;
	}
	return null;
}

// Files whose change in a kit tree makes the installed (older) verify.mjs judge the branch by old rules: the installed
// quick verify runs its own coherence-audit and behaviour grader on the branch's copy of these.
export const SELF_HOST_COUPLED_FILES = Object.freeze([
	'scripts/verify.mjs',
	'scripts/coherence-audit.mjs',
	'scripts/recall-behave.mjs',
	'docs/evals/behaviour-scenarios.json',
	'user/kit-tools/model-table.mjs',
]);

/**
 * The self-host coupled files among a list of paths.
 *
 * Args:
 *     files: repo-relative paths (any slash style, optional leading ./)
 *
 * Returns:
 *     the coupled paths named, each once, in SELF_HOST_COUPLED_FILES order
 */
export function selfHostSkewFiles(files) {
	const seen = new Set((Array.isArray(files) ? files : []).map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '')));
	return SELF_HOST_COUPLED_FILES.filter((f) => seen.has(f));
}

const UNTRUSTED_VERIFY_PREFIX = '[untrusted verify output]: ';
const UNTRUSTED_VERIFY_MAX = 200;

/**
 * One diagnostic line from an installed verify.mjs run, safe to show: first /^FAIL\b/ line across stdout then stderr, else
 * the first non-empty line, stripped to printable ASCII, at most 200 bytes with the untrusted-output prefix.
 *
 * Args:
 *     stdout: the script's stdout
 *     stderr: the script's stderr
 *
 * Returns:
 *     the line, or '' when the output holds none
 */
export function formatUntrustedVerifyDetail(stdout, stderr) {
	const lines = `${stdout || ''}\n${stderr || ''}`
		.split(/\r?\n/)
		.map((l) => l.replace(/[^\x20-\x7e]+/g, ' ').trim())
		.filter(Boolean);
	const picked = lines.find((l) => /^FAIL\b/.test(l)) || lines[0] || '';
	if (!picked) return '';
	const clean = scrubText(picked);
	return `${UNTRUSTED_VERIFY_PREFIX}${clean.slice(0, UNTRUSTED_VERIFY_MAX - UNTRUSTED_VERIFY_PREFIX.length)}`;
}

// Track D (#231-D): planned GATE_FILE detection at plan & preflight time (mirrors ci-digest.mjs:398 GATE_FILE).
export const PLAN_GATE_FILE_RE = /^(\.github\/workflows\/[^/]+\.yml|tests\/harness\.mjs|scripts\/test-run\.mjs|scripts\/test-check\.mjs|\.claude\/bounds\.json|(?:.*\/)?model-floors\.json)$/;
const GATE_APPROVALS_LINE_RE = /^\s*(?:[-*+]\s+)?Gate approvals\s*:\s*(.*)$/i;

export function canonicalPlannedGatePath(rawFile) {
	if (typeof rawFile !== 'string') return '';
	const trimmed = rawFile.trim();
	if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return '';
	const slashed = trimmed.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
	const norm = path.posix.normalize(slashed).replace(/^(?:\.\/)+/, '');
	if (!norm || norm === '.' || /(?:^|\/)\.\.(?:\/|$)/.test(norm)) return '';
	if (PLAN_GATE_FILE_RE.test(norm)) return norm;
	const lc = norm.toLowerCase();
	if (PLAN_GATE_FILE_RE.test(lc)) return lc;
	if (/^(?:[A-Za-z]:)?\//.test(norm)) {
		const parts = norm.split('/').filter(Boolean);
		for (let i = 1; i < parts.length; i++) {
			const tail = parts.slice(i).join('/');
			if (PLAN_GATE_FILE_RE.test(tail)) return tail;
			const tailLc = tail.toLowerCase();
			if (PLAN_GATE_FILE_RE.test(tailLc)) return tailLc;
		}
	}
	return '';
}

export function isPlannedGateFile(rawFile) {
	return canonicalPlannedGatePath(rawFile) !== '';
}

export function plannedGateFileUnits(unitRows) {
	if (!Array.isArray(unitRows)) return [];
	const byId = new Map();
	const order = [];
	for (const row of unitRows) {
		if (!row || typeof row !== 'object') continue;
		const id = String(row.id || '').replace(/[*_`]/g, '').trim();
		if (!id) continue;
		const files = Array.isArray(row.files) ? row.files : [];
		for (const f of files) {
			const hit = canonicalPlannedGatePath(f);
			if (!hit) continue;
			if (!byId.has(id)) {
				byId.set(id, new Set());
				order.push(id);
			}
			byId.get(id).add(hit);
		}
	}
	return order.map((id) => ({ id, files: [...byId.get(id)] }));
}

export function gateApprovalPlanFaults(text, unitRows) {
	const hits = plannedGateFileUnits(unitRows);
	const clean = stripCommentsAndFences(text);
	const declared = [];
	for (const rawLine of clean.split('\n')) {
		const stripped = rawLine.replace(/[*_`]/g, '').trim();
		const m = GATE_APPROVALS_LINE_RE.exec(stripped);
		if (m) declared.push(m[1].trim());
	}
	if (hits.length === 0) {
		const nonNone = declared.filter((d) => d !== '' && !/^(?:none|no|n\/a)\b/i.test(d));
		if (nonNone.length > 0) {
			return {
				hits: [],
				faults: ['the plan declares Gate approvals for units, but no unit touches a GATE_FILE: set "Gate approvals: none" or remove the line'],
				notes: [],
			};
		}
		return { hits: [], faults: [], notes: [] };
	}
	const summary = hits.map((h) => `${h.id} (${h.files.join(', ')})`).join(', ');
	const faults = [];
	if (declared.length === 0) {
		faults.push(`planned GATE_FILE edit in ${summary} has no "Gate approvals:" line: add "Gate approvals: required for ${summary} via ci-fix gate-yes" to surface gate-yes approvals before build/push`);
	} else if (declared.some((d) => /^(?:none|no|n\/a)\b/i.test(d))) {
		faults.push(`"Gate approvals: none" disagrees with the units: ${summary} touches a GATE_FILE and requires ci-fix gate-yes`);
	} else {
		const joined = declared.join(' ');
		if (!/\bgate-yes\b/i.test(joined)) {
			faults.push(`"Gate approvals:" must name "ci-fix gate-yes" for ${summary}`);
		}
		const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		for (const h of hits) {
			const idRe = new RegExp(`(?:^|[^A-Za-z0-9_.-])${esc(h.id)}(?:$|[^A-Za-z0-9_.-])`, 'i');
			if (!idRe.test(joined)) faults.push(`"Gate approvals:" omits unit ${h.id} (${h.files.join(', ')})`);
			for (const gf of h.files) {
				const gfRe = new RegExp(`(?:^|[^A-Za-z0-9_./-])${esc(gf)}(?:$|[^A-Za-z0-9_./-])`, 'i');
				if (!gfRe.test(joined)) faults.push(`"Gate approvals:" omits GATE_FILE ${gf} (unit ${h.id})`);
			}
		}
	}
	const notes = hits.map((h) => `gate-yes preflight: unit ${h.id} touches GATE_FILE ${h.files.join(', ')}; any added, removed or loosened cap/floor line requires Owner ci-fix gate-yes (kit-grant/3 or ES256 owner-act) before closeout/push`);
	return { hits, faults, notes };
}
