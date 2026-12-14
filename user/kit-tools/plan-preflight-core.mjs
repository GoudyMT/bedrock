// The preflight grammar of a batch plan, read in one place: the "## Contracts" section, the "## Prior Rollover
// Accounting" table, the P0 receipt that lets a plan pass the unit cap, and a line of kit-release-checks.jsonl.
// Every export is a pure function of its arguments and nothing here reads the time, so two runs on one plan agree.
// plan-check.mjs --preflight turns the faults into refusals.

export const UNIT_CAP = 15;
export const DISPOSITIONS = Object.freeze(['carried', 'deferred-horizon', 'closed-invalid']);
const CONTRACT_KEYS = ['CI 6.1a', 'CI 6.1b', 'Budgets', 'Pre-build Micro-PR', 'mustCoverIds'];
const CHECK_E_FIELDS = ['schema', 'producer', 'consumer', 'producer_fields', 'consumer_reads'];
const ROW_MAX = 512;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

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
