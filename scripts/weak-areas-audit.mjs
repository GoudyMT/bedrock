#!/usr/bin/env node
// scripts/weak-areas-audit.mjs (#221-P11, v2.6.6 U3): read-only Pure-Node $0
// weak-areas aggregator and <=480B ASCII prompt-brief emitter for working-methodology.
// Unifies slop-audit, coherence-audit (exit-1 JSON), tool-latency-audit,
// optional fleet-incidents.jsonl, and optional --ci-audit; filters exact id/ref/slug
// matches against rejected-ideas.jsonl; fails closed on missing/crashing auditors,
// missing/malformed rejected-ideas.jsonl, or symlink/junction paths; refuses all
// mutation flags with exit 2; scrubs --cid, briefs, and sourceFaults via scrubText.
// NG #503..#506: 0 LLM/network calls, 0 mutating flags, rollbackLatchPath: null,
// 0 env bypasses. Pure ASCII, Node built-ins + safe-read.mjs only.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasSymlinkAncestor, readBoundedText, scrubText } from '../user/kit-tools/safe-read.mjs';

export const MAX_BRIEF_BYTES = 480;
export const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 50;
const SUB_TIMEOUT_MS = 60_000;
const SUB_MAX_BUFFER = 16 * 1024 * 1024;
const SAFE_CWD = path.dirname(process.execPath);
const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOT_A_LINK_CODES = new Set(['EINVAL', 'ENOENT', 'ENOTDIR', 'EISDIR', 'UNKNOWN']);

export const BANNED_MUTATION_FLAGS = Object.freeze(new Set([
	'--fix',
	'--write',
	'--apply',
	'--autofix',
	'--edit',
	'--delete',
	'--purge',
	'--auto-pr',
	'--auto-merge',
	'--mutate',
	'--modify',
	'--rotate',
	'--truncate',
	'--in-place',
]));

const USAGE =
	'usage: node scripts/weak-areas-audit.mjs [--root <dir>] [--json] [--limit <n>] ' +
	'[--cid <id>] [--rejected <file>] [--fleet <file>] [--guard-log <file>] ' +
	'[--transcript <file|dir>]... [--ci-audit <file>]\n';

function toAscii(text) {
	return String(text ?? '')
		.replace(/[\r\n\t]+/g, ' ')
		.replace(/[^\x20-\x7e]/g, '')
		.replace(/ {2,}/g, ' ')
		.trim();
}

function cleanText(text, maxLen = null) {
	const scrubbed = scrubText(String(text ?? ''));
	const ascii = toAscii(scrubbed);
	if (maxLen !== null && ascii.length > maxLen) {
		return ascii.slice(0, Math.max(0, maxLen)).trimEnd();
	}
	return ascii;
}

function foldCase(p) {
	return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
}

function isLinkOrJunction(targetPath) {
	let st;
	try {
		st = fs.lstatSync(targetPath);
	} catch (err) {
		if (err && err.code === 'ENOENT') return false;
		return true;
	}
	if (st.isSymbolicLink()) return true;
	if (process.platform === 'win32') {
		try {
			fs.readlinkSync(targetPath);
			return true;
		} catch (err) {
			if (!err || !NOT_A_LINK_CODES.has(err.code)) return true;
		}
	}
	return false;
}

