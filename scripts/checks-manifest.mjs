// Intake #194 Stage 1: the checks manifest reader. One list names every check, with the args it runs on a machine and in
// CI; the two must match, so a local pass means the CI pass. Pure Node (node:*), pure ASCII, no spawn, no network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'checks-manifest.json');
const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SCRIPT_RE = /^[\w./-]+\.mjs$/;
const ASCII_RE = /^[\x09\x0a\x0d\x20-\x7e]*$/;

/**
 * Reads and parses the manifest. A missing, non-ASCII or non-JSON file throws.
 *
 * Args:
 *     file: the manifest path (default scripts/checks-manifest.json)
 *
 * Returns:
 *     the parsed manifest object
 */
export function loadManifest(file = MANIFEST_PATH) {
	const text = fs.readFileSync(file, 'utf8');
	if (!ASCII_RE.test(text)) throw new Error('checks-manifest: not pure ASCII');
	return JSON.parse(text);
}

const sameArgs = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Faults in a manifest: shape, duplicate ids, a script outside scripts/ or user/, a missing script, a latch path, and any
 * check whose local and CI args differ.
 *
 * Args:
 *     doc: the parsed manifest
 *     opts: { exists } a (relative path) -> boolean, default checks the repo
 *
 * Returns:
 *     an array of fault strings, empty when the manifest holds
 */
export function manifestFaults(doc, { exists = (p) => fs.existsSync(path.resolve(path.dirname(MANIFEST_PATH), '..', p)) } = {}) {
	const faults = [];
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return ['manifest is not an object'];
	if (doc.version !== 1) faults.push('version must be 1');
	if (doc.rollbackLatchPath !== null) faults.push('rollbackLatchPath must be null');
	if (!Array.isArray(doc.checks) || doc.checks.length === 0) return [...faults, 'checks must be a non-empty list'];
	const seen = new Set();
	for (const [i, c] of doc.checks.entries()) {
		const at = `checks[${i}]`;
		if (!c || typeof c !== 'object' || Array.isArray(c)) { faults.push(`${at}: not an object`); continue; }
		if (typeof c.id !== 'string' || !ID_RE.test(c.id)) faults.push(`${at}: id must be a lower-case slug`);
		else if (seen.has(c.id)) faults.push(`${at}: duplicate id ${c.id}`);
		else seen.add(c.id);
		if (typeof c.script !== 'string' || !SCRIPT_RE.test(c.script) || c.script.includes('..')) faults.push(`${at}: script must be a relative .mjs path`);
		else if (!exists(c.script)) faults.push(`${at}: script ${c.script} does not exist`);
		for (const side of ['local', 'ci']) {
			if (!Array.isArray(c[side]) || c[side].some((a) => typeof a !== 'string')) faults.push(`${at}: ${side} must be a list of strings`);
		}
		if (Array.isArray(c.local) && Array.isArray(c.ci) && !sameArgs(c.local, c.ci)) faults.push(`${at}: local args differ from CI args (${c.id})`);
		if (typeof c.required !== 'boolean') faults.push(`${at}: required must be a boolean`);
	}
	return faults;
}

/**
 * Compares what a runner really passes against the manifest: any check run with other args, or not run, is drift.
 *
 * Args:
 *     doc: the parsed manifest
 *     observed: { <check id>: [args...] } what one runner (a local script or a CI step) runs
 *     side: 'local' or 'ci'
 *
 * Returns:
 *     an array of drift strings
 */
export function manifestDrift(doc, observed, side) {
	if (side !== 'local' && side !== 'ci') throw new Error('side must be local or ci');
	const drift = [];
	for (const c of doc.checks) {
		if (!Object.hasOwn(observed, c.id)) { if (c.required) drift.push(`${c.id}: not run on ${side}`); continue; }
		if (!sameArgs(observed[c.id], c[side])) drift.push(`${c.id}: ${side} runs [${observed[c.id].join(' ')}], manifest says [${c[side].join(' ')}]`);
	}
	for (const id of Object.keys(observed)) if (!doc.checks.some((c) => c.id === id)) drift.push(`${id}: run on ${side} but not in the manifest`);
	return drift;
}
