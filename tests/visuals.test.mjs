// K125 (the owner, 2026-11-17): a PR body or release note that says a number moved shows it - before, after, the
// change, the limit, where it came from - and leads with what it changes for a person: dollars, time waited, or room
// left in the context window. One script measures, keeps what moved, derives the chain, draws the chart and writes the
// section; the same script checks a section, so the audits and the writer never disagree.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { configFaults, checkSection, textChart, buildRows, section, repoOf } from '../project/.claude/visuals.mjs';

kitTemp.sessionRoot();
const SCRIPT = path.resolve('project/.claude/visuals.mjs');
const PRICE = { perMTok: 4, date: '2026-11-03' };
const AT = ['aaaaaaa', 'bbbbbbb'];

// A repo with a rules file that shrinks and a folder that barely moves, committed on two commits.
function repo() {
	const dir = kitTemp.makeTemp('vis-');
	const git = (...a) => { const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
	git('init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(dir, 'RULES.md'), 'x'.repeat(27609));
	fs.mkdirSync(path.join(dir, 'skills'));
	fs.writeFileSync(path.join(dir, 'skills', 'a.md'), 'y'.repeat(100000));
	git('add', '.'); git('commit', '-qm', 'base');
	const base = git('rev-parse', 'HEAD');
	fs.writeFileSync(path.join(dir, 'RULES.md'), 'x'.repeat(23834));
	fs.writeFileSync(path.join(dir, 'skills', 'a.md'), 'y'.repeat(100500));
	git('add', '.'); git('commit', '-qm', 'head');
	return { dir, git, base, head: git('rev-parse', 'HEAD') };
}
const config = (r = null, extra = {}) => {
	const at = r ? [r.base.slice(0, 7), r.head.slice(0, 7)] : AT;
	return {
		threshold: 0.01, price: PRICE, window: 400000, sessions: 1000,
		metrics: [
			{ name: 'Always-loaded rules file', paths: ['RULES.md'], limit: 25000, impact: ['cost', 'room'], tokens: { before: 9800, after: 8500, source: 'session context report', measuredAt: at } },
			{ name: 'Skills', paths: ['skills/'], impact: ['cost'], tokens: { before: 30000, after: 30150, source: 'session context report', measuredAt: at } },
		],
		...extra,
	};
};
const run = (r, cfg, body, ...args) => {
	fs.writeFileSync(path.join(r.dir, 'visuals.json'), JSON.stringify(cfg));
	fs.writeFileSync(path.join(r.dir, 'body.md'), body);
	const out = spawnSync(process.execPath, [SCRIPT, r.base, r.head, '--config', 'visuals.json', '--body', 'body.md', '--out', 'out', ...args], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, VISUALS_BROWSER: 'none' } });
	return { ...out, body: fs.readFileSync(path.join(r.dir, 'body.md'), 'utf8') };
};
const fillWhy = (s) => s.replace(/<why>/g, 'the module text moved to its skill, where it loads on demand.');
const leadOf = (s, heading = '### Visuals') => s.split(`${heading}\n\n`)[1].split('\n\n')[0].replace(/\n/g, ' ');

// why: guards rule:post-merge-check (the owner's outcome rule: a size never appears alone; every number names what it changes
// for a person, a token count is measured, never bytes divided by four, and nothing private goes into public text)
test('the config check refuses a metric with no outcome, unmeasured tokens, a wrong unit and private text', () => {
	assert.deepEqual(configFaults(config()), []);
	const faults = (m, extra = {}) => configFaults(config(null, { metrics: [m], ...extra })).join('\n');
	const typed = { unit: 'tokens', before: 1, after: 2, source: 'x', measuredAt: AT };
	assert.match(faults({ name: 'Size', paths: ['RULES.md'] }), /Size: names no impact/);
	assert.match(faults({ name: 'Size', paths: ['RULES.md'], impact: ['cost'] }), /Size: cost needs measured tokens/);
	assert.match(faults({ name: 'Size', paths: ['RULES.md'], impact: ['speed'] }), /Size: impact "speed"/);
	assert.match(faults({ name: 'Load', ...typed, impact: ['time'] }), /Load: time needs a measured wait in seconds/);
	assert.match(faults(config().metrics[0], { price: undefined }), /cost needs a price/);
	assert.match(faults(config().metrics[0], { window: undefined }), /room needs the context window/);
	assert.match(faults({ name: 'Load', ...typed, source: undefined, impact: ['cost'] }), /Load: a typed metric needs a measured/);
	// The 1.42.0 Visuals sweep: a paths metric is bytes, a typed number names the commits it was measured at, a count
	// is a whole number, the window share belongs to a session's start, and no home folder, email or token goes out.
	assert.match(faults({ name: 'Bundle', paths: ['RULES.md'], unit: 'tokens', impact: ['cost'] }), /Bundle: a paths metric is bytes/);
	assert.match(faults({ name: 'Load', ...typed, measuredAt: undefined, impact: ['cost'] }), /Load: a typed metric names no measuredAt/);
	assert.match(faults(config().metrics[0], { sessions: '1000' }), /sessions is not a whole number above 0/);
	assert.match(faults({ name: 'Prompt', ...typed, per: 'request', impact: ['room'] }), /Prompt: room is the share/);
	for (const leak of ['context report, C:/' + 'Users/jdoe/notes.md', 'by jane.doe@example.com', 'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123']) {
		assert.match(faults({ ...config().metrics[0], tokens: { ...config().metrics[0].tokens, source: leak } }), /holds a home folder, an email or a token/, leak);
	}
	// The CLI refuses the same config before measuring anything.
	const r = repo();
	const bad = run(r, config(r, { metrics: [{ name: 'Size', paths: ['RULES.md'] }] }), '# Body\n');
	assert.equal(bad.status, 1);
	assert.match(bad.stdout + bad.stderr, /Size: names no impact/);
	assert.equal(bad.body, '# Body\n', 'nothing written');
});