function assertPlainPath(targetPath, { expectDir = false, stopAt = null, label = 'path' } = {}) {
	const abs = path.resolve(targetPath);
	if (hasSymlinkAncestor(abs, stopAt)) {
		throw new Error(`${label} rejected: symlink or junction ancestor`);
	}
	if (isLinkOrJunction(abs)) {
		throw new Error(`${label} rejected: symlink or junction`);
	}
	let st;
	try {
		st = fs.lstatSync(abs);
	} catch (err) {
		throw new Error(`${label} missing or unreadable: ${err && err.code ? err.code : 'ERR'}`);
	}
	if (st.isSymbolicLink()) {
		throw new Error(`${label} rejected: symlink`);
	}
	if (expectDir ? !st.isDirectory() : !st.isFile()) {
		throw new Error(`${label} is not a regular ${expectDir ? 'directory' : 'file'}`);
	}
	let realSelf;
	let realParent;
	try {
		realSelf = fs.realpathSync(abs);
		realParent = fs.realpathSync(path.dirname(abs));
	} catch (err) {
		throw new Error(`${label} realpath check failed: ${err && err.code ? err.code : 'ERR'}`);
	}
	const expectedReal = path.join(realParent, path.basename(abs));
	if (foldCase(realSelf) !== foldCase(expectedReal)) {
		throw new Error(`${label} rejected: realpath mismatch`);
	}
	if (stopAt) {
		let realStop;
		try {
			realStop = fs.realpathSync(path.resolve(stopAt));
		} catch {
			throw new Error(`${label} rejected: stopAt realpath failed`);
		}
		const rel = path.relative(foldCase(realStop), foldCase(realSelf));
		if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
			throw new Error(`${label} rejected: escapes root`);
		}
	}
	return realSelf;
}

function stopAtFor(filePath, root) {
	const absFile = path.resolve(filePath);
	const absRoot = path.resolve(root);
	const rel = path.relative(foldCase(absRoot), foldCase(absFile));
	if (rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
		return absRoot;
	}
	return path.dirname(absFile);
}

function readSafeFile(filePath, root, label) {
	const stopAt = stopAtFor(filePath, root);
	assertPlainPath(filePath, { expectDir: false, stopAt, label });
	return readBoundedText(filePath, { stopAt });
}

function loadRejectedIdeas(filePath, root) {
	const raw = readSafeFile(filePath, root, 'rejected-ideas');
	const ids = new Set();
	const lines = raw.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = lines[i].trim();
		if (!trimmed) continue;
		let row;
		try {
			row = JSON.parse(trimmed);
		} catch {
			throw new Error(`rejected-ideas line ${i + 1} is malformed JSON`);
		}
		if (!row || typeof row !== 'object' || Array.isArray(row)) {
			throw new Error(`rejected-ideas line ${i + 1} is not an object`);
		}
		if (typeof row.id !== 'string' || !row.id.trim()) {
			throw new Error(`rejected-ideas line ${i + 1} has no valid id`);
		}
		ids.add(row.id.trim().toLowerCase());
		if (typeof row.ref === 'string' && row.ref.trim()) ids.add(row.ref.trim().toLowerCase());
		if (typeof row.slug === 'string' && row.slug.trim()) ids.add(row.slug.trim().toLowerCase());
	}
	if (ids.size === 0) {
		throw new Error('rejected-ideas holds zero entries');
	}
	return ids;
}

function loadTwinGroups(root) {
	const twinsPath = path.join(root, 'docs', 'rule-enforcers.json');
	let exists = true;
	try {
		fs.lstatSync(twinsPath);
	} catch (err) {
		if (err && err.code === 'ENOENT') exists = false;
		else throw new Error(`rule-enforcers stat failed: ${err && err.code ? err.code : 'ERR'}`);
	}
	if (!exists) return [];
	const raw = readSafeFile(twinsPath, root, 'rule-enforcers');
	let doc;
	try {
		doc = JSON.parse(raw);
	} catch {
		throw new Error('rule-enforcers is malformed JSON');
	}
	const parent = new Map();
	const find = (x) => {
		let cur = x;
		while (parent.get(cur) !== cur) cur = parent.get(cur);
		return cur;
	};
	for (const pair of Array.isArray(doc?.twins) ? doc.twins : []) {
		if (!Array.isArray(pair) || !pair.every((f) => typeof f === 'string')) continue;
		const normPair = pair.map((f) => f.replace(/\\/g, '/'));
		for (const f of normPair) {
			if (!parent.has(f)) parent.set(f, f);
		}
		for (const f of normPair.slice(1)) {
			parent.set(find(f), find(normPair[0]));
		}
	}
	const groups = new Map();
	for (const f of parent.keys()) {
		const r = find(f);
		if (!groups.has(r)) groups.set(r, new Set());
		groups.get(r).add(f);
	}
	return [...groups.values()];
}

