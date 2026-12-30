// The plan job: the lanes job sizes the unit, check and mutation matrices with scripts/ci-size.mjs and exposes them, and the
// jobs that run them read their matrix from it. A push to main builds the coverage map in slices and merges them. One
// fixed-name job stands for every test-check slice, whatever the slice count, so the required check always reports.
// ci.yml is read by its lines, as ci-workflows.test.mjs reads it (no YAML dependency), and is never changed here.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Comment lines are dropped first, so a commented-out step or job name can never satisfy a check.
const CI = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8')
	.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

// Each job's text, by its "  <name>:" line under jobs:, up to the next job. A job the file lacks is absent from the result.
function jobs(text) {
	const parts = text.slice(text.search(/^jobs:$/m)).split(/^  ([a-z0-9_-]+):$/m);
	const out = {};
	for (let i = 1; i < parts.length; i += 2) out[parts[i]] = parts[i + 1];
	return out;
}

// A job's steps, each from its "- " line to the next step.
const steps = (job) => job.split(/^      - /m).slice(1);

// The job's text before the named step, or null when the job has no such step.
function before(job, name) {
	const at = job.indexOf('      - name: ' + name + '\n');
	return at < 0 ? null : job.slice(0, at);
}

// The job's needs as sorted names, in flow form ([a, b]) or block form (one "- name" line each), quotes dropped.
function needsOf(job) {
	const unquote = (s) => s.trim().replace(/^["']|["']$/g, '');
	const flow = job.match(/^    needs: \[(.*)\]$/m);
	if (flow) return flow[1].split(',').map(unquote).sort();
	const block = job.match(/^    needs:\n((?:      - .*\n?)+)/m);
	if (block) return block[1].split('\n').filter(Boolean).map((l) => unquote(l.replace(/^      - /, ''))).sort();
	return [];
}

// The job-level if as its && parts, sorted; a || stays one part, so it never matches.
function ifOf(job) {
	const m = job.match(/^    if: (.*)$/m);
	return m ? m[1].split('&&').map((s) => s.trim()).sort() : [];
}

// A step's first line, named for the allowed pre-judge steps; any other head stays as written.
function tokenOf(block) {
	const head = block.split('\n')[0];
	if (head === 'name: Prepare git identity') return 'git identity';
	if (head === "name: The base commit's scripts") return 'base unpack';
	if (/^uses: actions\/checkout@/.test(head)) return 'checkout';
	if (/^uses: actions\/setup-node@/.test(head)) return 'setup-node';
	return head;
}

// why: doc claim: ci.yml has a lanes job that runs ci-size.mjs and exposes the matrices as outputs (CI-A S1)
test('lanes job runs ci-size.mjs and exposes the matrices as outputs', () => {
	const lanes = jobs(CI).lanes || '';
	assert.match(lanes, /\bnode [^\n]*\bci-size\.mjs\b/, 'the lanes job does not run ci-size.mjs');
	for (const key of ['unit', 'check', 'mutation']) {
		assert.match(lanes, new RegExp('^\\s+' + key + ': \\$\\{\\{ steps\\.[\\w-]+\\.outputs\\.' + key + ' \\}\\}$', 'm'), 'the lanes job does not expose the ' + key + ' matrix as an output');
	}
});

// why: doc claim: ci.yml has unit-tests and test-check read their matrix from needs.lanes.outputs, with no new step before the judges (CI-A S2)
test('unit-tests and test-check read their matrix from needs.lanes.outputs, with no new step before the judges', () => {
	const J = jobs(CI);
	const WANT = [['checkout', 'setup-node', 'git identity'], ['checkout', 'setup-node', 'git identity', 'base unpack']];
	for (const [job, key, judge] of [['unit-tests', 'unit', 'Spawn check'], ['test-check', 'check', 'Test check']]) {
		const text = J[job] || '';
		assert.ok(needsOf(text).includes('lanes'), job + ' does not need the lanes job');
		assert.match(text, new RegExp('^    strategy:\\n      matrix: \\$\\{\\{ fromJSON\\(needs\\.lanes\\.outputs\\.' + key + '\\) \\}\\}\\n', 'm'), job + ' does not take its matrix from needs.lanes.outputs.' + key + ' directly under strategy');
		assert.doesNotMatch(text, /^\s+(slice|shard): \[/m, job + ' still holds a literal matrix list');
		const pre = before(text, judge);
		assert.ok(pre !== null, job + ' has no ' + judge + ' step');
		const tokens = steps(pre).map(tokenOf);
		assert.ok(WANT.some((w) => w.length === tokens.length && w.every((t, i) => t === tokens[i])), job + ' steps before ' + judge + ': ' + JSON.stringify(tokens));
	}
	// The unit slice steps pack by the map's measured time when a map is present (M11): each passes --plan.
	const unitSlices = steps(J['unit-tests'] || '').filter((s) => /test-run\.mjs [^\n]*--slice\b/.test(s));
	assert.equal(unitSlices.length, 3, 'the unit-tests job does not have its three slice steps');
	for (const s of unitSlices) {
		assert.match(s, /--plan\b/, 'a unit slice step does not pass --plan: ' + s.split('\n')[0]);
		// --plan needs the map (the runner exits 2 without it), so it sits behind a guard: a -f test on the map file, or an
		// array that stays empty without it; never an unconditional argument on the run line.
		const run = s.split(/^        run:/m)[1] || '';
		assert.match(run, /-f [^\n]*\.map\.json|\b\w*plan\w*=\(\s*\)/i, 'a unit slice step passes --plan with no map guard: ' + s.split('\n')[0]);	}
});

// why: doc claim: ci.yml runs the base commit's ci-size and passes matrix values to run lines only through env (H1)
test('the lanes job runs the base commit\'s ci-size and no matrix value reaches a run line except through env', () => {
	const J = jobs(CI);
	const lanes = J.lanes || '';
	assert.match(lanes, /git show "\$BASE_SHA:scripts\/ci-size\.mjs"/, 'the lanes job does not take ci-size.mjs from the base commit');
	assert.match(lanes, /\$RUNNER_TEMP/, 'the base copy of ci-size.mjs is not kept in $RUNNER_TEMP');
	assert.doesNotMatch(lanes, /\bnode scripts\/ci-size\.mjs\b/, 'the lanes job still runs the PR\'s own scripts/ci-size.mjs');
	// The unit and check outputs are checked as {shard|slice:[0..n-1]}, n from the array's length, not a comma count.
	assert.doesNotMatch(lanes, /tr -cd ','/, 'a count of commas still stands for the array length');
	assert.match(lanes, /\blength\b/, 'the matrix size is not read from the array length');
	assert.match(lanes, /-le 12|-gt 12|<= ?12|> ?12/, 'the lanes job does not hold the check runner count to 1..12');
	assert.match(lanes, /-ge 1\b|-lt 1\b|>= ?1\b|< ?1\b|\[1-6\]/, 'the lanes job does not hold the runner count above 0');
	assert.match(lanes, /\{\\?"shard\\?":\s*\\?\[/, 'the lanes job does not check the {"shard":[ shape of the unit output');
	assert.match(lanes, /\{\\?"slice\\?":\s*\\?\[/, 'the lanes job does not check the {"slice":[ shape of the check output');
	// A regex over digits lets {"shard":[0,0,0,0,0,0]} through: the list must be exactly 0..n-1, so six runners cannot all be
	// shard 0. The step compares each array to [range(0; length)] with jq.
	for (const key of ['shard', 'slice']) {
		assert.match(lanes, new RegExp('\\.' + key + '\\b[^\\n]*\\[\\s*range\\(\\s*0\\s*;[^)\\n]*length[^)\\n]*\\)\\s*\\]|\\[\\s*range\\(\\s*0\\s*;[^)\\n]*length[^)\\n]*\\)\\s*\\][^\\n]*\\.' + key + '\\b'), 'the lanes job does not compare the ' + key + ' list to [range(0; length)], so a list like [0,0,0] passes');
	}
	// No run line takes a matrix value or a lanes output by ${{ }}: each goes in through env and is checked as an integer.
	for (const [name, job] of Object.entries(J)) {
		for (const s of steps(job)) {
			const run = (s.split(/^        run:/m)[1]) || '';
			assert.doesNotMatch(run, /\$\{\{\s*(matrix\.|needs\.lanes\.outputs\.)/, name + ': a run line takes a matrix or lanes value by ${{ }}: ' + run.trim().split('\n')[0]);
		}
	}
	for (const job of ['unit-tests', 'test-check']) {
		// An env entry set from a matrix or lanes value, and an integer check on that same variable.
		const text = J[job] || '';
		const vars = [...text.matchAll(/^\s+([A-Za-z_][A-Za-z0-9_]*): \$\{\{\s*(?:matrix\.|needs\.lanes\.outputs\.)[^}]*\}\}\s*$/gm)].map((m) => m[1]);
		assert.ok(vars.length > 0, job + ' passes no matrix or lanes value through an env entry');
		// #219 (v2.5.2): the lanes map values are checked against their own shapes; every other value stays an integer.
		const SHAPE = { MAP_FOUND: '\\^\\(true\\|false\\)\\$', MAP_SHA: '\\^\\(\\[0-9a-f\\]\\{40\\}\\)\\?\\$', MAP_RUN_ID: '\\^\\[0-9\\]\\*\\$' };
		for (const v of vars) {
			const shape = SHAPE[v] || '\\^\\[0-9\\]\\+\\$';
			assert.match(text, new RegExp('^.*\\b' + v + '\\b.*' + shape + '|^.*' + shape + '.*\\b' + v + '\\b', 'm'), job + ' does not check ' + v + ' against ' + (SHAPE[v] ? 'its own shape' : '^[0-9]+$'));
		}
	}
});

// why: doc claim: ci.yml builds the map in slices on a main push, and a map-merge job uploads tests/.map.json (CI-A S3)
test('main push builds the map in slices and a map-merge job uploads tests/.map.json', () => {
	const J = jobs(CI);
	const slicer = Object.keys(J).find((k) => /test-run\.mjs --map --slice/.test(J[k]));
	assert.ok(slicer, 'no job runs test-run.mjs --map --slice');
	const sliceStep = steps(J[slicer]).find((s) => /test-run\.mjs --map --slice/.test(s)) || '';
	assert.match(sliceStep, /^        if: .*github\.event_name (!= 'pull_request'|== 'push')/m, 'the sliced map step is not gated to a push to main');
	const unslicedMapSteps = Object.keys(J).flatMap((k) => steps(J[k])).filter((s) => /test-run\.mjs --map --shards/.test(s) && !/--slice\b/.test(s));
	assert.equal(unslicedMapSteps.length, 0, 'no unsliced --map --shards step should remain now that all PR and main lanes slice --map');
	const slicedMapSteps = steps(J[slicer]).filter((s) => /test-run\.mjs[^\n]*--map\b/.test(s) && /--slice\b/.test(s));
	assert.equal(slicedMapSteps.length, 3, 'unit-tests should have all three sliced --map lanes (main push, PR full, PR changed)');
	for (const s of slicedMapSteps) {
		assert.match(s, /--shards 4/, 'each sliced --map lane uses --shards 4');
		assert.match(s, /--plan/, 'each sliced --map lane supports --plan packing');
	}
	const merger = Object.keys(J).find((k) => /map-merge\.mjs/.test(J[k]));
	assert.ok(merger, 'no job runs scripts/map-merge.mjs');
	assert.ok(needsOf(J[merger]).includes(slicer), 'the map-merge job does not wait for the ' + slicer + ' job');
	const upload = steps(J[merger]).find((s) => /uses: actions\/upload-artifact@/.test(s)) || '';
	assert.match(upload, /^          name: test-map$/m, 'the map-merge upload is not named test-map');
	assert.match(upload, /^          path: tests\/\.map\.json$/m, 'the map-merge job does not upload tests/.map.json');
	const uploads = Object.keys(J).flatMap((k) => steps(J[k])).filter((s) => /uses: actions\/upload-artifact@/.test(s) && /^          name: test-map$/m.test(s));
	assert.equal(uploads.length, 1, 'exactly one step uploads test-map, found ' + uploads.length);
	assert.equal(uploads[0], upload, 'the one test-map upload is not the map-merge job\'s');
});

// why: doc claim: ci.yml has a fixed-name job "test-check (all)" that needs the sized test-check matrix and fails unless every slice passed (CI-A S4)
test('a fixed-name job "test-check (all)" needs the sized test-check matrix and fails unless every slice passed, so the required check reports for any slice count', () => {
	const all = jobs(CI)['test-check-all'] || '';
	assert.match(all, /^    name: ["']?test-check \(all\)["']?$/m, 'the job test-check-all is not named test-check (all)');
	assert.deepEqual(needsOf(all), ['lanes', 'test-check'], 'test-check (all) does not need lanes and test-check');
	assert.deepEqual(ifOf(all), ['always()', "github.event_name == 'pull_request'"], 'test-check (all) is not always() && pull_request');
	assert.doesNotMatch(all, /continue-on-error/, 'test-check (all) can pass a failed slice with continue-on-error');
	const gate = steps(all).find((s) => /^        if: .*needs\.test-check\.result != 'success'/m.test(s)) || '';
	assert.ok(gate, 'no step fails unless needs.test-check.result is success');
	assert.doesNotMatch(gate.match(/^        if: (.*)$/m)[1], /skipped|cancelled/, 'the failing step passes a skipped or cancelled test-check');
	assert.match(gate, /^        run: exit 1$/m, 'the failing step does not exit 1');
});

// v2.6.4: twenty unit runners (80 shards) ceiling, while the test-check slices keep their cap
// of six, so one bound for both counts would either refuse twenty unit runners or let seven check slices through.
// renamed from: the lanes job holds unit_n to 1..10 and check_n to 1..6 apart, and its cold plan is ten unit runners
// why: guards rule:security-standards (catches one 1..10 bound still holding unit_n, or the cold plan still ten unit runners)
test('the lanes job holds unit_n to 1..20 and check_n to 1..6 apart, and its cold plan is twenty unit runners', () => {
	const lanes = jobs(CI).lanes || '';
	const size = steps(lanes).find((s) => s.startsWith('name: Size the jobs\n')) || '';
	assert.ok(size, 'the lanes job has no Size the jobs step');
	const lines = size.split('\n');
	const bound = (name) => lines.find((l) => new RegExp('"\\$' + name + '" -le \\d+').test(l)) || '';
	const unit = bound('unit_n');
	assert.match(unit, /"\$unit_n" =~ \^\[0-9\]\+\$/, 'unit_n is not checked as an integer on its bound line: ' + unit);
	assert.match(unit, /"\$unit_n" -ge 1\b/, 'unit_n is not held above 0: ' + unit);
	assert.match(unit, /"\$unit_n" -le 20\b/, 'unit_n is not held to 20: ' + unit);
	const check = bound('check_n');
	assert.match(check, /"\$check_n" =~ \^\[0-9\]\+\$/, 'check_n is not checked as an integer on its bound line: ' + check);
	assert.match(check, /"\$check_n" -ge 1\b/, 'check_n is not held above 0: ' + check);
	assert.match(check, /"\$check_n" -le 12\b/, 'check_n is not held to 12: ' + check);
	assert.doesNotMatch(size, /for n in "\$unit_n" "\$check_n"/, 'one bound still holds both counts');
	assert.match(size, /'unit=\{"shard":\[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19\]\}'/, 'the cold plan is not twenty unit runners');
	assert.match(size, /'check=\{"slice":\[0,1,2,3\]\}'/, 'the cold plan changed its check slices');
});

// #219 (v2.5.2, Gate 5 P0-1): lanes sized the jobs by a map it found (the base commit's or an ancestor's) and threw the
// finding away, so each unit runner looked again and could find another map or none: a split brain where slices packed
// by different times ran some tests twice and others never. lanes now hands on what it found.
// why: guards rule:security-standards (catches lanes not exporting the sizing map's map_found, run_id and map_sha, #219 split brain)
test('lanes exports map_found, run_id and map_sha from its sizing map step, which writes them to GITHUB_OUTPUT', () => {
	const lanes = jobs(CI).lanes || '';
	for (const key of ['map_found', 'run_id', 'map_sha']) {
		assert.match(lanes, new RegExp('^      ' + key + ': \\$\\{\\{ steps\\.map\\.outputs\\.' + key + ' \\}\\}$', 'm'), 'lanes does not export ' + key + ' from steps.map');
	}
	const map = steps(lanes).find((s) => s.startsWith('name: Coverage map for the sizing\n')) || '';
	assert.match(map, /^        id: map$/m, 'the sizing map step has no id: map');
	assert.match(map, /node "\$M" --base "\$BASE_SHA" --mode sizing --repo "\$REPO" --github-output "\$GITHUB_OUTPUT"/, 'the sizing map step does not write its finding to GITHUB_OUTPUT'); // pin: 1
});

// #219 (v2.5.2, root cause 1): a main push ran its map slices with no --plan, so they never packed (packs is false for a
// slice without --plan) and shards 0 and 1 carried half the suite. It now loads the very map lanes sized it by, by its
// run id, after the spawn check, and packs by it; with no map found it runs by name as before.
// why: guards rule:security-standards (catches a main push still running its map slices unpacked, or loading a map lanes did not size by, #219)
test('a main push loads the sizing map by its run id after Spawn check and packs its map slices by --plan "$MAP_SHA"', () => {
	const ut = jobs(CI)['unit-tests'] || '';
	const all = steps(ut);
	const runOf = (s) => s.split(/^        run:/m)[1] || '';
	const spawn = all.findIndex((s) => s.startsWith('name: Spawn check\n'));
	const mapRun = all.findIndex((s) => /test-run\.mjs --map --slice/.test(s));
	const load = all.findIndex((s) => /ci-map-resolve\.mjs"? --run-id "\$MAP_RUN_ID" --repo "\$REPO"/.test(runOf(s)) && /^        if: github\.event_name != 'pull_request'( && needs\.lanes\.outputs\.map_found == 'true')?$/m.test(s));
	assert.ok(spawn >= 0 && mapRun >= 0, 'unit-tests lacks Spawn check or the map slice step');
	assert.ok(load >= 0, 'no main-only step loads the sizing map by --run-id "$MAP_RUN_ID"');
	assert.ok(spawn < load && load < mapRun, 'the sizing map load is not between Spawn check and the map slice step: ' + [spawn, load, mapRun]);
	const loadStep = all[load];
	assert.ok(/needs\.lanes\.outputs\.map_found == 'true'/.test(loadStep) || /if \[ "\$MAP_FOUND" != "true" \]; then [^\n]*exit 0; fi/.test(runOf(loadStep)), 'the load runs with no map found');
	assert.match(loadStep, /^          REPO: \$\{\{ github\.repository \}\}$/m, 'the load has no REPO');
	assert.match(loadStep, /^          GH_TOKEN: \$\{\{ github\.token \}\}$/m, 'the load has no GH_TOKEN');
	const slice = runOf(all[mapRun]);
	assert.match(slice, /plan=\(\);\s*if \[ "\$MAP_FOUND" = "true" \]; then plan=\(--plan "\$MAP_SHA"\); fi/, 'the map slices do not pack by --plan "$MAP_SHA" when lanes found a map'); // pin: 1
	assert.match(slice, /node scripts\/test-run\.mjs --map --slice "\$SHARD\/\$UNIT_N" --shards 4 "\$\{plan\[@\]\}"/, 'the map slice run does not pass the plan'); // pin: 1
});

// #219 (v2.5.2, Gate 5 P1-1): a PR's full-suite lanes packed by the exact base map each runner found on its own, so a
// runner whose lookup missed ran unpacked beside packed ones. A full lane now loads the map lanes sized it by (its run
// id) and passes --plan "$MAP_SHA" on MAP_FOUND alone, so a missing map stops the run (exit 2) instead of splitting it.
// The changed lane keeps the exact base map it selects by and packs only when that is the map lanes found.
// why: guards rule:security-standards (catches a PR lane packing by a map lanes did not size by, or skipping --plan when its own lookup missed, #219)
test('PR full-suite lanes load the sizing map by run id and pass --plan "$MAP_SHA" on MAP_FOUND; the changed lane only on the base map', () => {
	const J = jobs(CI);
	const runOf = (s) => s.split(/^        run:/m)[1] || '';
	const named = (job, name) => steps(job).find((s) => s.startsWith('name: ' + name + '\n')) || '';
	const PLAN = /plan=\(\);\s*if [^\n]*\[ "\$MAP_FOUND" = "true" \][^\n]*then plan=\(--plan "\$MAP_SHA"\); fi/;
	const ut = J['unit-tests'] || '';
	const all = steps(ut);
	const every = all.findIndex((s) => s.startsWith('name: Every test\n'));
	const load = all.findIndex((s) => /node "\$M" --run-id "\$MAP_RUN_ID" --repo "\$REPO"/.test(runOf(s)) && /^        if: .*github\.event_name == 'pull_request'/m.test(s));
	assert.ok(load >= 0 && load < every, 'no PR step loads the sizing map by run id before Every test');
	assert.match(all[load], /^        if: [^\n]*steps\.scope\.outputs\.scope != 'changed'/m, 'the run-id load is not held to the full-suite lane');
	assert.match(runOf(all[load]), /M="\$RUNNER_TEMP\/base\/scripts\/ci-map-resolve\.mjs"/, 'the run-id load does not run the base copy');
	const full = runOf(all[every]);
	assert.match(full, PLAN, 'Every test does not pass --plan "$MAP_SHA" on MAP_FOUND');
	assert.doesNotMatch(full, /-f tests\/\.map\.json|--plan "\$BASE_SHA"/, 'Every test still packs by whatever map its own lookup found');
	const changed = runOf(named(ut, 'The tests the change reaches'));
	assert.match(changed, PLAN, 'the changed lane does not pass --plan "$MAP_SHA" on MAP_FOUND');
	assert.match(changed, /plan=\(\);\s*if [^\n]*\[ "\$MAP_SHA" = "\$BASE_SHA" \][^\n]*then plan=/, 'the changed lane packs by a map that is not the base commit\'s');
	assert.doesNotMatch(changed, /-f tests\/\.map\.json/, 'the changed lane still packs by whatever map its own lookup found');
	assert.match(runOf(named(ut, 'Load the coverage map for the base commit')), /--mode selection/, 'the changed lane no longer selects by the exact base map');
	const win = J['windows-tests'] || '';
	assert.ok(needsOf(win).includes('lanes'), 'windows-tests does not need lanes');
	const winLoad = runOf(named(win, 'Load the coverage map for the base commit'));
	assert.match(winLoad, /node "\$M" --run-id "\$MAP_RUN_ID" --repo "\$REPO"/, 'the Windows lanes do not load the sizing map by run id');
	assert.doesNotMatch(winLoad, /--mode selection/, 'the Windows lanes still look up a map of their own');
	const winRun = runOf(named(win, 'Windows tests'));
	assert.match(winRun, PLAN, 'the Windows tests do not pass --plan "$MAP_SHA" on MAP_FOUND');
	assert.doesNotMatch(winRun, /-f tests\/\.map\.json|--plan "\$BASE_SHA"/, 'the Windows tests still pack by whatever map their own lookup found');
});

// #219 (v2.5.2, H1): map_found, map_sha and run_id reach a run line only through env, and each step that reads one
// checks it first against its own shape: true or false, a full sha or nothing, digits or nothing.
// why: guards rule:security-standards (a lanes value reaching a shell line unchecked, H1)
test('each step that reads MAP_FOUND, MAP_SHA or MAP_RUN_ID checks it against its own pattern first', () => {
	const J = jobs(CI);
	const PAT = { MAP_FOUND: '^(true|false)$', MAP_SHA: '^([0-9a-f]{40})?$', MAP_RUN_ID: '^[0-9]*$' };
	const SRC = { MAP_FOUND: 'map_found', MAP_SHA: 'map_sha', MAP_RUN_ID: 'run_id' };
	const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	for (const name of ['unit-tests', 'windows-tests']) {
		const text = J[name] || '';
		for (const [v, out] of Object.entries(SRC)) {
			assert.match(text, new RegExp('^\\s+' + v + ': \\$\\{\\{ needs\\.lanes\\.outputs\\.' + out + ' \\}\\}$', 'm'), name + ' does not take ' + v + ' from needs.lanes.outputs.' + out + ' through env');
		}
		let reading = 0;
		for (const s of steps(text)) {
			const lines = (s.split(/^        run:/m)[1] || '').split('\n');
			let reads = false;
			for (const v of Object.keys(PAT)) {
				const use = lines.findIndex((l) => new RegExp('\\$\\{?' + v + '\\b').test(l));
				if (use < 0) continue;
				reads = true;
				assert.match(lines[use], new RegExp('"\\$' + v + '" =~ ' + esc(PAT[v]) + '(?= |$)'), name + ' / ' + s.split('\n')[0] + ': ' + v + ' is read before it is checked against ' + PAT[v]);
			}
			if (reads) reading++;
		}
		assert.ok(reading >= 2, name + ': ' + reading + ' step(s) read the lanes map values');
	}
});