// why: guards rule:post-merge-check (a section shows only what moved, and nothing moved means no section at all)
test('the section keeps what moved, derives tokens, dollars and window share, and leads with the outcome', () => {
	const r = repo();
	const res = run(r, config(r), '## Rules: a body\n\nText.\n');
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.match(res.stdout, /1 of 2 tracked metrics moved/);
	const s = res.body;
	assert.doesNotMatch(s, /\| Skills \|/, 'a 0.5% move is left out');
	assert.match(s, /\| Always-loaded rules file \| 27,609 B \| 23,834 B \| -3,775 B \(-13\.7%\) \| 25,000 B \| measured: bytes at [0-9a-f]{7} and [0-9a-f]{7} \|/); // pin: 1
	assert.match(s, /\| Always-loaded rules file: tokens read at each session start \| 9,800 \| 8,500 \| -1,300 \(-13\.3%\) \|/); // pin: 1
	assert.match(s, /\| Always-loaded rules file: cost per 1,000 sessions \| \$39\.20 \| \$34\.00 \| -\$5\.20 \(-13\.3%\) \| none \| derived: tokens x \$4 per million input tokens, uncached \(2026-11-03\) \|/); // pin: 1
	assert.match(s, /\| Always-loaded rules file: share of the window used at start \| 2\.45% \| 2\.13% \| -0\.32 points \| none \| derived: tokens \/ 400,000-token window \|/); // pin: 1
	// A file's tokens are that file's share of the start: the sentence names it, so it never claims the whole load fell.
	const lead = leadOf(s);
	assert.ok(lead.startsWith('Always-loaded rules file loads 1,300 fewer tokens'), lead);
	assert.ok(lead.includes('about $5.20 less per 1,000 sessions at the uncached input price') && lead.endsWith('0.32 points less of the window used at start.'), lead); // pin: 1
	assert.match(s, /```text\nAlways-loaded rules file, bytes \(\| = limit 25,000\)\nbefore +#+/);
	assert.ok(fs.existsSync(path.join(r.dir, 'out', 'chart.svg')), 'the chart image source is written');
	assert.match(res.stdout, /fill 1 <why> line/);
	assert.deepEqual(checkSection(fillWhy(s), '###'), []);
	// Nothing moved: no section, and a section left from an earlier run is taken out.
	const none = run(r, config(r, { threshold: 0.5, metrics: config(r).metrics.map((m) => ({ ...m, limit: undefined })) }), s);
	assert.match(none.stdout, /no Visuals section: nothing moved/);
	assert.equal(none.body, '## Rules: a body\n\nText.\n');
});

// why: guards rule:post-merge-check (the 1.42.0 Visuals sweep: this branch lowered the compact window from 650K to 400K, and
// the section said it freed room; a regression in a later metric never reached the lead)
test('the window share uses each run\'s own window, and the lead names a metric that moved the other way', () => {
	const whole = { name: 'Whole start-up load', unit: 'tokens', before: 47900, after: 46800, source: 'context report', measuredAt: AT, impact: ['cost', 'room'], lead: true };
	const b = buildRows(config(null, { window: { before: 650000, after: 400000 }, metrics: [whole] }), [new Map(), new Map()], AT);
	const share = b.rows.find((x) => /share of the window/.test(x.metric));
	assert.ok(share, 'the section has a share-of-the-window row');
	assert.deepEqual([share.before, share.after], [7.37, 11.7]);
	assert.match(share.source, /the window at each commit \(650,000, then 400,000\)/);
	assert.match(share.why, /^more of the window goes to the start.*went from 650,000 to 400,000 tokens\.$/); // pin: 1
	assert.match(b.sentence, /4\.33 points more of the window used at start \(the window went from 650,000 to 400,000 tokens\)\.$/); // pin: 1
	// The window sizes the sentence names are in the share row's source, so the section passes its own check (this
	// build's first real run refused it: a number read with its trailing comma matched nothing).
	assert.deepEqual(checkSection(fillWhy(section(b)), '###'), []);
	// The lead is the metric marked lead; another that moved the other way is named after it.
	const file = { name: 'Rules file', unit: 'tokens', before: 9800, after: 8500, source: 'context report', measuredAt: AT, impact: ['cost'] };
	const grew = { ...whole, after: 52900 };
	const both = buildRows(config(null, { metrics: [file, grew] }), [new Map(), new Map()], AT);
	assert.ok(both.sentence.startsWith('Every session starts with 5,000 more tokens'), both.sentence);
	assert.match(both.sentence, /\. But every session starts with 1,300 fewer tokens\.$/);
	// A tokens metric per request says so, and a measured wait leads with the time.
	const req = buildRows(config(null, { metrics: [{ name: 'Summary prompt', unit: 'tokens', before: 12000, after: 9000, source: 'count', measuredAt: AT, per: 'request', impact: ['cost'] }] }), [new Map(), new Map()], AT);
	assert.match(req.sentence, /^Each request uses 3,000 fewer tokens: about \$12\.00 less per 1,000 requests/); // pin: 1
	const ci = buildRows(config(null, { metrics: [{ name: 'CI run', unit: 's', before: 600, after: 420, source: 'run record', measuredAt: AT, impact: ['time'] }] }), [new Map(), new Map()], AT);
	assert.equal(ci.sentence, 'CI run takes 180 s less.');
	assert.deepEqual(checkSection(fillWhy(section(ci)), '###'), []);
});

// why: guards rule:post-merge-check (the 1.42.0 Visuals sweep: typed numbers repeated a saving in a later PR, a crossed limit
// or a new file was dropped under the threshold, and a refused run still wrote its chart)
test('typed numbers count only for their commits, a crossed limit is kept, and a refused run writes nothing', () => {
	const r = repo();
	const other = run(r, config(r, { metrics: [{ ...config(r).metrics[0], tokens: { ...config(r).metrics[0].tokens, measuredAt: [r.base.slice(0, 7), r.base.slice(0, 7)] } }] }), '# Body\n');
	assert.equal(other.status, 1);
	assert.match(other.stdout, /belongs to other commits[\s\S]*Always-loaded rules file: measured at/);
	assert.equal(other.body, '# Body\n');
	const crossed = buildRows({ ...config(), metrics: [{ name: 'Bundle', paths: ['b.js'], limit: 25000, impact: ['time'], unit: undefined }] }, [new Map([['b.js', 24900]]), new Map([['b.js', 25100]])], AT);
	assert.equal(crossed.moved.length, 1, 'a 0.8% move across the limit is kept');
	const added = buildRows({ ...config(), metrics: [{ name: 'Bundle', paths: ['b.js'], impact: ['time'] }] }, [new Map(), new Map([['b.js', 30000]])], AT);
	assert.equal(added.moved.length, 1, 'a new file is kept');
	// A metric name that breaks the table fails the section's own check before any chart file is written.
	const broken = config(r, { metrics: [{ ...config(r).metrics[0], name: 'Rules | file' }] });
	const refused = run(r, broken, '# Body\n');
	assert.equal(refused.status, 1);
	assert.match(refused.stdout, /failed its own check, nothing written/);
	assert.equal(fs.existsSync(path.join(r.dir, 'out', 'chart.svg')), false);
	// Seven rows are refused; six are the most a section holds.
	const seven = config(r, { metrics: [{ ...config(r).metrics[0] }, { ...config(r).metrics[0], name: 'Twin', impact: ['cost', 'room'] }] });
	assert.match(run(r, seven, '# Body\n').stdout, /8 rows, over 6/);
});

// why: guards rule:post-merge-check (the PR's section goes into the notes after the known limits, once, however many
// times the script runs)
test('a second run replaces its own section, --before places it, and --fold writes it as a fold', () => {
	const r = repo();
	const once = run(r, config(r), '## Rules: a body\n\nText.\n').body;
	fs.writeFileSync(path.join(r.dir, 'body.md'), once);
	const twice = spawnSync(process.execPath, [SCRIPT, r.base, r.head, '--config', 'visuals.json', '--body', 'body.md', '--out', 'out'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, VISUALS_BROWSER: 'none' } });
	assert.equal(twice.status, 0, twice.stdout + twice.stderr);
	assert.equal(fs.readFileSync(path.join(r.dir, 'body.md'), 'utf8').split('### Visuals').length, 2, 'one section');
	// The kit's notes end with the known limits line, after Upgrading: with no --before the section goes last.
	const notes = run(r, config(r), '# v1.2.0\n\n## Changed\n\n- a\n\n## Upgrading\n\nRun it.\n\nKnown limits: one.\n', '--level', '##').body;
	assert.ok(notes.indexOf('Known limits: one.') < notes.indexOf('## Visuals'), notes);
	const placed = run(r, config(r), '# v1.2.0\n\n## Known limits\n\n- b\n\n## Upgrading\n\nRun it.\n', '--level', '##', '--before', '## Upgrading').body;
	assert.ok(placed.indexOf('## Known limits') < placed.indexOf('## Visuals') && placed.indexOf('## Visuals') < placed.indexOf('## Upgrading'), placed);
	const fold = run(r, config(r), '## Rules: a body\n\nVersion alignment: YES.\n', '--fold').body;
	assert.match(fold, /Version alignment: YES\.\n\n<details>\n<summary>Visuals: Always-loaded rules file 27,609 B to 23,834 B \(cap 25,000 B\)<\/summary>\n\nAlways-loaded rules file loads/); // pin: 1
	assert.match(fold, /\n<\/details>\n$/);
	assert.doesNotMatch(fold, /### Visuals/);
});

// why: guards rule:post-merge-check (the chart image is this repo's file at a full commit, linked only while that commit
// holds the very chart drawn now)
test('the chart image is linked from origin at the commit that holds it, and only while it is unchanged', () => {
	const r = repo();
	r.git('remote', 'add', 'origin', 'https://github.com/someone/proj.git');
	fs.mkdirSync(path.join(r.dir, 'out'));
	fs.writeFileSync(path.join(r.dir, 'out', 'chart.png'), 'png one');
	r.git('add', 'out/chart.png'); r.git('commit', '-qm', 'chart');
	const pinned = r.git('rev-parse', 'HEAD');
	const linked = run(r, config(r), '## Rules: a body\n');
	assert.match(linked.stdout, /image linked/);
	assert.ok(linked.body.includes(`](https://github.com/someone/proj/raw/${pinned}/out/chart.png)`), linked.body); // pin: 1
	assert.deepEqual(checkSection(fillWhy(linked.body), '###', { repo: 'someone/proj' }).filter((f) => !/docs\/visuals/.test(f)), []);
	fs.writeFileSync(path.join(r.dir, 'out', 'chart.png'), 'png two');
	const stale = run(r, config(r), '## Rules: a body\n');
	assert.match(stale.stdout, /commit out\/chart\.png, then run again/);
	assert.doesNotMatch(stale.body, /!\[Chart/);
	assert.equal(repoOf('git@github.com:someone/proj.git'), 'someone/proj');
	assert.equal(repoOf('https://gitlab.com/someone/proj'), null);
});

// A section the writer drew for a plain config, its why lines filled: the base every check below edits.
const good = () => {
	const r = repo();
	return fillWhy(run(r, config(r), '## Rules: a body\n').body);
};
const IMG = (repoName, rest = 'docs/visuals/b/chart.png', alt = '27,609 B 23,834 B 9,800 8,500 $39.20 $34.00 2.45% 2.13%') => `![Chart: ${alt}](https://github.com/${repoName}/raw/${'a'.repeat(40)}/${rest})`;

// why: guards rule:post-merge-check (the audit recomputes every number, so a section edited by hand cannot drift from the table)
test('the section check fails a hand-edited change, a missing why, an open why and a bad source', () => {
	const g = good();
	assert.deepEqual(checkSection(g, '###'), []);
	const fault = (from, to) => checkSection(g.replace(from, to), '###').join('\n');
	assert.match(fault('-3,775 B (-13.7%)', '-3,000 B (-13.7%)'), /change is -3,775 B \(-13\.7%\), not -3,000 B \(-13\.7%\)/);
	assert.match(fault(/- \*\*Always-loaded rules file:\*\* [^\n]*\n/, ''), /no why line for Always-loaded rules file$/m);
	assert.match(fault(/(\*\*Always-loaded rules file:\*\* )[^\n]*/, '$1<why>'), /a <why> line is still open/);
	assert.match(fault('measured: session context report', 'guessed'), /source starts measured: or derived:/);
	assert.match(fault(/\n\nAlways-loaded rules file loads[\s\S]*?(?=\n\n)/, ''), /opens with no outcome sentence/);
	// The 1.42.0 Visuals sweep: each structural check is reached.
	assert.match(fault('| Metric | Before |', '| What | Before |'), /no table with the header/);
	assert.match(fault('| 27,609 B | 23,834 B |', '| 27,609 B | 23,834 |'), /before and after are not one unit/);
	assert.match(fault('```text', '```txt'), /no chart/);
	assert.match(fault('```text\n', '```text\nextra ' + '#'.repeat(41) + '\n'), /a chart bar runs past 40 columns/);
	assert.match(fault('```text\n', '```text\nmore ###\nand ###\n'), /more than 3 chart bars/);
	assert.deepEqual(checkSection('## Rules: no section\n', '###'), [], 'no section, nothing to check');
	assert.match(checkSection('## Rules: no section\n', '###', { require: true }).join('\n'), /no section found/);
	// The text chart is the same one the writer draws: bars scaled to 40 columns, the limit marked.
	assert.equal(textChart({ metric: 'X', before: 40, after: 20, limit: 30, unit: 'B' }), ['X, bytes (| = limit 30)', 'before  ' + '#'.repeat(30) + '|' + '#'.repeat(9) + '  40', 'after   ' + '#'.repeat(20) + ' '.repeat(10) + '|' + ' '.repeat(9) + '  20'].join('\n'));
});

// why: guards rule:post-merge-check (the 1.42.0 Visuals sweep: a section could open with false savings, double its numbers in a
// second table or a decoy fold, carry a tracking pixel, or run a wall of words off the body's ceilings)
test('the section check fails false outcome numbers, wrong derived rows, a decoy section, outside images and long prose', () => {
	const g = good();
	const fault = (from, to) => checkSection(g.replace(from, to), '###').join('\n');
	assert.match(fault('loads 1,300 fewer tokens', 'loads 90,000 fewer tokens'), /outcome sentence names 90,000/);
	assert.match(fault('| $39.20 | $34.00 | -$5.20 (-13.3%) |', '| $392.00 | $340.00 | -$52.00 (-13.3%) |'), /tokens x price gives \$39\.20 to \$34\.00/);
	assert.match(fault('| 2.45% | 2.13% |', '| 4.45% | 4.13% |'), /tokens \/ window gives 2\.45% to 2\.13%/);
	const second = `\n| Metric | Before | After | Change | Limit | Source |\n|---|---|---|---|---|---|\n| X | 1 | 9 | +8 (+800.0%) | none | invented |\n`;
	assert.match(fault('\n**Why each number moved**', `${second}\n**Why each number moved**`), /more than one table/);
	assert.match(fault('| Always-loaded rules file | 27,609 B | 23,834 B | -3,775 B', '  | Always-loaded rules file | 27,609 B | 23,834 B | -3,000 B'), /change is -3,775 B/, 'an indented row is still read');
	const decoy = `\n<details>\n<summary>Visuals: decoy</summary>\n\nOne.\n</details>\n`;
	assert.match(checkSection(decoy + g, '###').join('\n'), /2 Visuals sections/);
	assert.match(checkSection(g.replace('### Visuals', '## Visuals'), '###').join('\n'), /the heading is ## Visuals where ### Visuals belongs/);
	assert.match(checkSection(g.replace('### Visuals', '#### Visuals'), '###').join('\n'), /#### Visuals where ### Visuals belongs/);
	for (const bad of ['![Chart](https://tracker.example/p.gif "chart")', '<img src="https://tracker.example/q.gif" width="1">', 'See [the board](https://example.com).', IMG('o/r', 'docs/visuals/../../README.png')]) {
		assert.match(fault('| Metric |', `${bad}\n\n| Metric |`), /image other than|HTML image/, bad);
	}
	assert.deepEqual(checkSection(g.replace('| Metric |', `${IMG('o/r')}\n\n| Metric |`), '###', { repo: 'o/r' }), [], 'the pinned chart passes');
	assert.match(checkSection(g.replace('| Metric |', `${IMG('attacker/x')}\n\n| Metric |`), '###', { repo: 'o/r' }).join('\n'), /comes from attacker\/x, not this repo/);
	assert.match(fault('| Metric |', `${IMG('o/r', undefined, 'x')}\n\n| Metric |`), /alt text names no number of row 1/);
	assert.match(fault(/(\*\*Always-loaded rules file:\*\* )/, `$1${'word '.repeat(400)}`), /words of prose, over 400/);
	assert.match(fault('the module text', 'C:/' + 'Users/jdoe/notes the module text'), /holds a home folder, an email or a token/);
	// Six rows are the most, and six pass.
	const six = buildRows(config(null, { metrics: [
		{ name: 'A', unit: 'tokens', before: 100, after: 90, source: 's', measuredAt: AT, impact: ['cost', 'room'] },
		{ name: 'B', unit: 'tokens', before: 100, after: 90, source: 's', measuredAt: AT, impact: ['cost', 'room'] }] }), [new Map(), new Map()], AT);
	assert.equal(six.rows.length, 6);
	assert.deepEqual(checkSection(fillWhy(section(six)), '###'), []);
	const seven = fillWhy(section(six)).replace(/(\|---\|---\|---\|---\|---\|---\|\n)/, '$1| Extra | 1 | 2 | +1 (+100.0%) | none | measured: x |\n') + '- **Extra:** one more.\n';
	assert.match(checkSection(seven, '###').join('\n'), /7 rows, over 6/);
});

// A plain project's Standard body (the skill's example, one review row) and the audits as CI and the release run them.
const standard = () => fs.readFileSync(path.resolve('user/skills/pr-body/examples/standard.md'), 'utf8')
	// A Feature review keeps its six dimension rows (build 20); only the example project's own clean line is taken out.
	.replace('; the corpus and the served documents are unchanged', '');
const audit = (script, text, ...args) => {
	const dir = kitTemp.makeTemp('vaud-');
	fs.writeFileSync(path.join(dir, 'body.md'), text);
	return spawnSync(process.execPath, [path.resolve(script), path.join(dir, 'body.md'), ...args], { encoding: 'utf8', cwd: dir });
};
const TITLE = 'feat: ' + standard().split('\n')[0].replace(/^## [^:]+: /, '');
const visualsOf = (level) => { const r = repo(); return fillWhy(run(r, config(r), '# x\n', '--level', level).body.replace(/^# x\n\n/, '')); };

// why: guards rule:post-merge-check (the Visuals section is the one optional fifth section, after Review; its numbers are
// checked; it does not count against the word ceilings; and a file named in it is a name, not a word)
test('the Standard PR audit takes a checked Visuals section after Review, and refuses one out of place or edited by hand', () => {
	const body = standard();
	const std = (text) => audit('project/.claude/pr-body-audit.mjs', text, TITLE);
	assert.equal(std(body).status, 0, std(body).stdout);
	const vis = visualsOf('###');
	const ok = std(`${body.trimEnd()}\n\n${vis}`);
	assert.equal(ok.status, 0, ok.stdout);
	assert.match(ok.stdout, /PASS +Visuals: numbers, chart and why lines check out/); // pin: 1
	assert.match(std(body.replace('### Review', `${vis}\n### Review`)).stdout, /FAIL +the four ### sections, in order/);
	assert.match(std(`${body.trimEnd()}\n\n${vis.replace('-3,775 B (-13.7%)', '-3,000 B (-13.7%)')}`).stdout, /FAIL +Visuals: numbers, chart and why lines check out +Visuals: row 1/); // pin: 1
	// A file name is read as a name; the bare word, or tool words joined by a slash, still fail (the Visuals sweep).
	assert.doesNotMatch(std(body.replace('### Summary', 'The always-loaded file `AGENTS.md` and AGENTS.md shrank.\n\n### Summary')).stdout, /FAIL +no mechanism or AI words/);
	for (const line of ['The agents shrank.', 'Made with Claude/Opus and an AI/LLM pass.', 'Generated with Claude/Code.']) {
		assert.match(std(body.replace('### Summary', `${line}\n\n### Summary`)).stdout, /FAIL +no mechanism or AI words/, line);
	}
	// A code span that quotes a command is code (K115); a span of one bare word is still that word.
	assert.doesNotMatch(std(body.replace('### Summary', 'Run `node run-agents.mjs --all` first.\n\n### Summary')).stdout, /FAIL +no mechanism or AI words/);
	assert.match(std(body.replace('### Summary', 'Ask the `agents` first.\n\n### Summary')).stdout, /FAIL +no mechanism or AI words/);
	// Words after the section, or a second Visuals fold, are not off the ceilings; an image line elsewhere keeps the limit.
	const wall = Array.from({ length: 120 }, () => 'plain words fill this line to make a wall of text').join('\n');
	assert.match(std(`${body.trimEnd()}\n\n${vis}\n${wall}\n`).stdout, /FAIL +(size|Visuals)/);
	assert.match(std(body.replace('### Summary', `![x](https://tracker.example/p.gif) ${'and this sentence keeps going '.repeat(8)}\n\n### Summary`)).stdout, /FAIL +every prose line <= 110/);
	// A Lean body never carries one: the number goes in its gate line.
	const lean = [
		'## Commit hook: run server and related browser tests on commit',
		'<!-- pr-body:lean-v4 -->',
		'',
		'Every commit ran the whole unit suite. Now the quick server project runs only the related tests.',
		'',
		'### 1. Staged selection',
		'What: The hook picks what to run from the staged paths.',
		'Why: A full suite on every commit is slower than the change needs.',
		'Before: every commit ran the whole unit suite.',
		'After: related tests run, and CI still runs everything.',
		'',
		'### Safety checks and rollback',
		'No user-facing change. Rollback is one revert of the merge commit.',
		'',
		'**End Human Review**',
		'---',
		'**Start Agent Review**',
		'',
		'<details>',
		'<summary>Catch-up record</summary>',
		'',
		'- Fix tier: privacy, supply chain, legal, code security, and secrets or account information are clean.',
		'',
		'</details>',
		'',
	].join('\n');
	const leanTitle = 'feat: run server and related browser tests on commit';
	const leanAudit = (text) => audit('project/.claude/pr-body-audit-lean.mjs', text, leanTitle);
	assert.equal(leanAudit(lean).status, 0, leanAudit(lean).stdout);
	for (const extra of [vis, '<details>\n<summary> Visuals: x</summary>\n\nOne.\n</details>\n', '#### Visuals\n\nOne.\n', '### Summary\n\nOne.\n', '### Visuals\n\nOne.\n']) {
		assert.match(leanAudit(`${lean.trimEnd()}\n\n${extra}`).stdout, /FAIL +no Visuals section in a Lean body/, extra.slice(0, 40));
	}
});

// K149 (build 19): PR 55 said the repo lost about 13 MB in its Summary table, with no Visuals section, and the audit
// passed it: the design's presence check was never built. A measured move (a size, tokens, time or money on both
// sides of an arrow, or in a Summary row's Before or After that differs) needs the section; a tally never does.
// why: catches a measured move shipped with no Visuals section
test('a Standard body that claims a measured number moved must carry Visuals; a tally or an unchanged figure need not', () => {
	const body = standard();
	const std = (text) => audit('project/.claude/pr-body-audit.mjs', text, TITLE);
	const row = (line) => body.replace(/(\| Where \| Before \| After \|\n\|[-| ]+\|\n)/, (head) => `${head}${line}\n`);
	const pr55 = row('| Cloning the kit repo | About 13 MB of third-party backups in the public repo | An index of them |');
	const arrow = body.replace('### Summary', 'The start file went from 27,609 B -> 23,834 B.\n\n### Summary');
	for (const [name, text] of [['PR 55 row', pr55], ['an arrow', arrow], ['tokens', row('| Start | about 9.8k tokens | about 8.5k tokens |')], ['money', row('| A run | $12 | $4 |')]]) {
		assert.match(std(text).stdout, /FAIL +a claimed measured move carries Visuals/, name);
	}
	for (const [name, text] of [['tallies', row('| Tests | 212 tests | 230 tests |')], ['the same figure', row('| Limit | 720 s | 720 s |')], ['no number', body]]) {
		assert.doesNotMatch(std(text).stdout, /FAIL +a claimed measured move carries Visuals/, name);
	}
	assert.doesNotMatch(std(`${arrow.trimEnd()}\n\n${visualsOf('###')}`).stdout, /FAIL +a claimed measured move carries Visuals/, 'with the section');
	// The build 19 sweep: a move told in words, other unit spellings, a second arrow and a wrapped line are read; a
	// table with no Before and After, the same figure in other words, code and a sequence of times are not moves.
	const prose = (line) => body.replace('### Verification', `${line}\n\n### Verification`);
	for (const line of ['The start file went from 27,609 B to 23,834 B.', 'The window went 200k tokens -> 1M tokens.', 'Clone 13 MiB -> 2 MiB.', 'Boot 1 second -> 3 seconds.',
		'Run 12 mins -> 3 mins.', 'Moved the rules -> skills, so the start file went 27,609 B -> 23,834 B.', 'The start file went 27,609 B\n-> 23,834 B.']) {
		assert.match(std(prose(line)).stdout, /FAIL +a claimed measured move carries Visuals/, line);
	}
	for (const line of ['| Hook | Timeout | Runs on |\n|---|---|---|\n| guard | 5 s | every Bash call |', 'The scrub now writes `$1` -> `$2` in the path.', '~~~\nClone 13 MB -> 2 MB.\n~~~',
		'The hook waits 5 s -> then kills the child after 30 s.', 'The limit stays 720 s -> 720 s.']) {
		assert.doesNotMatch(std(prose(line)).stdout, /FAIL +a claimed measured move carries Visuals/, line);
	}
	for (const r of ['| Guard | 5 s timeout | same timeout |', '| Limit | 720 s | 720 seconds |', '| Clone | 13MB | 13 MB |']) {
		assert.doesNotMatch(std(row(r)).stdout, /FAIL +a claimed measured move carries Visuals/, r);
	}
	const rel = (text) => audit('user/skills/release-notes/audit.mjs', text, '1.2.0');
	const notes = (line) => `# v1.2.0\n\nOne line.\n\n## Changed\n\n- ${line}\n\n## Upgrading\n\nRun it.\n\nKnown limits: none.\n`;
	assert.match(rel(notes('The rules file went 27,609 B -> 23,834 B.')).stdout, /a measured move .*needs a Visuals section/);
	assert.equal(rel(notes('The rules load faster.')).status, 0);
	// The build 19 sweep: a Before and After table in the notes, indented or quoted, is read too.
	for (const t of ['| Where | Before | After |\n|---|---|---|\n| Clone | 13 MB | 2 MB |', 'Clone:\n\n  | Where | Before | After |\n  |---|---|---|\n  | Clone | 13 MB | 2 MB |',
		'> | Where | Before | After |\n> |---|---|---|\n> | Clone | 13 MB | 2 MB |', 'Cloning went from 13 MB to 2 MB.']) {
		assert.match(rel(notes(t)).stdout, /a measured move .*needs a Visuals section/, t);
	}
});

// why: guards rule:post-merge-check (the notes carry the PR's section after the known limits, checked the same way, at
// whatever level or in whatever form it was written)
test('the release audit checks a Visuals section in the notes, in any form', () => {
	const notes = (vis) => `# v1.2.0\n\nOne line.\n\n## Changed\n\n- The rules load faster.\n\n## Upgrading\n\nRun it.\n\nKnown limits: none.\n\n${vis}`;
	const vis = visualsOf('##');
	const rel = (text) => audit('user/skills/release-notes/audit.mjs', text, '1.2.0');
	const ok = rel(notes(vis));
	assert.equal(ok.status, 0, ok.stdout);
	const open = rel(notes(vis.replace(/(\*\*Always-loaded rules file:\*\* )[^\n]*/, '$1<why>')));
	assert.equal(open.status, 1);
	assert.match(open.stdout, /Visuals: a <why> line is still open/);
	assert.match(rel(notes(vis.replace('## Visuals', '### Visuals'))).stdout, /### Visuals where ## Visuals belongs/);
	assert.match(rel(notes(`<details>\n<summary>Visuals: x</summary>\n\n${vis.replace('## Visuals\n\n', '').replace(/(\*\*Always-loaded rules file:\*\* )[^\n]*/, '$1<why>')}</details>\n`)).stdout, /a <why> line is still open/);
});

// why: catches a wall of prose or an unbound Lead Visual passing, and a twin drifting from its source
test('U3a pr-body-audit* and visuals* twins enforce Stage 2 ratchet with identical base behavior -> U3a-S4', () => {
	const retired = JSON.parse(fs.readFileSync(path.resolve('docs/migrations/2.0.0-retired.json'), 'utf8')).retired.map((r) => r.id);
	const stale = new RegExp(`rule:(${retired.join('|')})(?![a-z0-9-])`, 'g');
	const tags = ['project/.claude', 'user/kit-tools/audits'].flatMap((dir) => ['pr-body-audit.mjs', 'pr-body-audit-lean.mjs']
		.flatMap((name) => (fs.readFileSync(path.resolve(dir, name), 'utf8').match(stale) || []).map((tag) => `${dir}/${name} ${tag}`)));
	assert.deepEqual(tags, [], 'the audits cite no retired rule');
	for (const name of ['pr-body-audit.mjs', 'pr-body-audit-lean.mjs', 'visuals.mjs']) {
		assert.equal(fs.readFileSync(path.resolve('user/kit-tools/audits', name), 'utf8'), fs.readFileSync(path.resolve('project/.claude', name), 'utf8'), `${name} twins are byte-identical`);
	}
	// Stage 2: at most 300 words of prose above the folds in a Standard body (tables and headings are not prose).
	const body = standard().replace(/\r\n/g, '\n');
	const wall = Array.from({ length: 8 }, () => 'The check reads one public page and says plainly what it found there today.').join('\n\n');
	const long = audit('project/.claude/pr-body-audit.mjs', body.replace('### Review', `${wall}\n\n### Review`), TITLE);
	assert.match(long.stdout, /FAIL +size[^\n]*\b300\b/, long.stdout);
	assert.equal(audit('project/.claude/pr-body-audit.mjs', body, TITLE).status, 0, 'the Standard example stays within the cap');
	// A Lead Visual is bound to the record's items by id.
	const vis = visualsOf('###').replace(/\r\n/g, '\n');
	const bound = (itemIds) => checkSection(vis, '###', { record: { items: [{ id: 'cache' }], visuals: { itemIds } } });
	assert.deepEqual(bound(['cache']), [], 'a bound visual passes');
	assert.match(bound(['ghost']).join('\n'), /itemIds[^\n]*ghost/, 'an id no record item has is a fault');
});

// why: guards rule:post-merge-check (EVT-0238: a standalone screenshot passes with no Before image and no table, and every
// pin, origin and private-data ban stays shut)
test('U1 EVT-0238 a commit-pinned screenshot section passes with no Before image and no metrics table, and the bans stay fail-closed', () => {
	const PIN = 'a'.repeat(40);
	const SHOT = (alt = 'T1: the setup screen shows the new Proof line', repoName = 'o/r', rest = 'docs/visuals/feat/x/setup.png', sha = PIN) => `![Screenshot: ${alt}](https://github.com/${repoName}/raw/${sha}/${rest})`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const screens = (...shots) => `### Visuals\n\n${SENTENCE}\n\n${shots.join('\n\n')}\n`;
	const folded = (summary, ...shots) => `<details>\n<summary>${summary}</summary>\n\n${SENTENCE}\n\n${shots.join('\n\n')}\n</details>\n`;
	const two = () => [SHOT(), SHOT('T2: the second screen', 'o/r', 'docs/visuals/feat/x/two.png')];
	assert.deepEqual(checkSection(screens(SHOT()), '###', { repo: 'o/r' }), [], 'one pinned screenshot passes');
	assert.deepEqual(checkSection(screens(SHOT()).replace('### Visuals', '## Visuals'), '##', { repo: 'o/r' }), [], 'the same section passes in the notes');
	assert.deepEqual(checkSection(folded('Visuals: the setup screen', SHOT()), '###', { repo: 'o/r' }), [], 'and as a fold');
	const fault = (text, opts = { repo: 'o/r' }) => checkSection(text, '###', opts).join('\n');
	// A short id, a branch name, another file type or a path that climbs is no pin under docs/visuals/.
	for (const bad of [SHOT(undefined, 'o/r', undefined, 'abc1234'), SHOT(undefined, 'o/r', undefined, 'main'), SHOT(undefined, 'o/r', 'docs/visuals/../../README.png'), SHOT(undefined, 'o/r', 'docs/visuals/x/setup.gif'), SHOT(undefined, 'o/r', 'assets/setup.png')]) {
		assert.match(fault(screens(bad)), /other than the chart image pinned/, bad);
	}
	assert.match(fault(screens(SHOT(undefined, 'attacker/x'))), /a screenshot comes from attacker\/x, not this repo \(o\/r\)/);
	assert.match(fault(screens(`<img src="https://github.com/o/r/raw/${PIN}/docs/visuals/x.png">`)), /an HTML image/);
	assert.match(fault(screens(SHOT('T1: opened from C:/' + 'Users/jdoe/shot'))), /holds a home folder, an email or a token/);
	assert.match(fault(screens(SHOT('T1: sent to jdoe@example.com'))), /holds a home folder, an email or a token/);
	assert.match(fault(`### Visuals\n\n${SHOT()}\n`), /opens with no outcome sentence/);
	// Nothing measured hides in a section with no table to check it: no table, no code block, no figure, no claimed move.
	assert.match(fault(`${screens(SHOT())}\n| Where | Before | After |\n|---|---|---|\n| Clone | 13 MB | 2 MB |\n`), /holds no table/);
	assert.match(fault(`${screens(SHOT())}\n\`\`\`diff\nbefore\n\`\`\`\n`), /holds no code block/);
	assert.match(fault(screens(SHOT()).replace(SENTENCE, 'The clone is 13 MB smaller.')), /names no measured figure/);
	assert.match(fault(screens(SHOT()).replace(SENTENCE, `${SENTENCE}\n\nThe clone went from 13 MB to 2 MB.`)), /claims a measured move/);
	assert.match(fault(`${screens(SHOT())}\n${IMG('o/r')}\n`), /chart image with no metrics table/);
	assert.match(fault(screens(...Array.from({ length: 7 }, (_, i) => SHOT(`T1: screen ${i}`, 'o/r', `docs/visuals/x/s${i}.png`)))), /7 screenshots, over 6/);
	// A gallery is folded in a PR body; one picture may sit on screen.
	assert.match(fault(screens(...two())), /2 screenshots are a gallery, folded/);
	assert.deepEqual(checkSection(folded('Visuals: two screens', ...two()), '###', { repo: 'o/r' }), []);
	// The legacy pair still needs its table, and an unpaired Before still fails: nothing was loosened for it.
	const legacy = good().replace('| Metric |', `![Before: the old setup screen](https://github.com/o/r/raw/${PIN}/docs/visuals/x/old.png)\n\n| Metric |`);
	assert.match(fault(legacy), /one Before and one After/);
	assert.match(fault(good().replace('```text', '```txt')), /no chart/, 'a metrics section keeps its chart');
});

// why: guards rule:post-merge-check (EVT-0238 + Intake #50: each picture of a gallery names the record item it shows)
test('U1 Intake #50 a screenshot is bound to a record item named in visuals.itemIds', () => {
	const PIN = 'a'.repeat(40);
	const SHOT = (alt = 'T1: the setup screen shows the new Proof line', repoName = 'o/r', rest = 'docs/visuals/feat/x/setup.png', sha = PIN) => `![Screenshot: ${alt}](https://github.com/${repoName}/raw/${sha}/${rest})`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const screens = (...shots) => `### Visuals\n\n${SENTENCE}\n\n${shots.join('\n\n')}\n`;
	const record = (itemIds) => ({ items: [{ id: 'T1' }, { id: 'T2' }], visuals: itemIds === undefined ? {} : { itemIds } });
	const fault = (text, rec) => checkSection(text, '###', { repo: 'o/r', record: rec }).join('\n');
	assert.deepEqual(checkSection(screens(SHOT()), '###', { repo: 'o/r', record: record(['T1']) }), []);
	assert.match(fault(screens(SHOT()), record(['T2'])), /visuals\.itemIds names \(T2\)/);
	assert.match(fault(screens(SHOT()), record(undefined)), /none named/);
	assert.match(fault(screens(SHOT('the setup screen with no id')), record(['T1'])), /alt text starts with the id/);
	assert.match(fault(screens(SHOT()), record(['T1', 'NOPE'])), /itemIds names NOPE/);
	assert.deepEqual(checkSection(screens(SHOT()), '###', { repo: 'o/r' }), [], 'with no record there is nothing to bind to');
});

// why: guards rule:post-merge-check (BASE_COMPAT with origin/main: the base copy of the audit judges the v1.58.0 PR itself, so the new audit must
// read the unfolded Standard body and the folded Value Card body alike, and hold every check on both)
test('U1 BASE_COMPAT pr-body-audit dual-accepts the unfolded Standard body and the folded Value Card body', () => {
	const PIN = 'a'.repeat(40);
	const SHOT = (alt = 'T1: the setup screen shows the new Proof line', repoName = 'o/r', rest = 'docs/visuals/feat/x/setup.png', sha = PIN) => `![Screenshot: ${alt}](https://github.com/${repoName}/raw/${sha}/${rest})`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const folded = (summary, ...shots) => `<details>\n<summary>${summary}</summary>\n\n${SENTENCE}\n\n${shots.join('\n\n')}\n</details>\n`;
	const two = () => [SHOT(), SHOT('T2: the second screen', 'o/r', 'docs/visuals/feat/x/two.png')];
	const std = (text) => audit('project/.claude/pr-body-audit.mjs', text, TITLE);
	const body = standard();
	const fold = (text) => text.replace(/### (Design decisions|Verification|Review)\n\n([\s\S]*?)(?=\n### |$)/g, (m, name, inner) => `<details>\n<summary>${name}</summary>\n\n${inner.trimEnd()}\n\n</details>\n`);
	const card = fold(body);
	assert.match(card, /<details>\n<summary>Review<\/summary>\n\nFeature review of/, 'the fixture folds Review');
	assert.equal(std(body).status, 0, std(body).stdout);
	assert.equal(std(card).status, 0, std(card).stdout);
	// The checks a fold must not hide: the Secrets line, the review receipt, the tier, the Summary table, the bullet cap.
	const bullets = card.replace('- The live check', '- one\n- two\n- three\n- four\n- The live check');
	for (const [what, text, want] of [
		['the Secrets line', card.replace(/- \*\*Secrets:\*\*[^\n]*\n/, ''), /FAIL +Review names secrets and the project lines/],
		['the review receipt', card.replace('Feature review of `9a1d6e20`.', 'Reviewed.'), /FAIL +Review parts in order/],
		['the tier', card.replace('Feature review of', 'A review of'), /FAIL +Review names the sweep tier/],
		['the Summary table', card.replace('| Where | Before | After |', '| Where | After |'), /FAIL +Summary is a before \/ after table/],
		['the bullet cap', bullets, /FAIL +Verification: at most 4 bullets/],
		['a section left out', card.replace(/<details>\n<summary>Design decisions<\/summary>[\s\S]*?<\/details>\n/, ''), /FAIL +the four ### sections, in order/],
	]) assert.match(std(text).stdout, want, what);
	// A fold that never closes is still a fold fault.
	assert.match(std(card.replace('</details>\n', '')).stdout, /FAIL +every fold closes/);
	// The lead Visuals sit under Summary in a Value Card, or after Review as before; between other sections they fail.
	const lead = `### Visuals\n\n${SENTENCE}\n\n${SHOT()}\n\n`;
	const under = card.replace('<details>\n<summary>Design decisions', `${lead}<details>\n<summary>Design decisions`);
	assert.equal(std(under).status, 0, std(under).stdout);
	assert.equal(std(`${body.trimEnd()}\n\n${lead}`).status, 0, 'and after Review, as before');
	assert.match(std(card.replace('<details>\n<summary>Review', `${lead}<details>\n<summary>Review`)).stdout, /FAIL +the four ### sections, in order/);
	// The pin ban reaches a body picture, folded or not.
	assert.match(std(under.replace(PIN, 'main')).stdout, /FAIL +Visuals:.*other than/);
	assert.match(std(`${body.trimEnd()}\n\n${lead.replace(PIN, 'main')}`).stdout, /FAIL +Visuals/);
	// A folded gallery of two pictures passes in the Value Card position; unfolded, it does not.
	assert.equal(std(card.replace('<details>\n<summary>Design decisions', `${folded('Visuals: two screens', ...two())}\n<details>\n<summary>Design decisions`)).status, 0);
	assert.match(std(`${body.trimEnd()}\n\n### Visuals\n\n${SENTENCE}\n\n${two().join('\n\n')}\n`).stdout, /FAIL +Visuals[^\n]*gallery, folded/);
	// The picture line is a link, not prose: a long one passes the 110-character rule.
	assert.doesNotMatch(std(under.replace('docs/visuals/feat/x/setup.png', `docs/visuals/${'long-folder-name/'.repeat(8)}setup.png`)).stdout, /FAIL +every prose line/);
});

// why: guards rule:post-merge-check (the release audit reads a screenshot-only Visuals section, never leaves a picture outside
// that section unchecked, and the three twin pairs stay byte-identical)
test('U1 EVT-0238 the release audit passes screenshots alone in ## Visuals and refuses one outside it or unpinned', () => {
	const PIN = 'a'.repeat(40);
	const SHOT = (alt = 'T1: the setup screen shows the new Proof line', repoName = 'o/r', rest = 'docs/visuals/feat/x/setup.png', sha = PIN) => `![Screenshot: ${alt}](https://github.com/${repoName}/raw/${sha}/${rest})`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const screens = (...shots) => `### Visuals\n\n${SENTENCE}\n\n${shots.join('\n\n')}\n`;
	const two = () => [SHOT(), SHOT('T2: the second screen', 'o/r', 'docs/visuals/feat/x/two.png')];
	const rel = (text) => audit('user/skills/release-notes/audit.mjs', text, '1.2.0');
	const notes = (vis, line = 'The setup screen is clearer.') => `# v1.2.0\n\nOne line.\n\n## Changed\n\n- ${line}\n\n## Upgrading\n\nRun it.\n\nKnown limits: none.\n\n${vis}`;
	const vis = screens(SHOT()).replace('### Visuals', '## Visuals');
	assert.equal(rel(notes(vis)).status, 0, rel(notes(vis)).stdout);
	const gallery = `## Visuals\n\n${SENTENCE}\n\n${two().join('\n\n')}\n`;
	assert.equal(rel(notes(gallery)).status, 0, rel(notes(gallery)).stdout);
	assert.match(rel(notes(vis.replace(PIN, 'main'))).stdout, /a link or image other than/);
	assert.match(rel(notes(vis.replace(/!\[Screenshot[^\n]*/, SHOT('T1: sent to jdoe@example.com')))).stdout, /holds a home folder, an email or a token/);
	assert.match(rel(notes('', SHOT())).stdout, /a screenshot belongs inside the Visuals section/);
	assert.match(rel(notes(vis, SHOT())).stdout, /a screenshot belongs inside the Visuals section/);
	assert.match(rel(notes(vis.replace(SENTENCE, 'The clone went from 13 MB to 2 MB.'))).stdout, /claims a measured move|names no measured figure/);
	for (const [a, b] of [['project/.claude/visuals.mjs', 'user/kit-tools/audits/visuals.mjs'], ['project/.claude/pr-body-audit.mjs', 'user/kit-tools/audits/pr-body-audit.mjs'], ['user/skills/release-notes/audit.mjs', 'project/.agents/skills/release-notes/audit.mjs']]) {
		assert.equal(fs.readFileSync(path.resolve(a), 'utf8'), fs.readFileSync(path.resolve(b), 'utf8'), `${a} and ${b} are byte-identical`);
	}
});

// why: guards rule:post-merge-check (R1-F1: the fold terminator is a PR body's ### Visuals only and only a complete fold; a
// release's ## section, or a fold that is not whole, never ends the section early, so no picture hides in it)
test('U1 R1-F1 a ### Visuals ends only at a complete fold, and a ## release section never ends at one', () => {
	const PIN = 'a'.repeat(40);
	const SHOT = `![Screenshot: T1: the setup screen shows the new Proof line](https://github.com/o/r/raw/${PIN}/docs/visuals/feat/x/setup.png)`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const PIXEL = '<img src="https://tracker.example/p.gif">';
	const open = (heading, tail) => `${heading}\n\n${SENTENCE}\n\n${SHOT}\n\n${tail}`;
	const fault = (text, level) => checkSection(text, level, { repo: 'o/r' }).join('\n');
	const whole = (name) => `<details>\n<summary>${name}</summary>\n\n${PIXEL}\n</details>\n`;
	// A Value Card ### section ends at the whole Review fold, so the fold's own text is not the section's.
	assert.equal(fault(open('### Visuals', whole('Review')), '###'), '', 'the whole fold ends the ### section');
	// The same fold under a ## release heading is part of the section, so the picture in it is read and refused.
	assert.match(fault(open('## Visuals', whole('Review')), '##'), /an HTML image/, 'a ## section runs on through the fold');
	// A fold that is not whole is no terminator: no blank line under its summary, a close with trailing text, a fold not named.
	for (const [what, tail] of [['no blank line', `<details>\n<summary>Review</summary>\n${PIXEL}\n</details>\n`], ['a close with trailing text', `<details>\n<summary>Review</summary>\n\n${PIXEL}\n</details> x\n`],
		['an unnamed fold', whole('Notes')], ['a fold never closed', `<details>\n<summary>Review</summary>\n\n${PIXEL}\n`]]) {
		assert.match(fault(open('### Visuals', tail), '###'), /an HTML image/, what);
	}
});

// why: guards rule:post-merge-check (R1-F2: the PR audit lets a Visuals section end at a fold only in the Value Card order, and
// reads the whole body for private data and images, so nothing hides in a fold the section check never reaches)
test('U1 R1-F2 pr-body-audit refuses private data or an image hidden in a fold, and a Visuals fold out of order', () => {
	const PIN = 'a'.repeat(40);
	const SHOT = `![Screenshot: T1: the setup screen shows the new Proof line](https://github.com/o/r/raw/${PIN}/docs/visuals/feat/x/setup.png)`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const std = (text) => audit('project/.claude/pr-body-audit.mjs', text, TITLE);
	const fold = (text) => text.replace(/### (Design decisions|Verification|Review)\n\n([\s\S]*?)(?=\n### |$)/g, (m, name, inner) => `<details>\n<summary>${name}</summary>\n\n${inner.trimEnd()}\n\n</details>\n`);
	const lead = `### Visuals\n\n${SENTENCE}\n\n${SHOT}\n\n`;
	const body = standard();
	const card = fold(body);
	const under = card.replace('<details>\n<summary>Design decisions', `${lead}<details>\n<summary>Design decisions`);
	const hide = /FAIL +no private data or image outside the Visuals section/;
	assert.equal(std(under).status, 0, std(under).stdout);
	assert.doesNotMatch(std(under).stdout, hide);
	// Each thing a trailing fold could carry, in a Value Card and in an unfolded body.
	for (const [what, extra] of [['a home folder', 'Notes: see C:/' + 'Users/jdoe/x.'], ['an email', 'Ask jdoe@example.com.'], ['an HTML image', '<img src="https://tracker.example/p.gif">'],
		['a tracking pixel', '![x](https://tracker.example/p.gif)'], ['a pinned picture outside the section', SHOT]]) {
		const into = (text) => text.replace(/(<details>\n<summary>Verification<\/summary>\n\n|### Verification\n\n)/, `$1${extra}\n\n`);
		assert.match(std(into(under)).stdout, hide, `${what} in a fold`);
		assert.match(std(into(`${body.trimEnd()}\n\n${lead}`)).stdout, hide, `${what} in an unfolded body`);
	}
	// A fold ends the Visuals section only in the Value Card order: Visuals between two folds is out of order.
	const between = card.replace('<details>\n<summary>Review', `${lead}<details>\n<summary>Review`);
	assert.match(std(between).stdout, /FAIL +a Visuals section ends.*Value Card/);
	assert.doesNotMatch(std(under).stdout, /FAIL +a Visuals section ends at a fold/);
	assert.equal(std(`${body.trimEnd()}\n\n${lead}`).status, 0, 'the unfolded legacy body still passes');
});

// why: guards rule:post-merge-check (R1-F3 and R6-F2: a screenshot section holds no measured figure in ANY paragraph, so a
// number in a later paragraph is not left unchecked)
test('U1 R1-F3 a measured figure in a later paragraph of a screenshot section is refused', () => {
	const PIN = 'a'.repeat(40);
	const SHOT = `![Screenshot: T1: the setup screen shows the new Proof line](https://github.com/o/r/raw/${PIN}/docs/visuals/feat/x/setup.png)`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const fault = (text) => checkSection(text, '###', { repo: 'o/r' }).join('\n');
	assert.equal(fault(`### Visuals\n\n${SENTENCE}\n\n${SHOT}\n`), '', 'the plain section passes');
	assert.match(fault(`### Visuals\n\n${SENTENCE}\n\nThe clone is 13 MB smaller.\n\n${SHOT}\n`), /names no measured figure/, 'a second paragraph before the picture');
	assert.match(fault(`### Visuals\n\n${SENTENCE}\n\n${SHOT}\n\nIt saves about $4 a run.\n`), /names no measured figure/, 'a paragraph after the picture');
	assert.match(fault(`### Visuals\n\n${SENTENCE}\n\n${SHOT}\n\n- It boots in 3 seconds.\n`), /names no measured figure/, 'a bullet after the picture');
});

// why: guards rule:post-merge-check (R1-F4: an origin that is read and is not on GitHub has no repo to pin an image to, so
// any Visuals image is refused; an unset repo stays no check)
test('U1 R1-F4 an origin that is not a GitHub repo refuses every Visuals image', () => {
	const PIN = 'a'.repeat(40);
	const url = (repoName, rest) => `https://github.com/${repoName}/raw/${PIN}/docs/visuals/${rest}`;
	const SHOT = `![Screenshot: T1: the setup screen shows the new Proof line](${url('o/r', 'feat/x/setup.png')})`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const refusal = /origin is not a GitHub repo; no image may be linked/;
	const screens = `### Visuals\n\n${SENTENCE}\n\n${SHOT}\n`;
	assert.match(checkSection(screens, '###', { repo: null }).join('\n'), refusal, 'a screenshot');
	assert.deepEqual(checkSection(screens, '###', {}), [], 'an unset repo is no check');
	assert.deepEqual(checkSection(screens, '###', { repo: 'o/r' }), [], 'a matching repo passes');
	const g = good();
	assert.deepEqual(checkSection(g, '###', { repo: null }), [], 'a section with no image has nothing to refuse');
	const chart = g.replace('| Metric |', `${IMG('o/r')}\n\n| Metric |`);
	assert.match(checkSection(chart, '###', { repo: null }).join('\n'), refusal, 'a chart');
	const pair = g.replace('| Metric |', `![Before: the old setup screen](${url('o/r', 'x/old.png')})\n\n![After: the new setup screen](${url('o/r', 'x/new.png')})\n\n| Metric |`);
	assert.match(checkSection(pair, '###', { repo: null }).join('\n'), refusal, 'a Before and After pair');
	assert.deepEqual(checkSection(pair, '###', { repo: 'o/r' }), [], 'and the pair passes with its repo');
	// Both audits read origin: one that is not on GitHub refuses the picture; a missing one leaves the repo unset.
	const here = (origin) => {
		const dir = kitTemp.makeTemp('vorg-');
		assert.equal(spawnSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { encoding: 'utf8' }).status, 0);
		if (origin) assert.equal(spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', origin], { encoding: 'utf8' }).status, 0);
		return dir;
	};
	const run1 = (script, dir, text, ...args) => { fs.writeFileSync(path.join(dir, 'body.md'), text); return spawnSync(process.execPath, [path.resolve(script), path.join(dir, 'body.md'), ...args], { encoding: 'utf8', cwd: dir }); };
	const fold = (text) => text.replace(/### (Design decisions|Verification|Review)\n\n([\s\S]*?)(?=\n### |$)/g, (m, name, inner) => `<details>\n<summary>${name}</summary>\n\n${inner.trimEnd()}\n\n</details>\n`);
	const card = fold(standard());
	const under = card.replace('<details>\n<summary>Design decisions', `${screens}\n<details>\n<summary>Design decisions`);
	assert.match(run1('project/.claude/pr-body-audit.mjs', here('https://gitlab.com/o/r'), under, TITLE).stdout, /FAIL +Visuals[^\n]*origin is not a GitHub repo/);
	assert.doesNotMatch(run1('project/.claude/pr-body-audit.mjs', here('https://github.com/o/r'), under, TITLE).stdout, /FAIL +Visuals/);
	assert.doesNotMatch(run1('project/.claude/pr-body-audit.mjs', here(null), under, TITLE).stdout, /FAIL +Visuals/, 'no origin at all: the repo is unset');
	const notes = `# v1.2.0\n\nOne line.\n\n## Changed\n\n- The setup screen is clearer.\n\n## Upgrading\n\nRun it.\n\nKnown limits: none.\n\n${screens.replace('### Visuals', '## Visuals')}`;
	assert.match(run1('user/skills/release-notes/audit.mjs', here('https://gitlab.com/o/r'), notes, '1.2.0').stdout, refusal);
	assert.equal(run1('user/skills/release-notes/audit.mjs', here('https://github.com/o/r'), notes, '1.2.0').status, 0);
});

// why: guards rule:post-merge-check (R1-F6 and R8-F3: the release audit binds each screenshot to the version's build record as
// the PR audit does, and the release skill's two twins stay byte-identical)
test('U1 R1-F6 the release audit reads docs/builds/<version>.json and binds each screenshot to a record item', () => {
	const PIN = 'a'.repeat(40);
	const SHOT = (id) => `![Screenshot: ${id}: the setup screen shows the new Proof line](https://github.com/o/r/raw/${PIN}/docs/visuals/feat/x/setup.png)`;
	const SENTENCE = 'The setup screen now shows what changed in one picture.';
	const notes = (id) => `# v1.2.0\n\nOne line.\n\n## Changed\n\n- The setup screen is clearer.\n\n## Upgrading\n\nRun it.\n\nKnown limits: none.\n\n## Visuals\n\n${SENTENCE}\n\n${SHOT(id)}\n`;
	const rel = (text, record, version = '1.2.0') => {
		const dir = kitTemp.makeTemp('vrel-');
		fs.writeFileSync(path.join(dir, 'notes.md'), text);
		if (record) { fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true }); fs.writeFileSync(path.join(dir, 'docs', 'builds', '1.2.0.json'), JSON.stringify(record)); }
		return spawnSync(process.execPath, [path.resolve('user/skills/release-notes/audit.mjs'), path.join(dir, 'notes.md'), version], { encoding: 'utf8', cwd: dir });
	};
	const record = (itemIds, ids = ['T1', 'T2']) => ({ items: ids.map((id) => ({ id })), visuals: { itemIds } });
	assert.equal(rel(notes('T1')).status, 0, 'with no record there is nothing to bind to');
	const bound = rel(notes('T1'), record(['T1']));
	assert.equal(bound.status, 0, bound.stdout);
	assert.match(rel(notes('T1'), record(['T2'])).stdout, /visuals\.itemIds names \(T2\)/);
	assert.match(rel(notes('T1'), record(['T1', 'NOPE'])).stdout, /itemIds names NOPE/);
	assert.match(rel(notes('the setup screen with no id'), record(['T1'])).stdout, /alt text starts with the id/);
	assert.equal(rel(notes('T1'), record(['T2']), 'v1.2.0').status, 1, 'a v-prefixed version reads the same record');
	assert.equal(fs.readFileSync(path.resolve('user/skills/release-notes/SKILL.md'), 'utf8'), fs.readFileSync(path.resolve('project/.agents/skills/release-notes/SKILL.md'), 'utf8'), 'the SKILL.md twins are byte-identical');
});

// why: guards rule:post-merge-check (SPOF-20 U1: visuals.mjs uses K214-safe spof20-core browser lookup, respects KIT_BROWSER_BIN, refuses invalid explicit overrides without fallthrough, and keeps twins byte-identical)
// planted: {"invariant":"visuals.mjs uses K214-safe browser lookup with zero silent fallthrough on invalid explicit override and graceful no-browser note"}
test('SPOF-20 visuals.mjs uses K214-safe browser lookup with KIT_BROWSER_BIN, no silent fallthrough, and byte-identical twins', () => {
	assert.equal(
		fs.readFileSync(path.resolve('project/.claude/visuals.mjs'), 'utf8'),
		fs.readFileSync(path.resolve('user/kit-tools/audits/visuals.mjs'), 'utf8'),
		'visuals.mjs twins stay byte-identical',
	);
	const r = repo();
	fs.writeFileSync(path.join(r.dir, 'visuals.json'), JSON.stringify(config(r)));
	fs.writeFileSync(path.join(r.dir, 'body.md'), '## Rules: a body\n');
	// Invalid explicit KIT_BROWSER_BIN (non-browser binary / UNC / missing) must NOT silently fall through to a real browser.
	const badEnv = { ...process.env, KIT_BROWSER_BIN: '\\\\evil.example\\share\\chrome.exe' };
	delete badEnv.VISUALS_BROWSER;
	delete badEnv.CHROME_PATH;
	const res = spawnSync(process.execPath, [SCRIPT, r.base, r.head, '--config', 'visuals.json', '--body', 'body.md', '--out', 'out'], { cwd: r.dir, encoding: 'utf8', env: badEnv });
	assert.equal(res.status, 0, res.stdout + res.stderr);
	assert.equal(fs.existsSync(path.join(r.dir, 'out', 'chart.png')), false, 'invalid explicit KIT_BROWSER_BIN must not render PNG via fallback browser');
	assert.match(res.stdout, /no browser|browser refused|skipped PNG/i, `graceful note printed: ${res.stdout}`);
});

// why: catches release visual uniqueness (--release <ver>, v<ver>{-,/}*.{svg,png}, ban on readme-* and prior visuals by path+SHA-256) in shadow and enforce modes
test('visuals.mjs enforces v<ver> release paths, bans readme-* and prior visual duplicates, and stays byte-identical with its twin', async () => {
	const mod = await import('../project/.claude/visuals.mjs');
	assert.equal(mod.PR_BODY_V4_GATE_MODE, 'shadow', 'visuals.mjs ships in code-constant shadow mode');
	assert.equal(typeof mod.visualUniquenessFaults, 'function', 'exports visualUniquenessFaults');
	assert.equal(
		fs.readFileSync(path.resolve('project/.claude/visuals.mjs'), 'utf8'),
		fs.readFileSync(path.resolve('user/kit-tools/audits/visuals.mjs'), 'utf8'),
		'visuals.mjs twins stay byte-identical',
	);

	// CLI --release 2.3.0 writes to docs/visuals/v2.3.0/chart.svg by default.
	const r = repo();
	fs.writeFileSync(path.join(r.dir, 'visuals.json'), JSON.stringify(config(r)));
	fs.writeFileSync(path.join(r.dir, 'body.md'), '## Rules: a body\n');
	const okRel = spawnSync(process.execPath, [SCRIPT, r.base, r.head, '--config', 'visuals.json', '--body', 'body.md', '--release', '2.3.0'], {
		cwd: r.dir, encoding: 'utf8', env: { ...process.env, VISUALS_BROWSER: 'none' },
	});
	assert.equal(okRel.status, 0, okRel.stdout + okRel.stderr);
	assert.equal(fs.existsSync(path.join(r.dir, 'docs', 'visuals', 'v2.3.0', 'chart.svg')), true, '--release 2.3.0 writes under docs/visuals/v2.3.0/');

	// CLI --release 2.3.0 with --out docs/visuals/readme-bad: observes in shadow, exits 1 with --v4-enforce.
	const badShadow = spawnSync(process.execPath, [SCRIPT, r.base, r.head, '--config', 'visuals.json', '--body', 'body.md', '--release', '2.3.0', '--out', 'docs/visuals/readme-bad'], {
		cwd: r.dir, encoding: 'utf8', env: { ...process.env, VISUALS_BROWSER: 'none' },
	});
	assert.equal(badShadow.status, 0, badShadow.stdout + badShadow.stderr);
	assert.match(`${badShadow.stdout}${badShadow.stderr}`, /SHADOW/i);
	const badEnforce = spawnSync(process.execPath, [SCRIPT, r.base, r.head, '--config', 'visuals.json', '--body', 'body.md', '--release', '2.3.0', '--out', 'docs/visuals/readme-bad', '--v4-enforce'], {
		cwd: r.dir, encoding: 'utf8', env: { ...process.env, VISUALS_BROWSER: 'none' },
	});
	assert.equal(badEnforce.status, 1, `expected exit 1 on non-versioned --out with --release --v4-enforce: ${badEnforce.stdout}`);

	// checkSection pictures mode on 2.3.0 rejects readme-* in enforce mode and records via onShadow in shadow mode.
	const sha40 = 'b'.repeat(40);
	const sec = `### Visuals\n\nWhat to look at: recycled image.\n\n![Chart: old 1 to 2](https://github.com/o/r/raw/${sha40}/docs/visuals/readme-system-loop.svg)\n`;
	const shadowHits = [];
	const sFaults = mod.checkSection(sec, '###', { pictures: true, look: true, version: '2.3.0', v4Mode: 'shadow', onShadow: (f) => shadowHits.push(...f) });
	assert.deepEqual(sFaults, [], 'shadow mode does not return v4 faults as hard faults');
	assert.match(shadowHits.join('\n'), /readme-|v2\.3\.0/i, 'shadow mode reports v4 findings via onShadow');
	const eFaults = mod.checkSection(sec, '###', { pictures: true, look: true, version: '2.3.0', v4Mode: 'enforce' });
	assert.match(eFaults.join('\n'), /readme-|v2\.3\.0/i, 'enforce mode returns v4 faults');
});