function loadFleetIncidents(filePath, root) {
	let exists = true;
	try {
		fs.lstatSync(filePath);
	} catch (err) {
		if (err && err.code === 'ENOENT') exists = false;
		else throw new Error(`fleet-incidents stat failed: ${err && err.code ? err.code : 'ERR'}`);
	}
	if (!exists) {
		return { present: false, rows: [], skippedLines: 0 };
	}
	const raw = readSafeFile(filePath, root, 'fleet-incidents');
	const rows = [];
	let skippedLines = 0;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let row;
		try {
			row = JSON.parse(trimmed);
		} catch {
			skippedLines += 1;
			continue;
		}
		if (!row || typeof row !== 'object' || Array.isArray(row)) {
			skippedLines += 1;
			continue;
		}
		if (row.control === true) continue;
		if (
			typeof row.id !== 'string' ||
			!row.id.trim() ||
			typeof row.occurrences !== 'number' ||
			!Number.isFinite(row.occurrences) ||
			row.occurrences < 1
		) {
			skippedLines += 1;
			continue;
		}
		rows.push({
			id: row.id.trim(),
			stage: typeof row.stage === 'string' && row.stage.trim() ? row.stage.trim() : 'unknown',
			occurrences: Math.floor(row.occurrences),
		});
	}
	return { present: true, rows, skippedLines };
}

function loadCiAudit(filePath, root) {
	const raw = readSafeFile(filePath, root, 'ci-audit');
	let jsonText = raw.trim();
	const marker = 'ci-audit-json:';
	const idx = raw.lastIndexOf(marker);
	if (idx >= 0) {
		jsonText = raw.slice(idx + marker.length).trim().split(/\r?\n/, 1)[0].trim();
	}
	let doc;
	try {
		doc = JSON.parse(jsonText);
	} catch {
		throw new Error('ci-audit file is malformed JSON');
	}
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
		throw new Error('ci-audit JSON must be an object');
	}
	return doc;
}

function runSubAuditor(name, scriptPath, args, root, allowedExits = [0]) {
	const stopAt = stopAtFor(scriptPath, root);
	assertPlainPath(scriptPath, { expectDir: false, stopAt, label: `${name} script` });
	const res = spawnSync(process.execPath, [scriptPath, ...args], {
		cwd: SAFE_CWD,
		shell: false,
		windowsHide: true,
		encoding: 'utf8',
		timeout: SUB_TIMEOUT_MS,
		maxBuffer: SUB_MAX_BUFFER,
	});
	if (res.error) {
		throw new Error(`${name} spawn failed: ${res.error.code || res.error.message}`);
	}
	if (res.signal) {
		throw new Error(`${name} terminated by signal ${res.signal}`);
	}
	if (!allowedExits.includes(res.status)) {
		const errDetail = cleanText(res.stderr || res.stdout || '', 160);
		throw new Error(`${name} exited ${res.status}${errDetail ? `: ${errDetail}` : ''}`);
	}
	const stdout = String(res.stdout || '').trim();
	if (!stdout) {
		throw new Error(`${name} produced empty stdout`);
	}
	let data;
	try {
		data = JSON.parse(stdout);
	} catch {
		throw new Error(`${name} produced invalid JSON`);
	}
	if (!data || typeof data !== 'object' || Array.isArray(data)) {
		throw new Error(`${name} JSON root is not an object`);
	}
	return { data, exitCode: res.status };
}

/**
 * Exact case-insensitive match against rejected-ideas id/ref/slug tokens.
 * Never performs substring matching (e.g. S1 does not filter s1_regression_flake).
 */
