#!/usr/bin/env node
// C2b: a score claim in a document must stand on a calibration anchor. The only source is the anchors[] list of
// docs/evals/gate-anchors.json; seatLicences is a licence list, not evidence, and is never read here.
//   node scripts/claim-anchor-lint.mjs <file>... [--anchors <gate-anchors.json>]
// A claim is one line that says: <model> scored <wording>/<behaviour> at k=<K>
//   (for example: claude-opus-5-5 scored 29/17 at k=3). Problems go to stderr, one per line; exit 1 when any, 0 clean.
// The base's anchor file is the standard: pass --anchors with a copy read from the base commit, as the gate does.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ANCHORS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'evals', 'gate-anchors.json');
// The one claim form. The model name is lowercase words, digits, dots and dashes; the scores and k are whole numbers.
const CLAIM = /\b([a-z][a-z0-9.-]*[0-9][a-z0-9.-]*)\s+scored\s+(\d+)\/(\d+)\s+at\s+k=(\d+)\b/gi;

/**
 * The claims in a text, with their line numbers.
 *
 * Args:
 *     text: the document text
 *
 * Returns:
 *     [{ line, model, wording, behaviour, k }]
 */
export function parseClaims(text) {
	const out = [];
	String(text).split(/\r?\n/).forEach((l, i) => {
		for (const m of l.matchAll(CLAIM)) out.push({ line: i + 1, model: m[1].toLowerCase(), wording: Number(m[2]), behaviour: Number(m[3]), k: Number(m[4]) });
	});
	return out;
}

/**
 * Hold each claim to anchors[]: the model has an anchor, the claimed k is within the anchor's k and at least minK, and
 * neither score is above what the anchor measured. seatLicences is left untouched, so a licence alone anchors nothing.
 *
 * Args:
 *     text: the document text
 *     doc: the parsed gate-anchors.json
 *     name: the name to print before a line number
 *
 * Returns:
 *     problem strings; empty when every claim is anchored
 */
export function lint(text, doc, name = 'text') {
	const anchors = doc && Array.isArray(doc.anchors) ? doc.anchors : null;
	if (anchors === null) return [`${name}: the anchors file has no anchors list`];
	const minK = Number.isInteger(doc.minK) ? doc.minK : 1;
	const problems = [];
	for (const c of parseClaims(text)) {
		const at = `${name}:${c.line}`;
		const own = anchors.filter((a) => a && String(a.model).toLowerCase() === c.model);
		if (own.length === 0) {
			problems.push(`${at}: ${c.model} has no anchor in anchors[] (a seat licence is not an anchor)`);
			continue;
		}
		const okAny = own.some((a) => c.k >= minK && c.k <= a.k && c.wording <= a.releaseMedian && c.behaviour <= a.behaviourReleaseMedian);
		if (!okAny) {
			const a = own[0];
			problems.push(`${at}: ${c.model} claims ${c.wording}/${c.behaviour} at k=${c.k}, but its anchor holds ${a.releaseMedian}/${a.behaviourReleaseMedian} at k=${a.k} (minK ${minK})`);
		}
	}
	return problems;
}

function main(argv) {
	const files = [];
	let anchorsPath = ANCHORS_PATH;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--anchors') {
			anchorsPath = argv[++i];
			if (anchorsPath === undefined) { process.stderr.write('usage: claim-anchor-lint.mjs <file>... [--anchors <file>]\n'); return 2; }
		} else files.push(argv[i]);
	}
	if (files.length === 0) { process.stderr.write('usage: claim-anchor-lint.mjs <file>... [--anchors <file>]\n'); return 2; }
	let doc;
	try { doc = JSON.parse(fs.readFileSync(anchorsPath, 'utf8')); } catch (e) { process.stderr.write(`cannot read ${anchorsPath}: ${String(e.message).split('\n')[0]}\n`); return 2; }
	const problems = [];
	for (const f of files) {
		let text;
		try { text = fs.readFileSync(f, 'utf8'); } catch (e) { problems.push(`${f}: cannot read (${e.code || e.message})`); continue; }
		problems.push(...lint(text, doc, f));
	}
	for (const p of problems) process.stderr.write(`${p}\n`);
	return problems.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
