#!/usr/bin/env node
// The offline differential shadow (Weekly #1 O-0). A rewrite, a port or a *-core split can pass every unit test and still
// drift on real inputs (the benchmark: 97/100 unit tests passed while 177 of 240 corpus inputs came out different). This
// feeds one corpus to the old and the new implementation, records the stage checkpoints each one reports, and names the
// first stage where the two split. Every mismatch is grouped by a fingerprint of where and how it split (the stage, the
// kind of split and the value types, never the values), so 177 mismatches read as the handful of causes behind them.
//   node scripts/diff-shadow.mjs --old <old.mjs> --new <new.mjs> --corpus <corpus.json>
// Each module's default export is called as impl(input, cp) for every item of the corpus (a JSON array), where
// cp(stage, value) records a checkpoint. Prints a line per group, then one JSON line { total, matched, mismatched, parity,
// groups }. Exit 0 on parity, 1 on any mismatch, 2 on a usage error. Node builtins only, and no network: a shadow gate runs
// anywhere CI does.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SAMPLES = 5;
const USAGE = 'diff-shadow: usage: node scripts/diff-shadow.mjs --old <old.mjs> --new <new.mjs> --corpus <corpus.json>\n';

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

const snap = (v) => { try { return structuredClone(v); } catch { return v; } };

// One run of an implementation on one input: its checkpoints in order, and its return value or the error it threw.
async function trace(impl, input) {
	const checkpoints = [];
	const cp = (stage, value) => { checkpoints.push({ stage: String(stage), value: snap(value) }); };
	try {
		return { checkpoints, output: await impl(snap(input), cp) };
	} catch (e) {
		return { checkpoints, error: e };
	}
}

// Where and how two traces split, or null when they agree. Checkpoints recorded by both sides before any throw are compared
// first so an earlier stage drift is never masked by a later crash; then throws (and any checkpoint count mismatch before a
// shared throw); then missing/extra checkpoints and the final output.
function splitOf(a, b) {
	const common = Math.min(a.checkpoints.length, b.checkpoints.length);
	for (let i = 0; i < common; i++) {
		const x = a.checkpoints[i];
		const y = b.checkpoints[i];
		if (x.stage !== y.stage) return { stage: x.stage, how: `new reports ${y.stage}` };
		if (!isDeepStrictEqual(x.value, y.value)) return { stage: x.stage, how: `value ${typeOf(x.value)} to ${typeOf(y.value)}` };
	}
	if (!a.error && b.error && b.checkpoints.length > common) return { stage: b.checkpoints[common].stage, how: 'extra in new' };
	if (a.error && !b.error && a.checkpoints.length > common) return { stage: a.checkpoints[common].stage, how: 'missing in new' };
	if (a.error || b.error) {
		const name = (e) => (e ? `${e.name}: ${e.message}` : 'none');
		if (a.error && b.error && name(a.error) === name(b.error)) {
			if (a.checkpoints.length > b.checkpoints.length) return { stage: a.checkpoints[common].stage, how: 'missing in new' };
			if (b.checkpoints.length > a.checkpoints.length) return { stage: b.checkpoints[common].stage, how: 'extra in new' };
			return null;
		}
		return { stage: 'throw', how: `old ${a.error ? a.error.name : 'none'} new ${b.error ? b.error.name : 'none'}` };
	}
	const n = Math.max(a.checkpoints.length, b.checkpoints.length);
	for (let i = common; i < n; i++) {
		const x = a.checkpoints[i];
		const y = b.checkpoints[i];
		if (!y) return { stage: x.stage, how: 'missing in new' };
		if (!x) return { stage: y.stage, how: 'extra in new' };
	}
	if (!isDeepStrictEqual(a.output, b.output)) return { stage: 'output', how: `value ${typeOf(a.output)} to ${typeOf(b.output)}` };
	return null;
}

/**
 * Runs a corpus through an old and a new implementation and groups every mismatch by where and how the two split.
 *
 * Args:
 *     opts: { corpus, oldImpl, newImpl }: an array of inputs and two functions (input, cp) => output, sync or async
 *
 * Returns:
 *     { total, matched, mismatched, parity, groups }: each group { fingerprint, stage, how, count, samples } with samples
 *     the first corpus indices that split that way; groups run largest first, ties in the order first seen
 */
export async function runShadow({ corpus, oldImpl, newImpl }) {
	const groups = new Map();
	let mismatched = 0;
	for (let i = 0; i < corpus.length; i++) {
		const split = splitOf(await trace(oldImpl, corpus[i]), await trace(newImpl, corpus[i]));
		if (!split) continue;
		mismatched++;
		const fingerprint = crypto.createHash('sha256').update(`${split.stage}\0${split.how}`).digest('hex').slice(0, 16);
		const g = groups.get(fingerprint) || { fingerprint, stage: split.stage, how: split.how, count: 0, samples: [] };
		g.count++;
		if (g.samples.length < SAMPLES) g.samples.push(i);
		groups.set(fingerprint, g);
	}
	const sorted = [...groups.values()].sort((x, y) => y.count - x.count);
	return { total: corpus.length, matched: corpus.length - mismatched, mismatched, parity: mismatched === 0, groups: sorted };
}

async function loadImpl(file) {
	const mod = await import(pathToFileURL(path.resolve(file)).href);
	if (typeof mod.default !== 'function') throw new Error(`${file} has no default export function`);
	return mod.default;
}

async function main(argv) {
	const opt = {};
	for (let i = 0; i < argv.length; i++) {
		const m = /^--(old|new|corpus)$/.exec(argv[i]);
		if (!m || typeof argv[i + 1] !== 'string') { process.stderr.write(USAGE); return 2; }
		opt[m[1]] = argv[++i];
	}
	if (!opt.old || !opt.new || !opt.corpus) { process.stderr.write(USAGE); return 2; }
	let corpus;
	let oldImpl;
	let newImpl;
	try {
		corpus = JSON.parse(fs.readFileSync(path.resolve(opt.corpus), 'utf8'));
		if (!Array.isArray(corpus)) throw new Error(`${opt.corpus} is not a JSON array`);
		oldImpl = await loadImpl(opt.old);
		newImpl = await loadImpl(opt.new);
	} catch (e) {
		process.stderr.write(`diff-shadow: ${e.message}\n`);
		return 2;
	}
	const r = await runShadow({ corpus, oldImpl, newImpl });
	for (const g of r.groups) process.stdout.write(`split ${g.fingerprint} at ${g.stage} (${g.how}): ${g.count} of ${r.total}, first at corpus index ${g.samples.join(', ')}\n`);
	process.stdout.write(`${JSON.stringify(r)}\n`);
	return r.parity ? 0 : 1;
}

// Runs only as a command, never when a test imports it.
const entry = process.argv[1];
if (entry && (() => { try { return fs.realpathSync(path.resolve(entry)) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })()) process.exitCode = await main(process.argv.slice(2));