export function isExactRejectedMatch(item, rejectedIds) {
	if (!item || !rejectedIds || rejectedIds.size === 0) return false;
	const candidates = [item.id, item.rawId, item.ref, item.slug];
	for (const c of candidates) {
		if (typeof c === 'string') {
			const norm = c.trim().toLowerCase();
			if (norm && rejectedIds.has(norm)) return true;
		}
	}
	return false;
}

function dedupSlopGroupSites(sites, twinGroups) {
	if (!Array.isArray(sites) || sites.length === 0) return [];
	const fileToTwinIdx = new Map();
	const twinBasenames = new Map();
	for (let i = 0; i < twinGroups.length; i += 1) {
		for (const f of twinGroups[i]) {
			fileToTwinIdx.set(f, i);
			const base = path.posix.basename(f);
			if (!twinBasenames.has(base)) twinBasenames.set(base, new Set());
			twinBasenames.get(base).add(i);
		}
	}
	const kept = [];
	const seenCanonical = new Set();
	for (const site of sites) {
		const normFile = String(site?.file || '').replace(/\\/g, '/');
		if (!normFile) continue;
		const twinIdx = fileToTwinIdx.get(normFile);
		const key = twinIdx !== undefined ? `twin:${twinIdx}` : `file:${normFile}`;
		if (seenCanonical.has(key)) continue;
		seenCanonical.add(key);
		kept.push({ file: normFile, line: Number(site?.line) || 0 });
	}
	return kept;
}

export function formatBrief(item) {
	const id = cleanText(item.id, 64);
	const source = cleanText(item.source, 24);
	const detail = cleanText(item.detail, 260);
	const action = cleanText(item.action, 140);
	let brief = `[${id}] (${source}, score=${item.score}) ${detail}. Next: ${action}`;
	brief = cleanText(brief);
	if (Buffer.byteLength(brief, 'utf8') > MAX_BRIEF_BYTES) {
		brief = `${brief.slice(0, MAX_BRIEF_BYTES - 3).trimEnd()}...`;
	}
	return brief;
}

