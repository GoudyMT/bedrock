// Joins the coverage map parts that `node scripts/test-run.mjs --map --slice <i>/<n>` writes (tests/.map-part-<i>.json)
// into the whole suite's map, tests/.map.json. Run from the repo root:
//   node scripts/map-merge.mjs <part> [part...]
// Exit 0 when the map is written; 1 when the parts are of different commits, or one test is in two parts with different
// entries (nothing written); 2 on bad use or a part that is not a map. A map of mixed commits would name lines that do not
// match the code, so the check runs on every part before anything is written.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const MAP_FILE = 'tests/.map.json';
const USAGE = 'map-merge: usage: node scripts/map-merge.mjs <part> [part...] [--out <file>] [--overlay-base <base-map.json>] [--changed-tests <file>]\n';
const SB_NEXT = 'node scripts/test-run.mjs --map --shards 1';

function sbLine(sha) {
	const safeSha = /^[0-9a-f]{7,40}$/i.test(String(sha || '')) ? String(sha).slice(0, 8) : 'unknown';
	return JSON.stringify({
		v: 'sb.v1',
		gate: 'pr-map-parity',
		lane: 'mechanical',
		state: 'SPRINGBOARD_RECOVER',
		sha: safeSha,
		at: 'map-merge',
		next: SB_NEXT,
	});
}

function fileOfKey(key) {
	const cut = key.indexOf('::');
	return cut > 0 ? key.slice(0, cut) : '';
}

function parseChangedTests(file) {
	let raw;
	try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
	const mutated = new Set();
	const deleted = new Set();
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const delMatch = /^D\t(.+)$/.exec(trimmed);
		if (delMatch) { deleted.add(delMatch[1].trim()); continue; }
		const renMatch = /^R\d*\t([^\t]+)\t(.+)$/.exec(trimmed);
		if (renMatch) { deleted.add(renMatch[1].trim()); mutated.add(renMatch[2].trim()); continue; }
		const modMatch = /^[AM]\t(.+)$/.exec(trimmed);
		if (modMatch) { mutated.add(modMatch[1].trim()); continue; }
		mutated.add(trimmed);
	}
	return { mutated, deleted };
}

export function main(args) {
	let outFile = null;
	let overlayBase = null;
	let changedTestsFile = null;
	const files = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--out') {
			const next = args[++i];
			if (!next || next.startsWith('-') || outFile !== null) {
				process.stderr.write(USAGE);
				return 2;
			}
			outFile = next;
		} else if (args[i] === '--overlay-base') {
			const next = args[++i];
			if (!next || next.startsWith('-') || overlayBase !== null) {
				process.stderr.write(USAGE);
				return 2;
			}
			overlayBase = next;
		} else if (args[i] === '--changed-tests') {
			const next = args[++i];
			if (!next || next.startsWith('-') || changedTestsFile !== null) {
				process.stderr.write(USAGE);
				return 2;
			}
			changedTestsFile = next;
		} else if (args[i].startsWith('-')) {
			process.stderr.write(USAGE);
			return 2;
		} else {
			files.push(args[i]);
		}
	}
	if (files.length === 0) {
		process.stderr.write(USAGE);
		return 2;
	}
	let baseMap = null;
	if (overlayBase !== null) {
		try { baseMap = JSON.parse(fs.readFileSync(overlayBase, 'utf8')); } catch { /* refused below */ }
		if (!baseMap || !baseMap.tests || typeof baseMap.tests !== 'object' || Array.isArray(baseMap.tests)) {
			process.stderr.write(`map-merge: ${overlayBase} is not a valid base map\n`);
			return 2;
		}
	}
	let changed = null;
	if (changedTestsFile !== null) {
		changed = parseChangedTests(changedTestsFile);
		if (!changed) {
			process.stderr.write(`map-merge: cannot read --changed-tests ${changedTestsFile}\n`);
			return 2;
		}
	}
	const parts = [];
	for (const file of files) {
		let part = null;
		try { part = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* unreadable or not JSON: refused below */ }
		if (!part || typeof part.sha !== 'string' || !part.sha || !part.tests || typeof part.tests !== 'object' || Array.isArray(part.tests)) {
			process.stderr.write(`map-merge: ${file} is not a map part\n`);
			return 2;
		}
		parts.push({ file, part });
	}
	const sha = parts[0].part.sha;
	for (const { file, part } of parts) {
		if (part.sha !== sha) {
			process.stderr.write(`map-merge: ${file} is of ${part.sha.slice(0, 12)}, but ${parts[0].file} is of ${sha.slice(0, 12)}; parts must share one commit\n`);
			return 1;
		}
	}
	// A test sits in one slice only, so a key in two parts must carry the same entry in both; the one kept is then whole.
	const prTests = new Map();
	const prMeasuredFiles = new Set();
	for (const { file, part } of parts) {
		for (const [key, entry] of Object.entries(part.tests)) {
			if (!prTests.has(key)) prTests.set(key, entry);
			else if (JSON.stringify(prTests.get(key)) !== JSON.stringify(entry)) {
				process.stderr.write(`map-merge: ${key} is in two parts with different entries (${file}); nothing written\n`);
				return 1;
			}
			const testFile = fileOfKey(key);
			if (testFile && Number.isFinite(entry?.ms) && entry.ms >= 0) prMeasuredFiles.add(testFile);
		}
	}
	// Fail closed (mapUnmeasuredMutations === 0): every mutated/added test file must have a fresh PR timing.
	if (changed !== null) {
		const unmeasured = [...changed.mutated].filter((f) => !prMeasuredFiles.has(f)).sort();
		if (unmeasured.length > 0) {
			process.stderr.write(`map-merge: unmeasured mutated/added test file(s): ${unmeasured.join(', ')}\n`);
			process.stderr.write(`${sbLine(sha)}\n`);
			return 1;
		}
	}
	const tests = new Map();
	if (baseMap !== null) {
		for (const [key, entry] of Object.entries(baseMap.tests)) {
			const testFile = fileOfKey(key);
			if (changed && changed.deleted.has(testFile)) continue;
			if (prMeasuredFiles.has(testFile)) continue;
			tests.set(key, entry);
		}
	}
	for (const [key, entry] of prTests.entries()) tests.set(key, entry);
	const target = outFile ?? MAP_FILE;
	fs.writeFileSync(target, JSON.stringify({ sha, made: new Date().toISOString(), tests: Object.fromEntries(tests) }));
	process.stdout.write(`map-merge: map of ${tests.size} test(s) at ${sha.slice(0, 12)} in ${target}\n`);
	return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