export function buildWeakAreasReport({
	slop = null,
	coherence = null,
	latency = null,
	fleet = null,
	ciAudit = null,
	twinGroups = [],
	rejectedIds = new Set(),
	limit = DEFAULT_LIMIT,
	cid = null,
} = {}) {
	const rawItems = [];
	let mirrorsDeduped = 0;

	const slopGroups = Array.isArray(slop?.groups) ? slop.groups : [];
	const seenSlopMirrorKey = new Set();
	for (const g of slopGroups) {
		if (!g || typeof g !== 'object' || typeof g.name !== 'string') continue;
		const dedupedSites = dedupSlopGroupSites(g.sites, twinGroups);
		if (dedupedSites.length < 2) {
			mirrorsDeduped += 1;
			continue;
		}
		const baseSig = `${g.name}|${dedupedSites.map((s) => path.posix.basename(s.file)).sort().join(',')}`;
		if (seenSlopMirrorKey.has(baseSig)) {
			mirrorsDeduped += 1;
			continue;
		}
		seenSlopMirrorKey.add(baseSig);
		const lines = Math.max(1, Number(g.lines) || 1);
		const callers = Math.max(0, Number(g.callers) || 0);
		const redundantLines = lines * (dedupedSites.length - 1);
		const score = Math.min(95, 55 + Math.min(25, Math.round(redundantLines / 4)) + Math.min(15, callers * 2));
		const name = cleanText(g.name, 64);
		const where = dedupedSites.slice(0, 2).map((s) => `${cleanText(s.file, 64)}:${s.line}`).join(', ');
		rawItems.push({
			id: `SLOP-${name}`,
			rawId: name,
			ref: cleanText(dedupedSites[0].file, 96),
			slug: name.toLowerCase(),
			source: 'slop',
			score,
			detail: `Duplicate helper ${name} in ${cleanText(g.layer, 32)} (${dedupedSites.length} files, ${redundantLines} redundant lines, ${callers} callers: ${where})`,
			action: `Consolidate ${name} into one shared helper in ${cleanText(g.layer, 32)} with parity tests`,
		});
	}

	const cohFaults = Array.isArray(coherence?.faults) ? coherence.faults : [];
	const faultsByCheck = new Map();
	for (const f of cohFaults) {
		const check = cleanText(f?.check || 'unknown', 48) || 'unknown';
		if (!faultsByCheck.has(check)) faultsByCheck.set(check, []);
		faultsByCheck.get(check).push(f);
	}
	for (const [check, list] of faultsByCheck) {
		const first = list[0] || {};
		const score = Math.min(98, 82 + Math.min(16, list.length * 3));
		rawItems.push({
			id: `COH-FAULT-${check}`,
			rawId: check,
			ref: cleanText(first.file || check, 96),
			slug: check.toLowerCase(),
			source: 'coherence',
			score,
			detail: `Coherence fault in ${check} (${list.length} finding(s), e.g. ${cleanText(first.file, 48)}: ${cleanText(first.detail, 120)})`,
			action: `Fix ${check} coherence findings and re-run coherence-audit --json`,
		});
	}

	const cohWarnings = Array.isArray(coherence?.warnings) ? coherence.warnings : [];
	const warnsByCheck = new Map();
	for (const w of cohWarnings) {
		const check = cleanText(w?.check || 'unknown', 48) || 'unknown';
		if (!warnsByCheck.has(check)) warnsByCheck.set(check, []);
		warnsByCheck.get(check).push(w);
	}
	for (const [check, list] of warnsByCheck) {
		const first = list[0] || {};
		const score = Math.min(85, 72 + Math.min(13, list.length));
		rawItems.push({
			id: `COH-WARN-${check}`,
			rawId: check,
			ref: cleanText(first.file || check, 96),
			slug: check.toLowerCase(),
			source: 'coherence',
			score,
			detail: `Coherence warning in ${check} (${list.length} warning(s), e.g. ${cleanText(first.detail, 120)})`,
			action: `Review ${check} warnings and align PR vs main parity`,
		});
	}

	const latFindings = Array.isArray(latency?.findings) ? latency.findings : [];
	for (const f of latFindings) {
		if (!f || typeof f !== 'object' || typeof f.name !== 'string') continue;
		const name = cleanText(f.name, 64);
		const p95 = Number(f.p95Ms) || 0;
		const maxMs = Number(f.maxMs) || 0;
		const score = Math.min(96, 80 + Math.min(10, Math.round(p95 / 25)) + Math.min(6, Math.round(maxMs / 1000)));
		const reasons = Array.isArray(f.reasons) ? f.reasons.map((r) => cleanText(r, 32)).join(', ') : '';
		rawItems.push({
			id: `LAT-${name}`,
			rawId: name,
			ref: name,
			slug: name.toLowerCase(),
			source: 'latency',
			score,
			detail: `Slow ${cleanText(f.kind || 'tool', 24)} ${name} (p95=${p95}ms, max=${maxMs}ms${reasons ? `, ${reasons}` : ''})`,
			action: `Profile and cut tail latency in ${name} while keeping read-only guards intact`,
		});
	}

	const fleetRows = Array.isArray(fleet?.rows) ? fleet.rows : [];
	for (const row of fleetRows) {
		const id = cleanText(row.id, 48);
		const occ = Math.max(1, Number(row.occurrences) || 1);
		const score = Math.min(94, 65 + Math.min(25, occ * 8));
		rawItems.push({
			id: `FLEET-${id}`,
			rawId: id,
			ref: id,
			slug: id.toLowerCase(),
			source: 'fleet',
			score,
			detail: `Fleet failure class ${id} (stage=${cleanText(row.stage, 24)}, occurrences=${occ})`,
			action: `Harden ${cleanText(row.stage, 24)} checks for ${id} and add regression coverage`,
		});
	}

	let ciItemsCount = 0;
	if (ciAudit && typeof ciAudit === 'object') {
		if (ciAudit.flakes && typeof ciAudit.flakes === 'object' && !Array.isArray(ciAudit.flakes)) {
			for (const [cls, count] of Object.entries(ciAudit.flakes)) {
				const n = Number(count) || 0;
				if (n <= 0 || cls === 'clean') continue;
				const key = cleanText(cls, 48);
				ciItemsCount += 1;
				rawItems.push({
					id: `CI-${key}`,
					rawId: key,
					ref: key,
					slug: key.toLowerCase(),
					source: 'ci-audit',
					score: Math.min(92, 68 + Math.min(24, n * 6)),
					detail: `CI audit class ${key} (${n} occurrence(s))`,
					action: `Investigate ${key} in CI audit logs and stabilize affected jobs`,
				});
			}
		} else if (Number(ciAudit.redRuns) > 0) {
			const n = Math.floor(Number(ciAudit.redRuns));
			ciItemsCount += 1;
			rawItems.push({
				id: 'CI-red-runs',
				rawId: 'red-runs',
				ref: 'ci-audit',
				slug: 'red-runs',
				source: 'ci-audit',
				score: Math.min(90, 68 + Math.min(22, n * 5)),
				detail: `CI audit reported ${n} red run(s)`,
				action: 'Inspect top CI red-run causes and stabilize failing steps',
			});
		}
	}

	let rejectedFiltered = 0;
	const kept = [];
	for (const item of rawItems) {
		if (isExactRejectedMatch(item, rejectedIds)) {
			rejectedFiltered += 1;
			continue;
		}
		kept.push(item);
	}

	kept.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

	const cappedLimit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT)));
	const top = kept.slice(0, cappedLimit);
	const prompts = top.map((item, idx) => ({
		rank: idx + 1,
		id: item.id,
		source: item.source,
		score: item.score,
		bytes: Buffer.byteLength(formatBrief(item), 'utf8'),
		brief: formatBrief(item),
	}));

	const cleanCid = cid !== null && cid !== undefined ? cleanText(cid, 128) : null;

	return {
		ok: true,
		advisory: true,
		hookFault: false,
		rollbackLatchPath: null,
		cid: cleanCid,
		sources: {
			slop: {
				ok: true,
				groups: slopGroups.length,
				mirrorsDeduped,
			},
			coherence: {
				ok: true,
				faults: cohFaults.length,
				warnings: cohWarnings.length,
				exitCode: Number.isInteger(coherence?.exitCode) ? coherence.exitCode : 0,
			},
			latency: {
				ok: true,
				findings: latFindings.length,
			},
			fleet: {
				present: Boolean(fleet?.present),
				items: fleetRows.length,
				skippedLines: Number(fleet?.skippedLines) || 0,
			},
			ciAudit: {
				present: Boolean(ciAudit),
				items: ciItemsCount,
			},
		},
		fleetSkippedLines: Number(fleet?.skippedLines) || 0,
		rejectedCount: rejectedIds.size,
		rejectedFiltered,
		sourceFaults: [],
		items: kept.map(({ id, source, score, ref, slug }) => ({ id, source, score, ref, slug })),
		prompts,
	};
}

function buildFaultReport(sourceFaults, cid = null) {
	return {
		ok: false,
		advisory: true,
		hookFault: true,
		rollbackLatchPath: null,
		cid: cid !== null && cid !== undefined ? cleanText(cid, 128) : null,
		sources: {
			slop: { ok: false, groups: 0, mirrorsDeduped: 0 },
			coherence: { ok: false, faults: 0, warnings: 0, exitCode: null },
			latency: { ok: false, findings: 0 },
			fleet: { present: false, items: 0, skippedLines: 0 },
			ciAudit: { present: false, items: 0 },
		},
		fleetSkippedLines: 0,
		rejectedCount: 0,
		rejectedFiltered: 0,
		sourceFaults: sourceFaults.map((f) => cleanText(f, 240)),
		items: [],
		prompts: [],
	};
}

export function runWeakAreasAudit(opts = {}) {
	const root = path.resolve(opts.root || SELF_ROOT);
	const cid = opts.cid ?? null;
	const sourceFaults = [];

	try {
		assertPlainPath(root, { expectDir: true, stopAt: path.dirname(root), label: 'root' });
	} catch (err) {
		sourceFaults.push(`root: ${err.message}`);
		return { exitCode: 1, report: buildFaultReport(sourceFaults, cid) };
	}

	const rejectedPath = opts.rejected
		? path.resolve(opts.rejected)
		: path.join(root, 'docs', 'evals', 'rejected-ideas.jsonl');
	const fleetPath = opts.fleet
		? path.resolve(opts.fleet)
		: path.join(root, 'docs', 'evals', 'fleet-incidents.jsonl');
	const slopScript = opts.slopScript
		? path.resolve(opts.slopScript)
		: path.join(root, 'scripts', 'slop-audit.mjs');
	const coherenceScript = opts.coherenceScript
		? path.resolve(opts.coherenceScript)
		: path.join(root, 'scripts', 'coherence-audit.mjs');
	const latencyScript = opts.latencyScript
		? path.resolve(opts.latencyScript)
		: path.join(root, 'user', 'kit-tools', 'tool-latency-audit.mjs');

	let rejectedIds = new Set();
	try {
		rejectedIds = loadRejectedIdeas(rejectedPath, root);
	} catch (err) {
		sourceFaults.push(`rejected: ${err.message}`);
	}

	let twinGroups = [];
	try {
		twinGroups = loadTwinGroups(root);
	} catch (err) {
		sourceFaults.push(`twins: ${err.message}`);
	}

	let fleet = { present: false, rows: [], skippedLines: 0 };
	try {
		fleet = loadFleetIncidents(fleetPath, root);
	} catch (err) {
		sourceFaults.push(`fleet: ${err.message}`);
	}

	let ciAudit = null;
	if (opts.ciAudit) {
		try {
			ciAudit = loadCiAudit(path.resolve(opts.ciAudit), root);
		} catch (err) {
			sourceFaults.push(`ci-audit: ${err.message}`);
		}
	}

	let slopData = null;
	try {
		const res = runSubAuditor('slop', slopScript, ['--root', root, '--json'], root, [0]);
		if (!Array.isArray(res.data.groups)) throw new Error('slop JSON missing groups array');
		slopData = res.data;
	} catch (err) {
		sourceFaults.push(`slop: ${err.message}`);
	}

	let coherenceData = null;
	try {
		const res = runSubAuditor('coherence', coherenceScript, ['--root', root, '--json'], root, [0, 1]);
		if (!Array.isArray(res.data.faults) || !Array.isArray(res.data.warnings)) {
			throw new Error('coherence JSON missing faults or warnings array');
		}
		coherenceData = { ...res.data, exitCode: res.exitCode };
	} catch (err) {
		sourceFaults.push(`coherence: ${err.message}`);
	}

	let latencyData = null;
	try {
		const latArgs = ['--repo', root, '--json'];
		if (opts.guardLog) latArgs.push('--guard-log', path.resolve(opts.guardLog));
		if (Array.isArray(opts.transcripts)) {
			for (const t of opts.transcripts) latArgs.push('--transcript', path.resolve(t));
		}
		const res = runSubAuditor('latency', latencyScript, latArgs, root, [0]);
		if (!Array.isArray(res.data.findings)) throw new Error('latency JSON missing findings array');
		latencyData = res.data;
	} catch (err) {
		sourceFaults.push(`latency: ${err.message}`);
	}

	if (sourceFaults.length > 0) {
		return { exitCode: 1, report: buildFaultReport(sourceFaults, cid) };
	}

	const report = buildWeakAreasReport({
		slop: slopData,
		coherence: coherenceData,
		latency: latencyData,
		fleet,
		ciAudit,
		twinGroups,
		rejectedIds,
		limit: opts.limit ?? DEFAULT_LIMIT,
		cid,
	});
	return { exitCode: 0, report };
}

export function parseArgs(argv) {
	const opts = {
		root: SELF_ROOT,
		json: false,
		limit: DEFAULT_LIMIT,
		cid: null,
		rejected: null,
		fleet: null,
		guardLog: null,
		transcripts: [],
		ciAudit: null,
		slopScript: null,
		coherenceScript: null,
		latencyScript: null,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const raw = String(argv[i]);
		const baseFlag = raw.split('=')[0];
		if (BANNED_MUTATION_FLAGS.has(baseFlag)) {
			return { error: `weak-areas-audit: read-only tool; banned mutation flag: ${cleanText(baseFlag, 48)}\n` };
		}
		if (raw === '--json') {
			opts.json = true;
		} else if (raw === '--root') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.root = next;
		} else if (raw === '--limit') {
			const next = argv[++i];
			if (!next || !/^[1-9]\d*$/.test(next)) return { error: USAGE };
			opts.limit = Math.min(MAX_LIMIT, Number(next));
		} else if (raw === '--cid') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.cid = next;
		} else if (raw === '--rejected') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.rejected = next;
		} else if (raw === '--fleet') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.fleet = next;
		} else if (raw === '--guard-log') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.guardLog = next;
		} else if (raw === '--transcript') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.transcripts.push(next);
		} else if (raw === '--ci-audit') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.ciAudit = next;
		} else if (raw === '--slop-script') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.slopScript = next;
		} else if (raw === '--coherence-script') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.coherenceScript = next;
		} else if (raw === '--latency-script') {
			const next = argv[++i];
			if (!next || next.startsWith('--')) return { error: USAGE };
			opts.latencyScript = next;
		} else {
			return { error: `weak-areas-audit: unknown option: ${cleanText(raw, 48)}\n${USAGE}` };
		}
	}
	return { opts };
}

export function formatHumanReport(report) {
	const lines = [];
	lines.push('weak-areas-audit (read-only, advisory)');
	if (report.cid) lines.push(`cid: ${report.cid}`);
	if (report.hookFault) {
		lines.push(`status: FAULT (${report.sourceFaults.length} source fault(s))`);
		for (const f of report.sourceFaults) lines.push(`  fault: ${f}`);
		return `${lines.join('\n')}\n`;
	}
	lines.push(
		`sources: slop=${report.sources.slop.groups} coherence_faults=${report.sources.coherence.faults} ` +
			`coherence_warnings=${report.sources.coherence.warnings} latency=${report.sources.latency.findings} ` +
			`fleet=${report.sources.fleet.items} (skipped=${report.fleetSkippedLines}) ` +
			`rejected_filtered=${report.rejectedFiltered}`,
	);
	if (report.prompts.length === 0) {
		lines.push('prompts: none (clean)');
	} else {
		lines.push(`prompts (${report.prompts.length}):`);
		for (const p of report.prompts) {
			lines.push(`  #${p.rank} (${p.bytes}B): ${p.brief}`);
		}
	}
	return `${lines.join('\n')}\n`;
}

export function main(argv) {
	const parsed = parseArgs(argv);
	if (parsed.error) {
		process.stderr.write(cleanText(parsed.error) + '\n');
		return 2;
	}
	const { exitCode, report } = runWeakAreasAudit(parsed.opts);
	const out = parsed.opts.json ? `${JSON.stringify(report)}\n` : formatHumanReport(report);
	process.stdout.write(out);
	return exitCode;
}

export function runDirectly(importMetaUrl = import.meta.url) {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(importMetaUrl));
	} catch {
		return false;
	}
}

if (runDirectly()) {
	process.exitCode = main(process.argv.slice(2));
}
