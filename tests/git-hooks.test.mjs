// U4 (build 1, v1.52.0): the PR body audits read a body as GitHub shows it, and the kit's own git hooks match the ones
// the kit installs. Each test reaches the code through a child process, so a missing behaviour fails on an assertion.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();

// The four audit files: the project copies and the kit-tools twins must behave alike.
const AUDITS = [
	'project/.claude/pr-body-audit.mjs',
	'project/.claude/pr-body-audit-lean.mjs',
	'user/kit-tools/audits/pr-body-audit.mjs',
	'user/kit-tools/audits/pr-body-audit-lean.mjs',
];

// why: guard proof: it catches a banned word inside a fenced block on a CRLF body being flagged as prose (U4)
test('a banned word inside a fenced block of a CRLF body is not flagged by any of the four audits', () => {
	const run = (script, body) => {
		const dir = kitTemp.makeTemp('u4-audit-');
		const file = path.join(dir, 'body.md');
		fs.writeFileSync(file, body);
		return spawnSync(process.execPath, [path.resolve(script), file, 'docs: fence case'], { cwd: dir, encoding: 'utf8' });
	};
	const body = ['## Docs: fence case', '', 'Plain framing line.', '', '```', 'the agent runs here', '```', ''].join('\r\n');
	for (const script of AUDITS) {
		const r = run(script, body);
		assert.match(r.stdout, /^PASS {2}no mechanism or AI words/m, `${script}: ${r.stdout}${r.stderr}`);
		assert.match(r.stdout, /^PASS {2}no unclosed code fence/m, `${script}: the closed fence is not an unclosed one: ${r.stdout}`);
	}
});

// why: guard proof: it catches an unclosed code fence passing the audit instead of failing closed (U4)
test('an unclosed fence makes every audit exit 1 with a failing row that names the fence', () => {
	const run = (script, body) => {
		const dir = kitTemp.makeTemp('u4-audit-');
		const file = path.join(dir, 'body.md');
		fs.writeFileSync(file, body);
		return spawnSync(process.execPath, [path.resolve(script), file, 'docs: fence case'], { cwd: dir, encoding: 'utf8' });
	};
	const body = ['## Docs: fence case', '', 'Plain framing line.', '', '```', 'text that never closes', ''].join('\n');
	for (const script of AUDITS) {
		const r = run(script, body);
		assert.equal(r.status, 1, `${script}: exit`);
		assert.match(r.stdout, /^FAIL {2}no unclosed code fence/m, `${script}: a FAIL row names the unclosed fence: ${r.stdout}`);
	}
});

// why: guard proof: it catches a banned word in a [ref]: link definition being flagged as prose the reader sees (U4)
test('a [ref]: definition holding a banned word is not flagged by any of the four audits', () => {
	const run = (script, body) => {
		const dir = kitTemp.makeTemp('u4-audit-');
		const file = path.join(dir, 'body.md');
		fs.writeFileSync(file, body);
		return spawnSync(process.execPath, [path.resolve(script), file, 'docs: ref case'], { cwd: dir, encoding: 'utf8' });
	};
	const body = ['## Docs: ref case', '', 'Plain framing line, see [the guide][g].', '', '[g]: https://example.com/agent "the agent guide"', ''].join('\n');
	for (const script of AUDITS) {
		const r = run(script, body);
		assert.match(r.stdout, /^PASS {2}no mechanism or AI words/m, `${script}: ${r.stdout}${r.stderr}`);
	}
});

// why: guard proof: it catches the fence stripper hiding an indented line that follows text, which is still prose (U4)
test('bypass: a banned word in an indented line after a non-blank line is still flagged, one after a blank line is not', () => {
	const run = (script, body) => {
		const dir = kitTemp.makeTemp('u4-audit-');
		const file = path.join(dir, 'body.md');
		fs.writeFileSync(file, body);
		return spawnSync(process.execPath, [path.resolve(script), file, 'docs: indent case'], { cwd: dir, encoding: 'utf8' });
	};
	// Line 3 is a real indented code block (after a blank line); line 6 continues a paragraph, so it is prose.
	const body = ['## Docs: indent case', '', '    the agent in code', '', 'Some text', '    the agent in prose', ''].join('\n');
	for (const script of AUDITS) {
		const r = run(script, body);
		const row = /^(PASS|FAIL) {2}no mechanism or AI words.*$/m.exec(r.stdout);
		assert.ok(row, `${script}: the row is printed: ${r.stdout}`);
		assert.match(row[0], /@6\b/, `${script}: the paragraph line is flagged: ${row[0]}`);
		assert.doesNotMatch(row[0], /@3\b/, `${script}: the code block line is not: ${row[0]}`);
	}
});

// why: guard proof: it catches the audit giving a different verdict when the same body is run a second time (U4)
test('repeat: two fenced blocks and a prose line run twice on one file give the same verdict, naming only the prose line', () => {
	// Lines 6 and 10 are inside fences; line 13 is prose.
	const body = ['## Docs: repeat case', '', 'Plain framing line.', '', '```', 'the agent runs here', '```', '', '```', 'the builder runs here', '```', '', 'The swarm is plain prose here.', ''].join('\r\n');
	for (const script of AUDITS) {
		const dir = kitTemp.makeTemp('u4-audit-');
		const file = path.join(dir, 'body.md');
		fs.writeFileSync(file, body);
		const go = () => spawnSync(process.execPath, [path.resolve(script), file, 'docs: repeat case'], { cwd: dir, encoding: 'utf8' });
		const a = go();
		const b = go();
		assert.equal(a.status, b.status, `${script}: exit`);
		assert.equal(a.stdout, b.stdout, `${script}: output`);
		const row = /^(PASS|FAIL) {2}no mechanism or AI words.*$/m.exec(a.stdout);
		assert.ok(row, `${script}: the row is printed: ${a.stdout}`);
		assert.match(row[0], /@13\b/, `${script}: the prose line is flagged: ${row[0]}`);
		assert.doesNotMatch(row[0], /@(6|10)\b/, `${script}: a fenced line is not: ${row[0]}`);
	}
});

// why: guard proof: it catches an unreadable next.jsonl letting "Accepted risks: none" pass instead of failing closed and logged (U4)
test('fail-closed: an unreadable docs/builds next.jsonl makes every audit exit 1 and name the file', () => {
	const run = (script, readable) => {
		const dir = kitTemp.makeTemp('u4-audit-');
		fs.writeFileSync(path.join(dir, 'VERSION'), '9.9.9\n');
		if (readable) {
			fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
			fs.writeFileSync(path.join(dir, 'docs', 'builds', '9.9.9.next.jsonl'), '');
		} else {
			// A folder where the file belongs cannot be read as a file.
			fs.mkdirSync(path.join(dir, 'docs', 'builds', '9.9.9.next.jsonl'), { recursive: true });
		}
		const file = path.join(dir, 'body.md');
		fs.writeFileSync(file, ['## Docs: risk case', '', 'Plain framing line.', '', '**Accepted risks:** none', 'every finding above low fixed', ''].join('\n'));
		return spawnSync(process.execPath, [path.resolve(script), file, 'docs: risk case'], { cwd: dir, encoding: 'utf8' });
	};
	for (const script of AUDITS) {
		const r = run(script);
		assert.equal(r.status, 1, `${script}: exit`);
		assert.match(r.stdout, /^FAIL .*next\.jsonl/m, `${script}: a failing row names the file: ${r.stdout}${r.stderr}`);
		// Control: a readable file with no open finding is not named at all.
		const ok = run(script, true);
		assert.doesNotMatch(ok.stdout + ok.stderr, /next\.jsonl/, `${script}: a readable file is not a failure: ${ok.stdout}${ok.stderr}`);
	}
});

// why: guard proof: it catches the kit's own pre-push passing KIT_OWNER_PUSH with no session and no terminal to confirm on (U4)
test('.githooks pre-push with KIT_OWNER_PUSH=1, no session id and no tty refuses and asks for the owner terminal', () => {
	const bash = () => {
		if (process.platform !== 'win32') return 'bash';
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	};
	const dir = kitTemp.makeTemp('u4-clone-');
	const clone = path.join(dir, 'clone');
	const cloned = spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' });
	assert.equal(cloned.status, 0, cloned.stderr);
	// The remote is a local bare repo that already holds the clone's history, and the pushed commit changes no test, so
	// the test-change hold stays out of the way and only the owner confirmation is judged.
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: clone, encoding: 'utf8' });
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/feature').status, 0);
	const old = git('rev-parse', 'HEAD').stdout.trim();
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'docs: empty').status, 0);
	const head = git('rev-parse', 'HEAD').stdout.trim();
	const env = { ...process.env, KIT_OWNER_PUSH: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED']) delete env[k];
	const ref = `refs/heads/feature ${head} refs/heads/feature ${old}\n`;
	const r = spawnSync(bash(), ['.githooks/pre-push', 'origin', remote], { cwd: clone, encoding: 'utf8', env, input: ref, timeout: 60000, detached: true });
	assert.notEqual(r.status, null, `the hook finished: ${r.error ? r.error.message : r.signal}`);
	assert.notEqual(r.status, 0, `the push must not pass: ${r.stdout}${r.stderr}`);
	// pin: 3 the refusal text is the shared owner-terminal block, frozen across the kit's hooks
	assert.match(r.stderr, /type the ref's name at their own terminal/, `the refusal asks for the owner's terminal: ${r.stderr}`);
});

// why: guards rule:outward-acts (all six hooks stay executable and the kit pre-push keeps the owner-terminal block) (U4)
test('all six hooks are mode 100755 and the kit pre-push carries the shared owner-terminal block in a fresh clone', () => {
	const dir = kitTemp.makeTemp('u4-clone-');
	const clone = path.join(dir, 'clone');
	const cloned = spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' });
	assert.equal(cloned.status, 0, cloned.stderr);
	const staged = spawnSync('git', ['ls-files', '-s', '.githooks', 'project/.githooks'], { cwd: clone, encoding: 'utf8' }).stdout;
	const modes = Object.fromEntries(staged.split('\n').filter(Boolean).map((l) => [l.split('\t')[1], l.split(' ')[0]]));
	for (const name of ['commit-msg', 'pre-commit', 'pre-push']) {
		for (const base of ['.githooks', 'project/.githooks']) {
			assert.equal(modes[`${base}/${name}`], '100755', `${base}/${name} mode`);
		}
	}
	// The kit's pre-push carries gates of its own, so only the owner-terminal block (project pre-push, KIT_OWNER_PUSH=1
	// with no session id asks on /dev/tty and refuses when none) is shared, line for line.
	const lines = (rel) => fs.readFileSync(path.join(clone, rel), 'utf8').split(/\r?\n/).map((l) => l.trim());
	const kit = lines('.githooks/pre-push');
	const shipped = lines('project/.githooks/pre-push');
	for (const line of ['if [ -z "$CLAUDE_CODE_SESSION_ID" ]; then', 'if ! (exec 3<>/dev/tty) 2>/dev/null; then', 'IFS= read -r typed <&3 || typed=""']) {
		assert.ok(shipped.includes(line), `project/.githooks/pre-push holds: ${line}`);
		assert.ok(kit.includes(line), `.githooks/pre-push holds: ${line}`);
	}
});

// why: guard proof: it catches an entity-encoded fence, indent or ref hiding a banned word GitHub shows as prose (U4)
// planted: {"file":"project/.claude/pr-body-audit.mjs","was":"shownLines(written.split('\\n'))","to":"shownLines(body.split('\\n'))"}
test('an entity-encoded fence, indent or ref does not hide a banned word', () => {
	const bodies = {
		fence: ['## Docs: entity case', '', 'Plain framing line.', '', '&#96;&#96;&#96;', 'the agent did this', '&#96;&#96;&#96;', ''],
		indent: ['## Docs: entity case', '', 'Plain framing line.', '', '&#32;&#32;&#32;&#32;the agent did this', ''],
		ref: ['## Docs: entity case', '', 'Plain framing line.', '', '&#91;a&#93;: the agent did this', ''],
	};
	for (const script of AUDITS) {
		for (const [kind, lines] of Object.entries(bodies)) {
			const dir = kitTemp.makeTemp('u4-audit-');
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, lines.join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: entity case'], { cwd: dir, encoding: 'utf8' });
			assert.match(r.stdout, /^FAIL {2}no mechanism or AI words/m, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches a footnote or an interrupting [a]: line being hidden as a link definition, while a real one stays hidden (U4)
test('a footnote and a [a]: line right after text are shown as prose, a [a]: after a blank line is not', () => {
	const bodies = [
		[['## Docs: ref case', '', 'A line.[^1]', '', '[^1]: the agent did this', ''], /^FAIL {2}no mechanism or AI words/m, 'footnote'],
		[['## Docs: ref case', '', 'A line of text', '[a]: the agent did this', ''], /^FAIL {2}no mechanism or AI words/m, 'no blank before'],
		[['## Docs: ref case', '', 'A line of text', '', '[a]: https://example.com/the-agent "the agent"', ''], /^PASS {2}no mechanism or AI words/m, 'control: blank before'],
	];
	for (const script of AUDITS) {
		for (const [lines, want, kind] of bodies) {
			const dir = kitTemp.makeTemp('u4-audit-');
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, lines.join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: ref case'], { cwd: dir, encoding: 'utf8' });
			assert.match(r.stdout, want, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches a closing row that is itself open, or a junk closer such as "fixed a", settling a real high finding (U4)
test('next.jsonl: a real closing row closes the finding, a junk closer closes nothing', () => {
	const cases = [
		[['{"text":"high: a real flaw in guard","at":"x"}', '{"text":"fixed: high: a real flaw in guard","at":"y"}'], false, 'closed by its own text'],
		[['{"text":"high: a real flaw in guard"}', '{"text":"fixed a"}'], true, 'junk closer "fixed a"'],
		[['{"text":"high: a real flaw in guard"}', '{"text":"closed:"}'], true, 'empty closer "closed:"'],
	];
	for (const script of AUDITS) {
		for (const [rows, stillOpen, kind] of cases) {
			const dir = kitTemp.makeTemp('u4-audit-');
			fs.writeFileSync(path.join(dir, 'VERSION'), '9.9.9\n');
			fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
			fs.writeFileSync(path.join(dir, 'docs', 'builds', '9.9.9.next.jsonl'), `${rows.join('\n')}\n`);
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, ['## Docs: risk case', '', 'Plain framing line.', '', '**Accepted risks:** none', ''].join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: risk case'], { cwd: dir, encoding: 'utf8' });
			const open = /^FAIL .*no open above-low finding/m.test(r.stdout);
			assert.equal(open, stillOpen, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches an entity-encoded or code-span comment opener dropping the rest of the page before the O1 check (sweep S7F1)
test('an &lt;!-- or a code span holding <!-- in prose hides nothing, a real comment still hides its text', () => {
	const open = '{"text":"high: a real flaw in guard"}\n';
	const cases = [
		[['Plain framing line.', '', 'See &lt;!-- here for the marker.', '', '**Accepted risks:** none', ''], true, 'entity opener'],
		[['Plain framing line.', '', 'The marker `<!--` is plain text.', '', '**Accepted risks:** none', ''], true, 'code span opener'],
		[['Plain framing line.', '', '<!-- **Accepted risks:** none -->', ''], false, 'control: a real comment hides the claim'],
		[['Plain framing line.', '', '<!--', '**Accepted risks:** none', ''], false, 'control: an unclosed real comment hides the claim'],
	];
	for (const script of AUDITS) {
		for (const [lines, flagged, kind] of cases) {
			const dir = kitTemp.makeTemp('u4-audit-');
			fs.writeFileSync(path.join(dir, 'VERSION'), '9.9.9\n');
			fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
			fs.writeFileSync(path.join(dir, 'docs', 'builds', '9.9.9.next.jsonl'), open);
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, ['## Docs: comment case', ...lines].join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: comment case'], { cwd: dir, encoding: 'utf8' });
			assert.equal(/^FAIL .*no open above-low finding/m.test(r.stdout), flagged, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches emphasis or a plain wording of a no-risk claim slipping past the open-finding check (sweep S7F2)
test('a no-risk claim in emphasis, italics or other words is held to the open finding list', () => {
	const open = '{"text":"high: a real flaw in guard"}\n';
	const cases = [
		[['**Accepted risks:** **none**'], true, 'bold none'],
		[['**Accepted risks:** _none_'], true, 'italic none'],
		[['**Accepted risks:** nothing'], true, 'nothing'],
		[['Every finding above low is fixed.'], true, 'is fixed'],
		[['**Accepted risks:** see the deferred list'], false, 'control: no claim'],
	];
	for (const script of AUDITS) {
		for (const [lines, flagged, kind] of cases) {
			const dir = kitTemp.makeTemp('u4-audit-');
			fs.writeFileSync(path.join(dir, 'VERSION'), '9.9.9\n');
			fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
			fs.writeFileSync(path.join(dir, 'docs', 'builds', '9.9.9.next.jsonl'), open);
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, ['## Docs: risk case', '', 'Plain framing line.', '', ...lines, ''].join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: risk case'], { cwd: dir, encoding: 'utf8' });
			assert.equal(/^FAIL .*no open above-low finding/m.test(r.stdout), flagged, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches a [note]: line with trailing words being blanked as a definition though the page shows it as prose (sweep S7F3)
test('a [note]: line with words after its destination is prose, a whole-line definition stays hidden', () => {
	const cases = [
		[['[note]: x Claude wrote this', ''], /^FAIL {2}no mechanism or AI words/m, 'trailing words'],
		[['[note]: https://example.com/agent "the agent guide"', ''], /^PASS {2}no mechanism or AI words/m, 'control: valid definition'],
	];
	for (const script of AUDITS) {
		for (const [lines, want, kind] of cases) {
			const dir = kitTemp.makeTemp('u4-audit-');
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, ['## Docs: ref case', '', 'Plain framing line.', '', ...lines].join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: ref case'], { cwd: dir, encoding: 'utf8' });
			assert.match(r.stdout, want, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches a fence opener inside an HTML comment pairing with a real fence and hiding the prose between (sweep S7F5)
test('a fence marker inside an HTML comment opens nothing, so prose after the comment is still checked', () => {
	// Lines 3-5 are the comment; line 6 is prose; lines 7-9 are a real fenced block.
	const body = ['## Docs: comment fence', '', '<!--', '```', '-->', 'the agent is prose here', '```', 'code line', '```', ''].join('\n');
	for (const script of AUDITS) {
		const dir = kitTemp.makeTemp('u4-audit-');
		const file = path.join(dir, 'body.md');
		fs.writeFileSync(file, body);
		const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: comment fence'], { cwd: dir, encoding: 'utf8' });
		const row = /^(PASS|FAIL) {2}no mechanism or AI words.*$/m.exec(r.stdout);
		assert.ok(row, `${script}: the row is printed: ${r.stdout}`);
		assert.match(row[0], /^FAIL.*@6\b/, `${script}: the prose line is flagged: ${row[0]}`);
		assert.match(r.stdout, /^PASS {2}no unclosed code fence/m, `${script}: the real fence pair closes: ${r.stdout}`);
	}
});

// why: guard proof: it catches an inline unclosed <!-- carrying comment state over a blank line and switching fence checks off (sweep SF-C1)
test('an inline <!-- that never closes in its paragraph is text, a line-start <!-- block still hides its content', () => {
	const cases = [
		[['Para <!-- open', '', '```', '-->', '```', 'Claude wrote this', '```', ''], /^FAIL {2}no mechanism or AI words/m, /^FAIL {2}no unclosed code fence/m, 'inline opener'],
		[['<!--', '```', '-->', ''], /^PASS {2}no mechanism or AI words/m, /^PASS {2}no unclosed code fence/m, 'control: a line-start block hides its fence marker'],
	];
	for (const script of AUDITS) {
		for (const [lines, wantWords, wantFence, kind] of cases) {
			const dir = kitTemp.makeTemp('u4-audit-');
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, ['## Docs: comment case', '', ...lines].join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: comment case'], { cwd: dir, encoding: 'utf8' });
			assert.match(r.stdout, wantWords, `${script} ${kind}: ${r.stdout}${r.stderr}`);
			assert.match(r.stdout, wantFence, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches a code span running over a soft break or an inline <!-- text hiding the no-risk claim (sweep SF-C2)
test('a code span across lines and an unclosed inline <!-- hide nothing from the open-finding check', () => {
	const open = '{"text":"high: a real flaw in guard"}\n';
	const cases = [
		[['Text `start', '<!-- end` and more.', '', '**Accepted risks:** none', ''], true, 'span over a soft break'],
		[['Use the <!-- marker here.', '', '**Accepted risks:** none', ''], true, 'inline opener'],
		[['<!-- **Accepted risks:** none -->', ''], false, 'control: a real comment hides the claim'],
	];
	for (const script of AUDITS) {
		for (const [lines, flagged, kind] of cases) {
			const dir = kitTemp.makeTemp('u4-audit-');
			fs.writeFileSync(path.join(dir, 'VERSION'), '9.9.9\n');
			fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
			fs.writeFileSync(path.join(dir, 'docs', 'builds', '9.9.9.next.jsonl'), open);
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, ['## Docs: span case', '', 'Plain framing line.', '', ...lines].join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: span case'], { cwd: dir, encoding: 'utf8' });
			assert.equal(/^FAIL .*no open above-low finding/m.test(r.stdout), flagged, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches a no-risk claim split by a soft break or wrapped in an inline tag slipping past the open-finding check (sweep SF-C3)
test('a no-risk claim over a soft break or inside an inline tag is held, the one-line claim keeps its row', () => {
	const open = '{"text":"high: a real flaw in guard"}\n';
	const cases = [
		[['**Accepted**', '**risks:** none'], true, 'bold words across a soft break'],
		[['Every finding above', 'low is fixed.'], true, 'plain wording across a soft break'],
		[['**Accepted risks:** <b>none</b>'], true, 'inline tag around none'],
		[['**Accepted risks:** none'], true, 'control: one-line claim'],
	];
	for (const script of AUDITS) {
		for (const [lines, flagged, kind] of cases) {
			const dir = kitTemp.makeTemp('u4-audit-');
			fs.writeFileSync(path.join(dir, 'VERSION'), '9.9.9\n');
			fs.mkdirSync(path.join(dir, 'docs', 'builds'), { recursive: true });
			fs.writeFileSync(path.join(dir, 'docs', 'builds', '9.9.9.next.jsonl'), open);
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, ['## Docs: risk case', '', 'Plain framing line.', '', ...lines, ''].join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: risk case'], { cwd: dir, encoding: 'utf8' });
			assert.equal(/^FAIL .*no open above-low finding/m.test(r.stdout), flagged, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: it catches a ref destination starting with < or holding unbalanced parens being blanked as a valid definition (sweep SF-C4)
test('a [ref]: line whose bare destination starts with < or has unbalanced parens is prose, a valid definition stays hidden', () => {
	const cases = [
		[['[Claude wrote this]: <x', ''], /^FAIL {2}no mechanism or AI words/m, 'destination starts with <'],
		[['[Claude wrote this]: x(', ''], /^FAIL {2}no mechanism or AI words/m, 'unbalanced paren'],
		[['[Claude wrote this]: https://x', ''], /^PASS {2}no mechanism or AI words/m, 'control: valid definition with an AI label'],
		[['[a]: https://x', ''], /^PASS {2}no mechanism or AI words/m, 'control: plain valid definition'],
	];
	for (const script of AUDITS) {
		for (const [lines, want, kind] of cases) {
			const dir = kitTemp.makeTemp('u4-audit-');
			const file = path.join(dir, 'body.md');
			fs.writeFileSync(file, ['## Docs: ref case', '', 'Plain framing line.', '', ...lines].join('\n'));
			const r = spawnSync(process.execPath, [path.resolve(script), file, 'docs: ref case'], { cwd: dir, encoding: 'utf8' });
			assert.match(r.stdout, want, `${script} ${kind}: ${r.stdout}${r.stderr}`);
		}
	}
});

// why: guard proof: K440 project/.githooks/pre-push relaxes feature-branch test-change hold per K439 and binds retest push yes strictly to held list (U6 B4-5)
test('K440 project/.githooks/pre-push relaxes feature-branch test-change hold per K439 and binds retest push yes strictly to held list', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('u6-hook-');
	const clone = path.join(dir, 'clone');
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: clone, encoding: 'utf8' });
	// Disable M4b HMAC parity in this temp clone's base config (testing K440 feature-branch test-change hold, not M4b custody).
	const cloneCfgPath = path.join(clone, 'kit.config.json');
	const cloneCfg = JSON.parse(fs.readFileSync(cloneCfgPath, 'utf8'));
	cloneCfg.ciFixGates = 'off';
	fs.writeFileSync(cloneCfgPath, `${JSON.stringify(cloneCfg, null, 2)}\n`);
	assert.equal(git('add', 'kit.config.json').status, 0);
	assert.equal(git('commit', '--quiet', '-m', 'chore: disable m4b in temp clone').status, 0);
	// The remote holds main (its default) and feat/x, so a push to feat/x is judged as a feature-branch push.
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/main').status, 0);
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/feat/x').status, 0);
	const old = git('rev-parse', 'HEAD').stdout.trim();
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	const hook = (rel, input, extra = {}) => spawnSync(bash, [rel, 'origin', remote], { cwd: clone, encoding: 'utf8', input, timeout: 60000, env: { ...env, ...extra } });
	// K439: CI's test-integrity judges a feature-branch test change, so the hook lets that push through.
	fs.appendFileSync(path.join(clone, 'tests', 'ci-shape.test.mjs'), '// an edit to an existing test file\n');
	assert.equal(git('add', '-A').status, 0);
	assert.equal(git('commit', '--quiet', '-m', 'test: edit an existing test').status, 0);
	const head = git('rev-parse', 'HEAD').stdout.trim();
	const relaxed = hook('project/.githooks/pre-push', `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`);
	assert.doesNotMatch(relaxed.stderr, /holds a test change/, `a feature-branch test change is not held by the hook: ${relaxed.stderr}`);
	assert.equal(relaxed.status, 0, `the feature-branch push passes: ${relaxed.stdout}${relaxed.stderr}`);
	// K440: a tag push holding a retest: commit is held, and its yes is asked once per pushed ref, at most 10 minutes old.
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'retest: loosen nothing').status, 0);
	const tip = git('rev-parse', 'HEAD').stdout.trim();
	const tag = `refs/tags/v1 ${tip} refs/tags/v1 ${'0'.repeat(40)}\n`;
	const stub = ['const fs = require("node:fs");', 'fs.appendFileSync(process.env.YES_LOG, process.argv.slice(2).join(" ") + "\\n");', 'process.exit(Number(process.argv[2] === "--push-check" ? process.env.YES_CHECK_RC || 1 : process.env.YES_PUSH_RC || 0));', ''].join('\n');
	fs.writeFileSync(path.join(clone, 'project', '.claude', 'owner-yes.cjs'), stub);
	const log = path.join(dir, 'yes.log');
	const asked = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
	const yes = hook('project/.githooks/pre-push', tag, { CLAUDE_CODE_SESSION_ID: 'u6-session', KIT_PUSH_APPROVED: '1', YES_LOG: log });
	const pushes = asked().filter((l) => l.startsWith('--push '));
	assert.ok(pushes.length > 0, `the held tag push asks the owner's yes: ${asked().join(' | ')}`);
	assert.ok(pushes.every((l) => /^--push refs\/tags\/v1 +\S+ origin 10$/.test(l)), `each yes names a held ref and is at most 10 minutes old: ${pushes.join(' | ')}`);
	assert.equal(yes.status, 0, `a fresh yes lets the held push go: ${yes.stdout}${yes.stderr}`);
	fs.rmSync(log);
	const refused = hook('project/.githooks/pre-push', tag, { CLAUDE_CODE_SESSION_ID: 'u6-session', KIT_PUSH_APPROVED: '1', YES_LOG: log, YES_PUSH_RC: '1' });
	assert.notEqual(refused.status, 0, 'no fresh yes: the held push is refused');
	assert.match(refused.stderr, /retest: loosen nothing/, `the refusal names the held list: ${refused.stderr}`);
	assert.ok(!asked().some((l) => l.startsWith('--push-spend')), 'a refused push spends no grant');
});

// why: guard proof: .githooks/pre-push and project/.githooks/pre-push refuse malformed ref lines and use POSIX dash-safe set -f and explicit check_rc capture (U6 B4-5)
test('.githooks/pre-push and project/.githooks/pre-push refuse malformed ref lines and use POSIX dash-safe set -f and explicit check_rc capture', () => {
	const HOOKS = ['.githooks/pre-push', 'project/.githooks/pre-push'];
	for (const rel of HOOKS) {
		const text = fs.readFileSync(path.resolve(rel), 'utf8');
		assert.match(text, /^\s*set -f\b/m, `${rel}: set -f stops a ref name from being globbed`);
		assert.doesNotMatch(text, /pipefail/, `${rel}: pipefail is a bashism dash does not have`);
		assert.match(text, /check_rc=\$\?/, `${rel}: the push-check exit is captured explicitly`);
		assert.doesNotMatch(text, /--push-check[^\n]*\|\|\s*grant_ids=/, `${rel}: a failing push-check is not turned into no grant on the same line`);
		assert.doesNotMatch(text, /\|\s*sort -u/, `${rel}: no pipe hides the push-check exit`);
	}
	assert.doesNotMatch(fs.readFileSync(path.resolve('project/.githooks/pre-push'), 'utf8'), /awk '\{print \$3\}'/, 'the branch-name loop reads the ref lines with while read');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('u6-hook-');
	const clone = path.join(dir, 'clone');
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: clone, encoding: 'utf8' });
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/main').status, 0);
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/feat/x').status, 0);
	const old = git('rev-parse', 'HEAD').stdout.trim();
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'docs: empty').status, 0);
	const head = git('rev-parse', 'HEAD').stdout.trim();
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	const hook = (rel, input) => spawnSync(bash, [rel, 'origin', remote], { cwd: clone, encoding: 'utf8', input, timeout: 60000, env });
	for (const rel of HOOKS) {
		for (const [kind, line] of [
			['one field', 'refs/heads/feat/x\n'],
			['three fields', `refs/heads/feat/x ${head} refs/heads/feat/x\n`],
			['five fields', `refs/heads/feat/x ${head} refs/heads/feat/x ${old} extra\n`],
		]) {
			const r = hook(rel, line);
			assert.notEqual(r.status, 0, `${rel}: ${kind} is refused: ${r.stdout}${r.stderr}`);
			assert.match(r.stderr, /malformed ref line/i, `${rel}: ${kind}: the refusal names the line: ${r.stderr}`);
		}
		const ok = hook(rel, `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`);
		assert.equal(ok.status, 0, `${rel}: control: a well-formed feature-branch line passes: ${ok.stdout}${ok.stderr}`);
	}
});

// why: guard proof: .githooks/pre-push guards awk on kit-merge-gate.log so missing or failing awk never exits 0 silently (U6 B4-5)
test('.githooks/pre-push guards awk on kit-merge-gate.log so missing or failing awk never exits 0 silently', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('u6-hook-');
	const clone = path.join(dir, 'clone');
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: clone, encoding: 'utf8' });
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/main').status, 0);
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/feat/x').status, 0);
	const old = git('rev-parse', 'HEAD').stdout.trim();
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'docs: empty').status, 0);
	const head = git('rev-parse', 'HEAD').stdout.trim();
	const line = `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`;
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	const gatelog = path.join(clone, '.git', 'kit-merge-gate.log');
	fs.writeFileSync(gatelog, `t ARMED refs/pull/9 ${'a'.repeat(40)}\n`);
	// An awk that fails (3) or is not found (127): bash reads BASH_ENV first, and a function beats any awk on PATH, so
	// the gate log cannot be read however the machine lays out its tools.
	for (const rc of [3, 127]) {
		const fn = path.join(dir, `awk-${rc}.sh`);
		fs.writeFileSync(fn, `awk() { return ${rc}; }\n`);
		const r = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: clone, encoding: 'utf8', input: line, timeout: 60000, env: { ...env, BASH_ENV: fn.replace(/\\/g, '/') } });
		assert.notEqual(r.status, 0, `awk exiting ${rc} on a present gate log must not pass the push: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /awk/i, `awk exiting ${rc}: the refusal names awk: ${r.stderr}`);
	}
	// Controls: the real awk reads the log, so a head armed at the remote's sha is held and an unarmed log lets the push go.
	fs.rmSync(path.join(clone, '.git', 'kit-hook-snag.json'), { force: true });
	const unarmed = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: clone, encoding: 'utf8', input: line, timeout: 60000, env });
	assert.equal(unarmed.status, 0, `control: an unarmed gate log passes: ${unarmed.stdout}${unarmed.stderr}`);
	fs.writeFileSync(gatelog, `t ARMED refs/pull/9 ${old}\n`);
	const armed = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: clone, encoding: 'utf8', input: line, timeout: 60000, env });
	assert.notEqual(armed.status, 0, 'control: an armed head is held');
	assert.match(armed.stderr, /PR 9 is armed/, `control: ${armed.stderr}`);
});

// why: catches bypass: multiline backslash shell or-true in workflow policy step and malformed pre-push ref line are still refused (U6 B4-5)
test('bypass: multiline backslash shell or-true in workflow policy step and malformed pre-push ref line are still refused', async () => {
	assert.match(fs.readFileSync(path.resolve('project/.claude/ci-shape.mjs'), 'utf8'), /export\s+(?:async\s+)?function\s+policyShapeOf\b/, 'ci-shape.mjs exports policyShapeOf');
	const shape = await import(new URL('../project/.claude/ci-shape.mjs', import.meta.url).href);
	assert.equal(typeof shape.policyShapeOf, 'function', 'policyShapeOf is a function');
	const SHA = '0123456789abcdef0123456789abcdef01234567';
	const withStep = (cmd) => `name: CI\njobs:\n  policy:\n    uses: example-org/kit/.github/workflows/kit-policy.yml@${SHA}\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          ${cmd}\n`;
	for (const [kind, cmd] of [
		['no space before the backslash', 'node .claude/name-check.mjs branch x ||\\\n            true'],
		['a CRLF line ending', 'node .claude/name-check.mjs branch x || \\\r\n            true'],
		['two continuation lines', 'node .claude/test-integrity.mjs main || \\\n            \\\n            true'],
	]) {
		const gaps = shape.policyShapeOf(withStep(cmd)).gaps;
		assert.ok(gaps.some((g) => g.startsWith('policy swallow:')), `${kind}: the or-true is still a policy swallow gap: ${JSON.stringify(gaps)}`);
	}
	assert.deepEqual(shape.policyShapeOf(withStep('node .claude/name-check.mjs branch x || exit 1')).gaps, [], 'control: a step that fails on error has no gap');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('u6-hook-');
	const clone = path.join(dir, 'clone');
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: clone, encoding: 'utf8' });
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/main').status, 0);
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/feat/x').status, 0);
	const old = git('rev-parse', 'HEAD').stdout.trim();
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'docs: empty').status, 0);
	const head = git('rev-parse', 'HEAD').stdout.trim();
	const good = `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`;
	// A yes that approves everything: a malformed line still must not reach it, and no grant may be spent.
	const stub = ['const fs = require("node:fs");', 'fs.appendFileSync(process.env.YES_LOG, process.argv.slice(2).join(" ") + "\\n");', 'process.exit(Number(process.argv[2] === "--push-check" ? process.env.YES_CHECK_RC || 1 : process.env.YES_PUSH_RC || 0));', ''].join('\n');
	fs.writeFileSync(path.join(clone, 'project', '.claude', 'owner-yes.cjs'), stub);
	const log = path.join(dir, 'yes.log');
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1', CLAUDE_CODE_SESSION_ID: 'u6-session', KIT_PUSH_APPROVED: '1', YES_LOG: log };
	for (const k of ['ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_OWNER_PUSH']) delete env[k];
	for (const rel of ['.githooks/pre-push', 'project/.githooks/pre-push']) {
		for (const [kind, bad] of [
			['a non-hex sha after a good line', `refs/heads/feat/x ${'z'.repeat(40)} refs/heads/feat/x ${old}\n`],
			['a missing remote sha after a good line', `refs/heads/feat/x ${head} refs/heads/feat/x\n`],
			['a fifth field after a good line', `refs/heads/feat/x ${head} refs/heads/feat/x ${old} extra\n`],
		]) {
			if (fs.existsSync(log)) fs.rmSync(log);
			const r = spawnSync(bash, [rel, 'origin', remote], { cwd: clone, encoding: 'utf8', input: `${good}${bad}`, timeout: 60000, env });
			assert.notEqual(r.status, 0, `${rel}: ${kind} is refused whole: ${r.stdout}${r.stderr}`);
			assert.match(r.stderr, /malformed ref line/i, `${rel}: ${kind}: ${r.stderr}`);
			const spent = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('--push-spend')) : [];
			assert.deepEqual(spent, [], `${rel}: ${kind}: no grant is spent`);
		}
	}
});

// why: catches fail-closed: failing owner-yes push-check exit > 1 or unreadable closeout file refuses and is logged (U6 B4-5)
test('fail-closed: failing owner-yes push-check exit > 1 or unreadable closeout file refuses and is logged', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('u6-hook-');
	const clone = path.join(dir, 'clone');
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: clone, encoding: 'utf8' });
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/main').status, 0);
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/feat/x').status, 0);
	const old = git('rev-parse', 'HEAD').stdout.trim();
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'docs: empty').status, 0);
	const head = git('rev-parse', 'HEAD').stdout.trim();
	const line = `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`;
	const stub = ['const fs = require("node:fs");', 'fs.appendFileSync(process.env.YES_LOG, process.argv.slice(2).join(" ") + "\\n");', 'process.exit(Number(process.argv[2] === "--push-check" ? process.env.YES_CHECK_RC || 1 : process.env.YES_PUSH_RC || 0));', ''].join('\n');
	fs.writeFileSync(path.join(clone, 'project', '.claude', 'owner-yes.cjs'), stub);
	const logFile = path.join(clone, '.git', 'kit-guard-open.log');
	const logged = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1', CLAUDE_CODE_SESSION_ID: 'u6-session', YES_LOG: path.join(dir, 'yes.log') };
	for (const k of ['ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	for (const rel of ['.githooks/pre-push', 'project/.githooks/pre-push']) {
		for (const rc of ['2', '3']) {
			const before = logged().length;
			const r = spawnSync(bash, [rel, 'origin', remote], { cwd: clone, encoding: 'utf8', input: line, timeout: 60000, env: { ...env, YES_CHECK_RC: rc } });
			assert.notEqual(r.status, 0, `${rel}: a push-check exiting ${rc} refuses the push: ${r.stdout}${r.stderr}`);
			assert.match(r.stderr, /push-check/, `${rel}: the refusal names the push-check: ${r.stderr}`);
			const added = logged().slice(before);
			assert.ok(added.some((e) => e.hook === 'pre-push' && /push-check/.test(e.cause) && typeof e.at === 'string'), `${rel}: the failure is logged to kit-guard-open.log: ${JSON.stringify(added)}`);
		}
		fs.rmSync(path.join(clone, '.git', 'kit-hook-snag.json'), { force: true });
		const none = spawnSync(bash, [rel, 'origin', remote], { cwd: clone, encoding: 'utf8', input: line, timeout: 60000, env: { ...env, YES_CHECK_RC: '1' } });
		assert.equal(none.status, 0, `${rel}: control: a push-check exiting 1 means no grant and the feature-branch push goes: ${none.stdout}${none.stderr}`);
	}
	// The closeout half: a closeout file that cannot be read is a refusal (exit 1) and a line in the same log.
	const root = kitTemp.makeTemp('u6-closeout-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: root, encoding: 'utf8' }).status, 0);
	fs.writeFileSync(path.join(root, 'VERSION'), '1.2.0\n');
	fs.mkdirSync(path.join(root, 'docs', 'builds', '1.2.0.closeout.json'), { recursive: true });
	fs.writeFileSync(path.join(root, 'docs', 'builds', '1.2.0.json'), `${JSON.stringify({ version: '1.2.0', sweep: { commit: '0'.repeat(40) } })}\n`);
	const co = spawnSync(process.execPath, [path.resolve('user/kit-tools/closeout.mjs'), 'check', '--root', root], { cwd: root, encoding: 'utf8' });
	assert.equal(co.status, 1, `an unreadable closeout file refuses: ${co.stdout}${co.stderr}`);
	assert.match(co.stderr, /cannot read docs\/builds\/1\.2\.0\.closeout\.json/, `the refusal names the file: ${co.stderr}`);
	const rows = fs.readFileSync(path.join(root, '.git', 'kit-guard-open.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	assert.ok(rows.some((e) => e.hook === 'closeout' && /closeout\.json/.test(e.cause)), `the refusal is logged: ${JSON.stringify(rows)}`);
});

// why: guard proof: project pre-push relaxes feature branches only when remote default commit has test integrity and templates fail closed
test('project pre-push relaxes feature branches only when remote default commit has test integrity and templates fail closed when missing', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	const gitIn = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
	const must = (r, what) => {
		assert.equal(r.status, 0, `${what}: ${r.stdout}${r.stderr}`);
		return r.stdout.trim();
	};
	// (a) Each template's test-integrity step pins git's replace objects off and fails closed when no script is there.
	for (const stack of ['node', 'python']) {
		const lines = fs.readFileSync(path.resolve(`project/_Templates/ci-${stack}.yml`), 'utf8').replace(/\r\n?/g, '\n').split('\n');
		const at = lines.findIndex((l) => /^\s*- name: Check test-integrity\s*$/.test(l));
		assert.ok(at >= 0, `${stack}: a Check test-integrity step`);
		const indent = lines[at].search(/\S/);
		let end = at + 1;
		while (end < lines.length && (lines[end].trim() === '' || lines[end].search(/\S/) > indent)) end++;
		const step = lines.slice(at, end);
		assert.ok(step.some((l) => /^\s*GIT_NO_REPLACE_OBJECTS:\s*'1'\s*$/.test(l)), `${stack}: the step sets GIT_NO_REPLACE_OBJECTS: '1'`);
		const runAt = step.findIndex((l) => /^\s*run: \|\s*$/.test(l));
		assert.ok(runAt >= 0, `${stack}: the step has a run block`);
		const runIndent = step[runAt].search(/\S/);
		const script = step.slice(runAt + 1).map((l) => l.slice(runIndent + 2)).join('\n');
		const dir = kitTemp.makeTemp('u6-step-');
		const repo = path.join(dir, 'repo');
		fs.mkdirSync(repo);
		must(gitIn(repo, 'init', '-q', '-b', 'main'), 'init');
		fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
		must(gitIn(repo, 'add', '-A'), 'add');
		must(gitIn(repo, 'commit', '-q', '-m', 'feat: base'), 'base');
		const base = must(gitIn(repo, 'rev-parse', 'HEAD'), 'rev');
		fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
		must(gitIn(repo, 'commit', '-q', '-am', 'feat: head'), 'head');
		const r = spawnSync(bash, ['-c', script], { cwd: repo, encoding: 'utf8', env: { ...env, BASE_SHA: base, RUNNER_TEMP: dir, GIT_NO_REPLACE_OBJECTS: '1' } });
		assert.notEqual(r.status, 0, `${stack}: no test-integrity script on base or head fails the step: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /\.claude\/test-integrity\.mjs/, `${stack}: the failure names the missing script: ${r.stderr}`);
	}
	// A consumer repo: a bare origin and a work tree holding only the files a case names. The hook and its helpers sit in
	// the work tree but never in history, so the history the hook judges is exactly what the case built.
	const consumer = ({ main = {}, feat = {}, loose = {} } = {}) => {
		const dir = kitTemp.makeTemp('u6-consumer-');
		const remote = path.join(dir, 'origin.git');
		const repo = path.join(dir, 'repo');
		must(spawnSync('git', ['init', '-q', '-b', 'main', '--bare', remote], { encoding: 'utf8' }), 'init bare');
		fs.mkdirSync(repo);
		must(gitIn(repo, 'init', '-q', '-b', 'main'), 'init');
		const save = (files, msg) => {
			for (const [rel, text] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
				fs.writeFileSync(path.join(repo, rel), text);
			}
			must(gitIn(repo, 'add', '-f', '--', ...Object.keys(files)), 'add');
			must(gitIn(repo, 'commit', '-q', '-m', msg), 'commit');
		};
		save({ 'src/a.js': 'module.exports = 1;\n', 'tests/a.test.mjs': '// a test\n', ...main }, 'feat: start');
		must(gitIn(repo, 'push', '-q', remote, 'main'), 'push main');
		must(gitIn(repo, 'checkout', '-q', '-b', 'feat/x'), 'branch');
		must(gitIn(repo, 'push', '-q', remote, 'feat/x'), 'push feat/x');
		const old = must(gitIn(repo, 'rev-parse', 'HEAD'), 'rev');
		fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
		fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.claude/\n/.githooks/\n');
		save({ 'tests/a.test.mjs': '// a test\n// edited on the branch\n', ...feat }, 'test: edit an existing test');
		for (const [rel, text] of Object.entries(loose)) fs.writeFileSync(path.join(repo, rel), text);
		const head = must(gitIn(repo, 'rev-parse', 'HEAD'), 'rev');
		return { repo, remote, line: `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n` };
	};
	const push = (c) => spawnSync(bash, ['.githooks/pre-push', 'origin', c.remote], { cwd: c.repo, encoding: 'utf8', input: c.line, timeout: 60000, env });
	const held = (c, what) => {
		const r = push(c);
		assert.notEqual(r.status, 0, `${what}: the feature-branch test edit stays held: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /holds a test change/, `${what}: the refusal is the test-change hold: ${r.stderr}`);
	};
	const relaxed = (c, what) => {
		const r = push(c);
		assert.equal(r.status, 0, `${what}: the feature-branch push goes: ${r.stdout}${r.stderr}`);
		assert.doesNotMatch(r.stderr, /holds a test change/, `${what}: no test-change hold: ${r.stderr}`);
	};
	const PIN = '0123456789abcdef0123456789abcdef01234567';
	const ci = (uses) => `name: CI\non:\n  pull_request:\njobs:\n  policy:\n${uses}\n`;
	const POLICY = 'GoudyMT/working-methodology/.github/workflows/kit-policy.yml';
	// (b) A consumer repo with no test-integrity script and no policy workflow on its default branch is held.
	held(consumer(), 'a plain consumer repo');
	// (c) Nothing on the pusher's side can stand in for the default branch's own commit.
	held(consumer({ loose: { '.claude/test-integrity.mjs': 'process.exit(0);\n' } }), 'an untracked work-tree test-integrity script');
	held(consumer({ feat: { '.claude/test-integrity.mjs': 'process.exit(0);\n' } }), 'a test-integrity script committed on the feature branch only');
	held(consumer({ main: { '.github/workflows/ci.yml': `name: CI\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n# uses: ${POLICY}@${PIN}\n` } }), 'a commented kit-policy pin');
	held(consumer({ main: { '.github/workflows/ci.yml': ci(`    uses: ${POLICY}@main`) } }), 'an unpinned kit-policy ref');
	held(consumer({ main: { '.github/workflows/ci.yml': ci(`    uses: ${POLICY}@${'0'.repeat(40)}`) } }), 'an all-zero kit-policy pin');
	// (d) K529: a .claude copy alone stays held; the default branch relaxes feature-branch pushes only when a pull_request workflow invokes it or pins kit-policy.
	const runIntegrityWf = 'name: CI\non:\n  pull_request:\njobs:\n  integrity:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node .claude/test-integrity.mjs "$BASE_SHA"\n';
	held(consumer({ main: { '.claude/test-integrity.mjs': 'process.exit(0);\n' } }), 'an uninvoked .claude/test-integrity.mjs on the default branch');
	relaxed(consumer({ main: { '.claude/test-integrity.mjs': 'process.exit(0);\n', '.github/workflows/ci.yml': runIntegrityWf } }), 'a workflow-invoked .claude/test-integrity.mjs on the default branch');
	relaxed(consumer({ main: { '.github/workflows/ci.yml': ci(`    uses: GoudyMT/working-methodology/.github/workflows/kit-policy.yml@${PIN}`) } }), 'a pinned kit-policy job on the default branch');
});

// why: catches F5.1 pre-push hooks allowing a non-refs or dash-led ref line or missing an upper-case armed head
test('F5.1 pre-push hooks refuse a non-refs or dash-led ref and hold an upper-case armed head', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('f51-hook-');
	const clone = path.join(dir, 'clone');
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' }).status, 0);
	// The clone holds the committed hooks; the work tree's own copies are the ones under test.
	for (const rel of ['.githooks/pre-push', 'project/.githooks/pre-push']) fs.copyFileSync(path.resolve(rel), path.join(clone, rel));
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: clone, encoding: 'utf8' });
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/main').status, 0);
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/feat/x').status, 0);
	const old = git('rev-parse', 'HEAD').stdout.trim();
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'docs: empty').status, 0);
	const head = git('rev-parse', 'HEAD').stdout.trim();
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	const runHook = (rel, input) => spawnSync(bash, [rel, 'origin', remote], { cwd: clone, encoding: 'utf8', input, timeout: 60000, env });
	for (const rel of ['.githooks/pre-push', 'project/.githooks/pre-push']) {
		for (const [kind, line] of [
			['a remote ref outside refs/', `refs/heads/feat/x ${head} heads/feat/x ${old}\n`],
			['a remote ref that is a bare word', `refs/heads/feat/x ${head} main ${old}\n`],
			['a remote ref that starts with a dash', `refs/heads/feat/x ${head} --upload-pack=x ${old}\n`],
			['a local ref that starts with a dash', `--force ${head} refs/heads/feat/x ${old}\n`],
		]) {
			const r = runHook(rel, line);
			assert.notEqual(r.status, 0, `${rel}: ${kind} is refused: ${r.stdout}${r.stderr}`);
			assert.match(r.stderr, /malformed ref line/i, `${rel}: ${kind}: the refusal names the line: ${r.stderr}`);
		}
		assert.equal(runHook(rel, `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`).status, 0, `${rel}: control: a well-formed line passes`);
	}
	// The gate log holds the sha in lower case; a push line written in upper case is the same head and must be held.
	fs.writeFileSync(path.join(clone, '.git', 'kit-merge-gate.log'), `t ARMED refs/pull/9 ${old.toUpperCase()}\n`);
	for (const rel of ['.githooks/pre-push', 'project/.githooks/pre-push']) {
		const lower = runHook(rel, `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`);
		const upper = runHook(rel, `refs/heads/feat/x ${head} refs/heads/feat/x ${old.toUpperCase()}\n`);
		assert.notEqual(lower.status, 0, `${rel}: an armed head is held whatever the case of the log entry: ${lower.stdout}${lower.stderr}`);
		assert.match(lower.stderr, /PR 9 is armed/, `${rel}: the hold names the armed PR: ${lower.stderr}`);
		assert.notEqual(upper.status, 0, `${rel}: an upper-case push sha is held too: ${upper.stdout}${upper.stderr}`);
	}
	// The project hook relaxes a feature-branch test edit only when every workflow on the default branch pins kit-policy.yml:
	// a quoted pin counts, and a pinned workflow never covers an unpinned one beside it.
	const PIN = '0123456789abcdef0123456789abcdef01234567';
	const POLICY = 'GoudyMT/working-methodology/.github/workflows/kit-policy.yml';
	const wf = (uses) => `name: CI\non:\n  pull_request:\njobs:\n  policy:\n    uses: ${uses}\n`;
	const gitIn = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
	const consumerHeld = (workflows) => {
		const cdir = kitTemp.makeTemp('f51-consumer-');
		const crepo = path.join(cdir, 'repo');
		const cremote = path.join(cdir, 'origin.git');
		assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', '--bare', cremote], { encoding: 'utf8' }).status, 0);
		fs.mkdirSync(path.join(crepo, 'tests'), { recursive: true });
		assert.equal(gitIn(crepo, 'init', '-q', '-b', 'main').status, 0);
		fs.writeFileSync(path.join(crepo, 'tests', 'a.test.mjs'), '// a test\n');
		fs.mkdirSync(path.join(crepo, '.github', 'workflows'), { recursive: true });
		for (const [name, text] of Object.entries(workflows)) fs.writeFileSync(path.join(crepo, '.github', 'workflows', name), text);
		assert.equal(gitIn(crepo, 'add', '-A').status, 0);
		assert.equal(gitIn(crepo, 'commit', '-q', '-m', 'feat: start').status, 0);
		assert.equal(gitIn(crepo, 'push', '-q', cremote, 'main').status, 0);
		assert.equal(gitIn(crepo, 'checkout', '-q', '-b', 'feat/x').status, 0);
		assert.equal(gitIn(crepo, 'push', '-q', cremote, 'feat/x').status, 0);
		const before = gitIn(crepo, 'rev-parse', 'HEAD').stdout.trim();
		fs.cpSync(path.resolve('project/.claude'), path.join(crepo, '.claude'), { recursive: true });
		fs.mkdirSync(path.join(crepo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(crepo, '.githooks', 'pre-push'));
		fs.appendFileSync(path.join(crepo, '.git', 'info', 'exclude'), '/.claude/\n/.githooks/\n');
		fs.appendFileSync(path.join(crepo, 'tests', 'a.test.mjs'), '// edited\n');
		assert.equal(gitIn(crepo, 'commit', '-q', '-am', 'test: edit an existing test').status, 0);
		const after = gitIn(crepo, 'rev-parse', 'HEAD').stdout.trim();
		const r = spawnSync(bash, ['.githooks/pre-push', 'origin', cremote], { cwd: crepo, encoding: 'utf8', input: `refs/heads/feat/x ${after} refs/heads/feat/x ${before}\n`, timeout: 60000, env });
		return /holds a test change/.test(r.stderr) ? 'held' : r.status === 0 ? 'passed' : `failed: ${r.stderr}`;
	};
	assert.equal(consumerHeld({ 'ci.yml': wf(`${POLICY}@${PIN}`) }), 'passed', 'control: a pinned kit-policy workflow relaxes the hold');
	assert.equal(consumerHeld({ 'ci.yml': wf(`'${POLICY}@${PIN}'`) }), 'passed', 'a quoted pin counts');
	assert.equal(consumerHeld({ 'ci.yml': wf(`${POLICY}@${PIN}`), 'other.yml': wf(`${POLICY}@main`) }), 'held', 'a pinned workflow does not cover an unpinned one beside it');
});

// why: catches K521 K439 ci-node and ci-python templates keep Check test-integrity step and four-step lookup order (K521 U1-S2)
test('K521 K439 ci-node and ci-python templates keep Check test-integrity step and four-step lookup order', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	// The run block of the Check test-integrity step in one template, as bash gets it.
	const scriptOf = (stack) => {
		const lines = fs.readFileSync(path.resolve('project/_Templates/ci-' + stack + '.yml'), 'utf8').split('\r').join('').split('\n');
		const at = lines.findIndex((l) => l.trim() === '- name: Check test-integrity');
		assert.ok(at >= 0, stack + ': the template keeps its Check test-integrity step');
		const indent = lines[at].search(/\S/);
		let end = at + 1;
		while (end < lines.length && (lines[end].trim() === '' || lines[end].search(/\S/) > indent)) end++;
		const step = lines.slice(at, end);
		assert.ok(step.some((l) => l.trim() === "GIT_NO_REPLACE_OBJECTS: '1'"), stack + ': the step keeps replace objects off');
		const runAt = step.findIndex((l) => l.trim() === 'run: |');
		assert.ok(runAt >= 0, stack + ': the step has a run block');
		const runIndent = step[runAt].search(/\S/);
		return step.slice(runAt + 1).map((l) => l.slice(runIndent + 2)).join('\n');
	};
	// The step run against a base commit and a head commit holding the named files, each script saying which copy ran.
	const ran = (script, baseFiles, headFiles) => {
		const dir = kitTemp.makeTemp('u1-step-');
		const repo = path.join(dir, 'repo');
		fs.mkdirSync(repo);
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		const lay = (files) => {
			for (const [rel, text] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
				fs.writeFileSync(path.join(repo, rel), text);
			}
		};
		lay({ 'a.txt': 'one\n', ...baseFiles });
		commitAll(repo, 'feat: base');
		const base = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		lay({ 'a.txt': 'two\n', ...headFiles });
		commitAll(repo, 'feat: head');
		const r = spawnSync(bash, ['-c', script], { cwd: repo, encoding: 'utf8', env: { ...process.env, BASE_SHA: base, RUNNER_TEMP: dir.split(path.sep).join('/'), GIT_NO_REPLACE_OBJECTS: '1' } });
		return { status: r.status, ranOnly: (r.stdout.match(/RAN [a-z-]+/g) || []).join(','), out: r.stdout + r.stderr };
	};
	const say = (label) => 'console.log("RAN ' + label + '");\n';
	const TI = '.claude/test-integrity.mjs';
	const CI = '.claude/ci-test-integrity.mjs';
	for (const stack of ['node', 'python']) {
		const script = scriptOf(stack);
		const cases = [
			['base test-integrity beats base ci-test-integrity and the head copies', { [TI]: say('base-ti'), [CI]: say('base-ci') }, { [TI]: say('head-ti'), [CI]: say('head-ci') }, 'RAN base-ti'],
			['base ci-test-integrity beats both head copies', { [CI]: say('base-ci') }, { [TI]: say('head-ti'), [CI]: say('head-ci') }, 'RAN base-ci'],
			['base test-integrity beats a head ci-test-integrity', { [TI]: say('base-ti') }, { [CI]: say('head-ci') }, 'RAN base-ti'],
			['head test-integrity beats head ci-test-integrity when base has neither', {}, { [TI]: say('head-ti'), [CI]: say('head-ci') }, 'RAN head-ti'],
			['head ci-test-integrity runs when it is the only copy anywhere', {}, { [CI]: say('head-ci') }, 'RAN head-ci'],
		];
		for (const [what, baseFiles, headFiles, want] of cases) {
			const r = ran(script, baseFiles, headFiles);
			assert.equal(r.status, 0, stack + ': ' + what + ': the step passes: ' + r.out);
			assert.equal(r.ranOnly, want, stack + ': ' + what + ': one copy runs: ' + r.out);
		}
	}
});

// why: catches K521 K439 ci-node and ci-python missing message names both test-integrity.mjs and ci-test-integrity.mjs (K521 U1-S2)
test('K521 K439 ci-node and ci-python missing message names both test-integrity.mjs and ci-test-integrity.mjs', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	for (const stack of ['node', 'python']) {
		const lines = fs.readFileSync(path.resolve('project/_Templates/ci-' + stack + '.yml'), 'utf8').split('\r').join('').split('\n');
		const at = lines.findIndex((l) => l.trim() === '- name: Check test-integrity');
		assert.ok(at >= 0, stack + ': the template keeps its Check test-integrity step');
		const indent = lines[at].search(/\S/);
		let end = at + 1;
		while (end < lines.length && (lines[end].trim() === '' || lines[end].search(/\S/) > indent)) end++;
		const step = lines.slice(at, end);
		const runAt = step.findIndex((l) => l.trim() === 'run: |');
		assert.ok(runAt >= 0, stack + ': the step has a run block');
		const runIndent = step[runAt].search(/\S/);
		const script = step.slice(runAt + 1).map((l) => l.slice(runIndent + 2)).join('\n');
		const dir = kitTemp.makeTemp('u1-missing-');
		const repo = path.join(dir, 'repo');
		fs.mkdirSync(repo);
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
		commitAll(repo, 'feat: base');
		const base = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
		commitAll(repo, 'feat: head');
		const r = spawnSync(bash, ['-c', script], { cwd: repo, encoding: 'utf8', env: { ...process.env, BASE_SHA: base, RUNNER_TEMP: dir.split(path.sep).join('/'), GIT_NO_REPLACE_OBJECTS: '1' } });
		assert.notEqual(r.status, 0, stack + ': no script on base or head fails the step: ' + r.stdout + r.stderr);
		assert.match(r.stderr, /\.claude\/test-integrity\.mjs/, stack + ': the failure names .claude/test-integrity.mjs: ' + r.stderr);
		assert.match(r.stderr, /\.claude\/ci-test-integrity\.mjs/, stack + ': the failure names .claude/ci-test-integrity.mjs: ' + r.stderr);
	}
});

// why: catches K525 pre-push pin_re accepts exact GoudyMT/working-methodology 40-hex pin and rejects non-kit slugs org/kit example-org/kit owner/repo (K521 U1-S4)
test('K525 pre-push pin_re accepts exact GoudyMT/working-methodology 40-hex pin and rejects non-kit slugs org/kit example-org/kit owner/repo', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	// A plain pusher shell: only the variables a process needs to start, so no session variable of this run reaches the hook.
	const PLAIN = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'USERNAME', 'LANG', 'TERM']);
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PLAIN.has(k.toUpperCase()))), KIT_LOAD_GUARD_OFF: '1' };
	const AT = String.fromCharCode(64);
	const PIN = '0123456789abcdef0123456789abcdef01234567';
	const wf = (usesLine) => 'name: CI\non:\n  pull_request:\njobs:\n  policy:\n' + usesLine + '\n';
	// A consumer repo whose default branch carries one workflow; a feature-branch push that edits a test is then held or let go.
	const verdict = (workflow) => {
		const cdir = kitTemp.makeTemp('u1-pin-');
		const repo = path.join(cdir, 'repo');
		const remote = path.join(cdir, 'origin.git');
		g(cdir, 'init', '-q', '-b', 'main', '--bare', remote);
		fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// a test\n');
		fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), workflow);
		commitAll(repo, 'feat: start');
		g(repo, 'push', '-q', remote, 'main');
		g(repo, 'checkout', '-q', '-b', 'feat/x');
		g(repo, 'push', '-q', remote, 'feat/x');
		const before = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
		fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.claude/\n/.githooks/\n');
		fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// edited\n');
		commitAll(repo, 'test: edit an existing test');
		const after = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		const r = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: 'refs/heads/feat/x ' + after + ' refs/heads/feat/x ' + before + '\n', timeout: 60000, env });
		return /holds a test change/.test(r.stderr) ? 'held' : r.status === 0 ? 'passed' : 'failed: ' + r.stderr;
	};
	const use = (slug) => wf('    uses: ' + slug + '/.github/workflows/kit-policy.yml' + AT + PIN);
	assert.equal(verdict(use('GoudyMT/working-methodology')), 'passed', 'control: the kit slug with a 40-hex pin relaxes the hold');
	for (const slug of ['org/kit', 'example-org/kit', 'owner/repo']) assert.equal(verdict(use(slug)), 'held', slug + ' is no kit pin, so the hold stays');
});

// why: catches K525 pre-push pin_re rejects mismatched owner case goudymt/working-methodology branch refs and 40-zero sha (K521 U1-S4)
test('K525 pre-push pin_re rejects mismatched owner case goudymt/working-methodology branch refs and 40-zero sha', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const PLAIN = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'USERNAME', 'LANG', 'TERM']);
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PLAIN.has(k.toUpperCase()))), KIT_LOAD_GUARD_OFF: '1' };
	const AT = String.fromCharCode(64);
	const PIN = '0123456789abcdef0123456789abcdef01234567';
	const wf = (usesLine) => 'name: CI\non:\n  pull_request:\njobs:\n  policy:\n' + usesLine + '\n';
	const verdict = (workflow) => {
		const cdir = kitTemp.makeTemp('u1-pin-');
		const repo = path.join(cdir, 'repo');
		const remote = path.join(cdir, 'origin.git');
		g(cdir, 'init', '-q', '-b', 'main', '--bare', remote);
		fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// a test\n');
		fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), workflow);
		commitAll(repo, 'feat: start');
		g(repo, 'push', '-q', remote, 'main');
		g(repo, 'checkout', '-q', '-b', 'feat/x');
		g(repo, 'push', '-q', remote, 'feat/x');
		const before = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
		fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.claude/\n/.githooks/\n');
		fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// edited\n');
		commitAll(repo, 'test: edit an existing test');
		const after = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		const r = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: 'refs/heads/feat/x ' + after + ' refs/heads/feat/x ' + before + '\n', timeout: 60000, env });
		return r.status !== 0 && /holds a test change/.test(r.stderr) ? 'held' : r.status === 0 ? 'passed' : 'failed: ' + r.stderr;
	};
	const use = (slug, ref) => wf('    uses: ' + slug + '/.github/workflows/kit-policy.yml' + AT + ref);
	assert.equal(verdict(use('GoudyMT/working-methodology', PIN)), 'passed', 'control: the exact slug and a 40-hex pin relax the hold');
	assert.equal(verdict(use('goudymt/working-methodology', PIN)), 'held', 'a lower-case owner is another account, so the hold stays');
	assert.equal(verdict(use('GoudyMT/working-methodology', 'main')), 'held', 'a branch ref moves under the pin, so the hold stays');
	assert.equal(verdict(use('GoudyMT/working-methodology', 'refs/heads/main')), 'held', 'a full branch ref moves too, so the hold stays');
	assert.equal(verdict(use('GoudyMT/working-methodology', '0'.repeat(40))), 'held', 'an all-zero sha names no commit, so the hold stays');
});

// why: catches K525 pre-push pin_re accepts quoted multiline GoudyMT pin and rejects quoted multiline fork pin (K521 U1-S4)
test('K525 pre-push pin_re accepts quoted multiline GoudyMT pin and rejects quoted multiline fork pin', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const PLAIN = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'USERNAME', 'LANG', 'TERM']);
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PLAIN.has(k.toUpperCase()))), KIT_LOAD_GUARD_OFF: '1' };
	const AT = String.fromCharCode(64);
	const PIN = '0123456789abcdef0123456789abcdef01234567';
	const wf = (usesLine) => 'name: CI\non:\n  pull_request:\njobs:\n  policy:\n' + usesLine + '\n';
	const verdict = (workflow) => {
		const cdir = kitTemp.makeTemp('u1-pin-');
		const repo = path.join(cdir, 'repo');
		const remote = path.join(cdir, 'origin.git');
		g(cdir, 'init', '-q', '-b', 'main', '--bare', remote);
		fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// a test\n');
		fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), workflow);
		commitAll(repo, 'feat: start');
		g(repo, 'push', '-q', remote, 'main');
		g(repo, 'checkout', '-q', '-b', 'feat/x');
		g(repo, 'push', '-q', remote, 'feat/x');
		const before = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
		fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.claude/\n/.githooks/\n');
		fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// edited\n');
		commitAll(repo, 'test: edit an existing test');
		const after = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		const r = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: 'refs/heads/feat/x ' + after + ' refs/heads/feat/x ' + before + '\n', timeout: 60000, env });
		return /holds a test change/.test(r.stderr) ? 'held' : r.status === 0 ? 'passed' : 'failed: ' + r.stderr;
	};
	// The pin sits on the line after uses:, inside quotes: the shape a formatter produces for a long reference.
	const multiline = (slug, quote) => wf('    uses:\n      ' + quote + slug + '/.github/workflows/kit-policy.yml' + AT + PIN + quote);
	for (const quote of ["'", '"']) {
		assert.equal(verdict(multiline('GoudyMT/working-methodology', quote)), 'passed', quote + ' quoted GoudyMT multiline pin relaxes the hold');
		assert.equal(verdict(multiline('org/kit', quote)), 'held', quote + ' quoted fork multiline pin keeps the hold');
	}
});

// why: catches bypass: K525 pre-push rejects trailing-comment fork slug and prefix-spoofed owner before kit-policy.yml (K521 U1-S4)
test('bypass: K525 pre-push rejects trailing-comment fork slug and prefix-spoofed owner before kit-policy.yml', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const PLAIN = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'USERNAME', 'LANG', 'TERM']);
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PLAIN.has(k.toUpperCase()))), KIT_LOAD_GUARD_OFF: '1' };
	const AT = String.fromCharCode(64);
	const PIN = '0123456789abcdef0123456789abcdef01234567';
	const wf = (usesLine) => 'name: CI\non:\n  pull_request:\njobs:\n  policy:\n' + usesLine + '\n';
	const verdict = (workflow) => {
		const cdir = kitTemp.makeTemp('u1-pin-');
		const repo = path.join(cdir, 'repo');
		const remote = path.join(cdir, 'origin.git');
		g(cdir, 'init', '-q', '-b', 'main', '--bare', remote);
		fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// a test\n');
		fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), workflow);
		commitAll(repo, 'feat: start');
		g(repo, 'push', '-q', remote, 'main');
		g(repo, 'checkout', '-q', '-b', 'feat/x');
		g(repo, 'push', '-q', remote, 'feat/x');
		const before = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
		fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.claude/\n/.githooks/\n');
		fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// edited\n');
		commitAll(repo, 'test: edit an existing test');
		const after = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		const r = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: 'refs/heads/feat/x ' + after + ' refs/heads/feat/x ' + before + '\n', timeout: 60000, env });
		return r.status !== 0 && /holds a test change/.test(r.stderr) ? 'held' : r.status === 0 ? 'passed' : 'failed: ' + r.stderr;
	};
	const KIT = 'GoudyMT/working-methodology/.github/workflows/kit-policy.yml' + AT + PIN;
	const line = (target, tail) => '    uses: ' + target + tail;
	assert.equal(verdict(wf(line(KIT, ''))), 'passed', 'control: the exact kit slug and pin relax the hold');
	assert.equal(verdict('name: CI\non: [pull_request]\njobs:\n  policy:\n' + line(KIT, '') + '\n'), 'passed', 'control: flow-array pull_request with valid pin relaxes the hold');
	assert.equal(verdict('name: CI\non:\n  pull_request_target:\njobs:\n  policy:\n' + line(KIT, '') + '\n'), 'passed', 'control: pull_request_target with valid pin relaxes the hold');
	assert.equal(verdict('name: Run kit-policy.yml\non:\n  pull_request:\n    branches: [main, \'release/*\']\njobs:\n  policy:\n    name: Run kit-policy.yml\n    if: github.event_name == \'pull_request\' && !cancelled()\n    uses: ' + KIT + '\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok && ls *.js\n'), 'passed', 'control: valid pin with name mention, glob, && if, and run step relaxes the hold');
	assert.equal(verdict('name: Don\'t break CI\non: [pull_request]\nenv: {A: "ok"}\njobs:\n  policy:\n    uses: ' + KIT + '\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo don\'t fail\n'), 'passed', 'control: plain-scalar apostrophes and quoted flow value keep the pass');
	const spoofs = [
		['a fork slug whose trailing comment names the kit pin', line('evil/fork/.github/workflows/kit-policy.yml' + AT + PIN, ' # ' + KIT)],
		['an owner with a prefix before the kit owner name', line('evil-' + KIT, '')],
		['an owner with one letter before the kit owner name', line('x' + KIT, '')],
		['a path that holds the kit slug after a fork folder', line('evil/' + KIT, '')],
		['a repo name that only starts with the kit repo name', line('GoudyMT/working-methodology-fork/.github/workflows/kit-policy.yml' + AT + PIN, '')],
	];
	for (const [what, text] of spoofs) assert.equal(verdict(wf(text)), 'held', what + ' keeps the hold');
	const UNPINNED = 'GoudyMT/working-methodology/.github/workflows/kit-policy.yml' + AT + 'main';
	const decoys = [
		['decoy_in_run: uses inside run block heredoc', 'name: CI\non: [pull_request]\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          cat <<\'EOF\'\n          uses: ' + KIT + '\n          EOF\n'],
		['decoy_if_false: job disabled with if: false', 'name: CI\non: [pull_request]\njobs:\n  dead:\n    if: false\n    uses: ' + KIT + '\n'],
		['decoy_if_false_expr: job disabled with if: ${{ false }}', 'name: CI\non: [pull_request]\njobs:\n  dead:\n    if: ${{ false }}\n    uses: ' + KIT + '\n'],
		['decoy_if_false_quoted: job disabled with quoted false', 'name: CI\non: [pull_request]\njobs:\n  dead:\n    if: \'false\'\n    uses: ' + KIT + '\n'],
		['decoy_if_zero: job disabled with if: 0', 'name: CI\non: [pull_request]\njobs:\n  dead:\n    if: 0\n    uses: ' + KIT + '\n'],
		['decoy_dead_cron: schedule trigger only with no pull_request', 'name: CI\non:\n  schedule:\n    - cron: "0 0 31 2 *"\njobs:\n  dead:\n    uses: ' + KIT + '\n'],
		['decoy_fake_sha_ones: all-ones 40-hex degenerate sha', wf(line('GoudyMT/working-methodology/.github/workflows/kit-policy.yml' + AT + '1'.repeat(40), ''))],
		['decoy_fake_sha_a: all-a 40-hex degenerate sha', wf(line('GoudyMT/working-methodology/.github/workflows/kit-policy.yml' + AT + 'a'.repeat(40), ''))],
		['decoy_yaml_alias_flow: flow-map job uses yaml alias to unpinned anchor beside valid pin', 'name: CI\non: [pull_request]\nx-ref: &k ' + UNPINNED + '\njobs:\n  p:\n    uses: ' + KIT + '\n  q: {uses: *k}\n'],
		['decoy_yaml_alias_block: block job uses yaml alias to unpinned anchor beside valid pin', 'name: CI\non: [pull_request]\nx-ref: &k ' + UNPINNED + '\njobs:\n  p:\n    uses: ' + KIT + '\n  q:\n    uses: *k\n'],
		['decoy_yaml_merge: job merges unpinned anchor with << beside valid pin', 'name: CI\non: [pull_request]\nx-job: &bad\n  uses: ' + UNPINNED + '\njobs:\n  p:\n    uses: ' + KIT + '\n  q:\n    <<: *bad\n'],
		['decoy_multiline_flow_job: multi-line flow-map job hides unpinned uses beside valid pin', 'name: CI\non: [pull_request]\njobs:\n  p:\n    uses: ' + KIT + '\n  q: {\n    name: x, uses: ' + UNPINNED + '\n  }\n'],
		['decoy_step_uses_beside_pin: step-level unpinned kit-policy.yml beside valid job pin', 'name: CI\non: [pull_request]\njobs:\n  p:\n    uses: ' + KIT + '\n  q:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ' + UNPINNED + '\n'],
		['decoy_multiline_dq_alias: multiline double-quoted flow scalar hides yaml alias beside valid pin', 'name: CI\non: [pull_request]\nenv: {A: "a\n  b", B: &k ' + UNPINNED + '}\njobs:\n  p:\n    uses: ' + KIT + '\n  q: {name: "x\n    y", uses: *k}\n'],
		['decoy_multiline_sq_alias: multiline single-quoted flow scalar hides yaml alias beside valid pin', 'name: CI\non: [pull_request]\nenv: {A: \'a\n  b\', B: &k ' + UNPINNED + '}\njobs:\n  p:\n    uses: ' + KIT + '\n  q: {name: \'x\n    y\', uses: *k}\n'],
		['decoy_plain_apostrophe_alias: plain-scalar apostrophe in flow map hides yaml alias beside valid pin', 'name: CI\non: [pull_request]\nenv: {A: don\'t, B: &k ' + UNPINNED + '}\njobs:\n  p:\n    uses: ' + KIT + '\n  q: {name: it\'s, uses: *k}\n'],
		['decoy_steps_flow_name_uses: multiline flow steps entry hides unpinned uses after name beside valid pin', 'name: CI\non: [pull_request]\njobs:\n  p:\n    uses: ' + KIT + '\n  q:\n    runs-on: ubuntu-latest\n    steps: [\n      {\n        name: x, uses: ' + UNPINNED + '\n      }\n    ]\n'],
		['decoy_yaml_alias_only: standalone yaml alias without anchor beside valid pin', 'name: CI\non: [pull_request]\njobs:\n  p:\n    uses: ' + KIT + '\n  q:\n    uses: *k\n'],
		['decoy_yaml_merge_only: standalone yaml merge key without anchor or alias beside valid pin', 'name: CI\non: [pull_request]\njobs:\n  p:\n    uses: ' + KIT + '\n  q:\n    <<: {}\n'],
	];
	for (const [what, workflow] of decoys) assert.equal(verdict(workflow), 'held', what + ' keeps the hold');
});

// why: catches a hook that lets a video out, passes with its helper gone or relaxes with no CI run
// planted: {"file":"project/.githooks/pre-push","was":"$has_base_integrity\" = 1","to":"1\" = 1"}
test('U3a K306 K525 K529 EVT-0070 hooks check fresh-clone video magic bytes workflow-presence KIT_OWNER_PUSH -> U3a-S5', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	// Weekly #3: a git hook whose helper is gone stops the commit.
	const bare = kitTemp.makeTemp('u3a-nohelper-');
	fs.mkdirSync(path.join(bare, '.githooks'));
	for (const name of ['pre-commit', 'commit-msg']) fs.copyFileSync(path.resolve('project/.githooks', name), path.join(bare, '.githooks', name));
	fs.writeFileSync(path.join(bare, 'msg'), 'docs: x\n');
	for (const args of [['.githooks/pre-commit'], ['.githooks/commit-msg', 'msg']]) {
		const r = spawnSync(bash, args, { cwd: bare, encoding: 'utf8', env, timeout: 60000 });
		assert.equal(r.status, 1, `${args[0]} with no helper exits 1: ${r.stdout}${r.stderr}`);
	}
	// A consumer repo: a bare origin, and the hooks with their helpers beside the history, never in it.
	const make = (main) => {
		const dir = kitTemp.makeTemp('u3a-hook-');
		const remote = path.join(dir, 'origin.git');
		const repo = path.join(dir, 'repo');
		const git = (cwd, ...a) => {
			const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
			assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
			return r.stdout.trim();
		};
		fs.mkdirSync(repo);
		git(dir, 'init', '-q', '-b', 'main', '--bare', remote);
		git(repo, 'init', '-q', '-b', 'main');
		const save = (files, msg) => {
			for (const [rel, text] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
				fs.writeFileSync(path.join(repo, rel), text);
			}
			git(repo, 'add', '-f', '--', ...Object.keys(files));
			git(repo, 'commit', '-q', '-m', msg);
			return git(repo, 'rev-parse', 'HEAD');
		};
		const old = save({ 'src/a.js': 'module.exports = 1;\n', 'tests/a.test.mjs': '// a test\n', ...main }, 'feat: start');
		git(repo, 'push', '-q', remote, 'main', 'main:refs/heads/feat/x');
		git(repo, 'checkout', '-q', '-b', 'feat/x');
		fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
		const push = (ref, head) => spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', env, input: `${ref} ${head} ${ref} ${old}\n`, timeout: 60000 });
		return { repo, remote, old, save, git: (...a) => git(repo, ...a), push };
	};
	// K529: a test-integrity script on the default branch relaxes nothing unless a pull_request workflow runs it.
	const edit = { 'tests/a.test.mjs': '// a test\n// edited\n' };
	const quiet = make({ '.claude/ci-test-integrity.mjs': 'process.exit(0);\n' });
	const heldRun = quiet.push('refs/heads/feat/x', quiet.save(edit, 'test: edit a test'));
	assert.notEqual(heldRun.status, 0, `no workflow runs the script, so the test change stays held: ${heldRun.stderr}`);
	assert.match(heldRun.stderr, /holds a test change/);
	const wired = make({
		'.claude/ci-test-integrity.mjs': 'process.exit(0);\n',
		'.github/workflows/ci.yml': 'name: CI\non:\n  pull_request:\njobs:\n  gate:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node .claude/ci-test-integrity.mjs origin/main\n',
	});
	const goneRun = wired.push('refs/heads/feat/x', wired.save(edit, 'test: edit a test'));
	assert.equal(goneRun.status, 0, `control: a workflow that runs the script relaxes the hold: ${goneRun.stderr}`);
	// K306: no video leaves, by extension or by magic bytes, even when a later commit removes it again.
	const mp4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0]);
	const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
	for (const [file, bytes, gone] of [['media/clip.dat', mp4, true], ['media/DEMO.MOV', 'frames\n', false]]) {
		wired.git('checkout', '-q', '-f', '-B', 'feat/x', wired.old);
		let head = wired.save({ [file]: bytes }, 'docs: add a clip');
		if (gone) {
			wired.git('rm', '-q', file);
			wired.git('commit', '-q', '-m', 'docs: drop the clip');
			head = wired.git('rev-parse', 'HEAD');
		}
		const r = wired.push('refs/heads/feat/x', head);
		assert.notEqual(r.status, 0, `${file}: a video is not pushed: ${r.stdout}${r.stderr}`);
		assert.ok(r.stderr.includes(file), `${file}: the refusal names it: ${r.stderr}`);
	}
	// EVT-0070 and K306 in the kit's own hook, run from a copy whose terminal is stood in for.
	const own = quiet;
	own.git('checkout', '-q', '-f', '-B', 'feat/x', own.old);
	fs.cpSync(path.resolve('project/.claude'), path.join(own.repo, 'project', '.claude'), { recursive: true });
	const kitHook = fs.readFileSync(path.resolve('.githooks/pre-push'), 'utf8').replace(/\r\n/g, '\n');
	const typed = kitHook.replaceAll('/dev/tty', '/dev/null').replace('IFS= read -r typed <&3 || typed=""', 'typed=main');
	assert.notEqual(typed, kitHook, 'control: the terminal read was stood in for');
	fs.writeFileSync(path.join(own.repo, '.githooks', 'pre-push'), typed);
	const clip = own.push('refs/heads/feat/x', own.save({ 'media/cut.bin': webm }, 'docs: add a clip'));
	assert.notEqual(clip.status, 0, 'the kit hook holds a video too');
	assert.ok(clip.stderr.includes('media/cut.bin'), clip.stderr);
	own.git('checkout', '-q', '-f', '-B', 'main', own.old);
	const owner = spawnSync(bash, ['.githooks/pre-push', 'origin', own.remote], { cwd: own.repo, encoding: 'utf8', env: { ...env, KIT_OWNER_PUSH: '1' }, input: `refs/heads/main ${own.save(edit, 'retest: tidy a test')} refs/heads/main ${own.old}\n`, timeout: 60000 });
	assert.equal(owner.status, 0, `the owner's own terminal push carries the retest: ${owner.stdout}${owner.stderr}`);
});

// why: catches an AI shell passing a held test change to main on a marker it set itself
// planted: {"file":".githooks/pre-push","was":"10 || owned=0","to":"10 || true"}
test('marker set, no grant, blocked', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('u3a-marker-');
	const remote = path.join(dir, 'origin.git');
	const repo = path.join(dir, 'repo');
	const git = (cwd, ...a) => {
		const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
	git(dir, 'init', '-q', '-b', 'main', '--bare', remote);
	git(repo, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// a test\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'feat: start');
	const old = git(repo, 'rev-parse', 'HEAD');
	git(repo, 'push', '-q', remote, 'main');
	fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// a test\n// edited\n');
	git(repo, 'commit', '-q', '-am', 'retest: tidy a test');
	const line = `refs/heads/main ${git(repo, 'rev-parse', 'HEAD')} refs/heads/main ${old}\n`;
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, 'project', '.claude'), { recursive: true });
	// The yes helper records each ask and grants nothing.
	fs.writeFileSync(path.join(repo, 'project', '.claude', 'owner-yes.cjs'), 'require("node:fs").appendFileSync(process.env.YES_LOG, process.argv.slice(2).join(" ") + "\\n");\nprocess.exit(1);\n');
	const kitHook = fs.readFileSync(path.resolve('.githooks/pre-push'), 'utf8').replace(/\r\n/g, '\n');
	fs.mkdirSync(path.join(repo, '.githooks'));
	fs.writeFileSync(path.join(repo, '.githooks', 'pre-push'), kitHook.replaceAll('/dev/tty', '/dev/null').replace('IFS= read -r typed <&3 || typed=""', 'typed=main'));
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1', YES_LOG: path.join(dir, 'yes.log') };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	const push = (extra) => spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', env: { ...env, ...extra }, input: line, timeout: 60000 });
	for (const [what, extra] of [
		['an owner marker inside a session', { KIT_OWNER_PUSH: '1', CLAUDE_CODE_SESSION_ID: 'u3a-session' }],
		['an approved marker inside a session', { KIT_PUSH_APPROVED: '1', CLAUDE_CODE_SESSION_ID: 'u3a-session' }],
	]) {
		const r = push(extra);
		assert.notEqual(r.status, 0, `${what} with no grant is blocked: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /retest: tidy a test/, `${what}: the held list is shown`);
	}
	// EVT-0070: the owner's own terminal, no session and no AI marker, is not sent to a pop-up it cannot have.
	const asks = () => fs.readFileSync(env.YES_LOG, 'utf8').split('\n').filter((l) => l.startsWith('--push ')).length;
	const before = asks();
	const owner = push({ KIT_OWNER_PUSH: '1' });
	assert.equal(owner.status, 0, `the typed confirmation is the owner's yes: ${owner.stdout}${owner.stderr}`);
	assert.equal(asks(), before, 'no pop-up yes is asked for with no session');
});

// why: catches R2-F8 the kit source pre-push asking ls-remote through a url.insteadOf decoy, and an owner yes that is never spent so it replays
// planted: {"file":".githooks/pre-push","was":"' >> \"$common/kit-push.log\" 2>/dev/null; then","to":"' > /dev/null 2>/dev/null; then"}
test('R2-F8 kit pre-push refuses a url.insteadOf decoy, takes kit-push.lock and spends an owner yes once via a fail-closed kit-push.log', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('r2f8-hook-');
	const clone = path.join(dir, 'clone');
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' }).status, 0);
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(clone, '.githooks/pre-push'));
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: clone, encoding: 'utf8' });
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/main').status, 0);
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/feat/x').status, 0);
	const old = git('rev-parse', 'HEAD').stdout.trim();
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'docs: empty').status, 0);
	const head = git('rev-parse', 'HEAD').stdout.trim();
	const feat = `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`;
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	const hook = (input, extra = {}) => spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: clone, encoding: 'utf8', input, timeout: 60000, env: { ...env, ...extra } });
	// Control: a plain feature-branch push goes.
	const plain = hook(feat);
	assert.equal(plain.status, 0, `control: a plain feature-branch push goes: ${plain.stdout}${plain.stderr}`);
	// A url.insteadOf rewrite of the push URL is refused, whoever pushes, even when the decoy answers like the remote.
	const decoyDir = path.join(dir, 'decoy.git');
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', decoyDir], { encoding: 'utf8' }).status, 0);
	assert.equal(git('push', '--quiet', decoyDir, `${old}:refs/heads/main`, `${old}:refs/heads/feat/x`).status, 0);
	const decoyKey = `url.${decoyDir.replace(/\\/g, '/')}`;
	assert.equal(git('config', `${decoyKey}.insteadOf`, remote).status, 0);
	const decoy = hook(feat);
	assert.notEqual(decoy.status, 0, `a url.insteadOf decoy is refused: ${decoy.stdout}${decoy.stderr}`);
	assert.match(decoy.stderr, /url\.insteadOf/, `the refusal names url.insteadOf: ${decoy.stderr}`);
	assert.equal(git('config', '--remove-section', decoyKey).status, 0);
	// A held tag push (a retest: commit) on the owner's yes. The stub owner-yes reads the push log as the real one
	// does: a logged owner push of the ref spends the yes, so the same yes cannot push it twice.
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'retest: loosen nothing').status, 0);
	const tip = git('rev-parse', 'HEAD').stdout.trim();
	const tag = `refs/tags/v1 ${tip} refs/tags/v1 ${'0'.repeat(40)}\n`;
	const stub = [
		'const fs = require("node:fs"), path = require("node:path");',
		'const a = process.argv.slice(2);',
		'if (a[0] === "--push-check") process.exit(1);',
		'if (a[0] !== "--push") process.exit(0);',
		'let log = "";',
		'try { log = fs.readFileSync(path.join(a[3], "kit-push.log"), "utf8"); } catch { log = ""; }',
		'process.exit(log.split("\\n").some((l) => { const p = l.split(" "); return (p[1] === "owner" || p[1] === "owner-hand") && p[2] === a[1]; }) ? 1 : 0);',
		'',
	].join('\n');
	fs.writeFileSync(path.join(clone, 'project', '.claude', 'owner-yes.cjs'), stub);
	const yes = { CLAUDE_CODE_SESSION_ID: 'r2f8-session', KIT_PUSH_APPROVED: '1' };
	const common = path.join(clone, '.git');
	// A live lock (another push on the owner's yes) holds this one.
	fs.mkdirSync(path.join(common, 'kit-push.lock'));
	fs.writeFileSync(path.join(common, 'kit-push.lock', 'owner'), `${process.pid} feedface\n`);
	const locked = hook(tag, yes);
	assert.notEqual(locked.status, 0, `a push while kit-push.lock is held is refused: ${locked.stdout}${locked.stderr}`);
	assert.match(locked.stderr, /kit-push\.lock/, `the refusal names the lock: ${locked.stderr}`);
	fs.rmSync(path.join(common, 'kit-push.lock'), { recursive: true });
	// A push log that cannot be written refuses the owner push: the yes cannot be spent.
	fs.rmSync(path.join(common, 'kit-push.log'), { force: true });
	fs.mkdirSync(path.join(common, 'kit-push.log'));
	const unlogged = hook(tag, yes);
	assert.notEqual(unlogged.status, 0, `an unwritable kit-push.log refuses an owner push: ${unlogged.stdout}${unlogged.stderr}`);
	assert.match(unlogged.stderr, /kit-push\.log/, `the refusal names the push log: ${unlogged.stderr}`);
	fs.rmSync(path.join(common, 'kit-push.log'), { recursive: true });
	fs.rmSync(path.join(common, 'kit-hook-snag.json'), { force: true });
	const first = hook(tag, yes);
	assert.equal(first.status, 0, `the first push on the yes goes: ${first.stdout}${first.stderr}`);
	const rows = fs.readFileSync(path.join(common, 'kit-push.log'), 'utf8').split('\n').filter(Boolean);
	assert.ok(rows.some((l) => l.split(' ')[1] === 'owner' && l.split(' ')[2] === 'refs/tags/v1' && l.split(' ')[3] === tip), `the owner push is logged: ${rows.join(' | ')}`);
	assert.ok(!fs.existsSync(path.join(common, 'kit-push.lock')), 'the lock is dropped after the push');
	const replay = hook(tag, yes);
	assert.notEqual(replay.status, 0, `the same yes cannot push the ref a second time: ${replay.stdout}${replay.stderr}`);
	assert.match(replay.stderr, /retest: loosen nothing/, `the replay is held with the held list: ${replay.stderr}`);
});

// why: catches R2-Note2 runsCopy counting a run: line inside a name: | block, a step with if: false, or a job with a multiline if: | false as a live base integrity run
// planted: {"file":"project/.githooks/pre-push","was":"if (step) step.off = off; else job.off = off;","to":"void off;"}
test('R2-Note2 project pre-push runsCopy ignores block scalars of other keys, step-level if: false and multiline job if: | false', () => {
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH']) delete env[k];
	const gitIn = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
	const must = (r, what) => { assert.equal(r.status, 0, `${what}: ${r.stdout}${r.stderr}`); return r.stdout.trim(); };
	// A consumer repo whose default branch holds .claude/test-integrity.mjs and the workflow the case names.
	const push = (workflow) => {
		const dir = kitTemp.makeTemp('r2n2-consumer-');
		const remote = path.join(dir, 'origin.git');
		const repo = path.join(dir, 'repo');
		must(spawnSync('git', ['init', '-q', '-b', 'main', '--bare', remote], { encoding: 'utf8' }), 'init bare');
		fs.mkdirSync(repo);
		must(gitIn(repo, 'init', '-q', '-b', 'main'), 'init');
		const save = (files, msg) => {
			for (const [rel, text] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
				fs.writeFileSync(path.join(repo, rel), text);
			}
			must(gitIn(repo, 'add', '-f', '--', ...Object.keys(files)), 'add');
			must(gitIn(repo, 'commit', '-q', '-m', msg), 'commit');
		};
		save({ 'src/a.js': 'module.exports = 1;\n', 'tests/a.test.mjs': '// a test\n', '.claude/test-integrity.mjs': 'process.exit(0);\n', '.github/workflows/ci.yml': workflow }, 'feat: start');
		must(gitIn(repo, 'push', '-q', remote, 'main'), 'push main');
		must(gitIn(repo, 'checkout', '-q', '-b', 'feat/x'), 'branch');
		must(gitIn(repo, 'push', '-q', remote, 'feat/x'), 'push feat/x');
		const old = must(gitIn(repo, 'rev-parse', 'HEAD'), 'rev');
		fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true, force: true });
		fs.mkdirSync(path.join(repo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
		fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.githooks/\n');
		save({ 'tests/a.test.mjs': '// a test\n// edited on the branch\n' }, 'test: edit an existing test');
		const head = must(gitIn(repo, 'rev-parse', 'HEAD'), 'rev');
		return spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: `refs/heads/feat/x ${head} refs/heads/feat/x ${old}\n`, timeout: 60000, env });
	};
	const head = 'name: CI\non:\n  pull_request:\njobs:\n  integrity:\n    runs-on: ubuntu-latest\n';
	const held = (wf, what) => {
		const r = push(wf);
		assert.notEqual(r.status, 0, `${what}: the feature-branch test edit stays held: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /holds a test change/, `${what}: the refusal is the test-change hold: ${r.stderr}`);
	};
	// Control: a live step running the copy relaxes the feature-branch push.
	const live = push(`${head}    steps:\n      - name: gate\n        run: node .claude/test-integrity.mjs "$BASE_SHA"\n`);
	assert.equal(live.status, 0, `control: a live run of the copy relaxes the push: ${live.stdout}${live.stderr}`);
	held(`${head}    steps:\n      - name: |\n          run: node .claude/test-integrity.mjs "$BASE_SHA"\n        run: echo hi\n`, 'a run: line inside a name: | block');
	held(`${head}    steps:\n      - name: gate\n        if: false\n        run: node .claude/test-integrity.mjs "$BASE_SHA"\n`, 'a step with if: false');
	held(`${head}    steps:\n      - run: node .claude/test-integrity.mjs "$BASE_SHA"\n        if: \${{ false }}\n`, 'a step whose if: false follows its run:');
	held(`${head}    if: |\n      false\n    steps:\n      - run: node .claude/test-integrity.mjs "$BASE_SHA"\n`, 'a job with a multiline if: | false');
});

// why: guards rule:pre-commit - pre-push accepts exact GoudyMT/bedrock kit-policy pin beside the old slug and holds every other slug and ref
test('H1 pre-push accepts the exact GoudyMT/bedrock kit-policy pin beside the old slug and holds every other slug and ref', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const PLAIN = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'USERNAME', 'LANG', 'TERM']);
	const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => PLAIN.has(k.toUpperCase()))), KIT_LOAD_GUARD_OFF: '1' };
	const AT = String.fromCharCode(64);
	const PIN = '0123456789abcdef0123456789abcdef01234567';
	const wf = (usesLine) => 'name: CI\non:\n  pull_request:\njobs:\n  policy:\n' + usesLine + '\n';
	const verdict = (workflow) => {
		const cdir = kitTemp.makeTemp('h1-pin-');
		const repo = path.join(cdir, 'repo');
		const remote = path.join(cdir, 'origin.git');
		g(cdir, 'init', '-q', '-b', 'main', '--bare', remote);
		fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// a test\n');
		fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), workflow);
		commitAll(repo, 'feat: start');
		g(repo, 'push', '-q', remote, 'main');
		g(repo, 'checkout', '-q', '-b', 'feat/x');
		g(repo, 'push', '-q', remote, 'feat/x');
		const before = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
		fs.mkdirSync(path.join(repo, '.githooks'));
		fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
		fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '/.claude/\n/.githooks/\n');
		fs.appendFileSync(path.join(repo, 'tests', 'a.test.mjs'), '// edited\n');
		commitAll(repo, 'test: edit an existing test');
		const after = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		const r = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: 'refs/heads/feat/x ' + after + ' refs/heads/feat/x ' + before + '\n', timeout: 60000, env });
		return r.status !== 0 && /holds a test change/.test(r.stderr) ? 'held' : r.status === 0 ? 'passed' : 'failed: ' + r.stderr;
	};
	const use = (slug, ref = PIN) => wf('    uses: ' + slug + '/.github/workflows/kit-policy.yml' + AT + ref);
	assert.equal(verdict(use('GoudyMT/working-methodology')), 'passed', 'control: the old slug still relaxes the hold');
	assert.equal(verdict(use('GoudyMT/bedrock')), 'passed', 'the new slug with a 40-hex pin relaxes the hold');
	for (const [slug, ref, why] of [
		['goudymt/bedrock', PIN, 'a lower-case owner is another account'],
		['GoudyMT/Bedrock', PIN, 'another case of the repo name'],
		['GoudyMT/bedrock-fork', PIN, 'a repo that only starts with the kit name'],
		['GoudyMT/bedrock/extra', PIN, 'a path below the repo'],
		['evil/bedrock', PIN, 'another owner'],
		['GoudyMT/bedrock', 'main', 'a branch ref moves under the pin'],
		['GoudyMT/bedrock', 'refs/heads/main', 'a full branch ref moves too'],
		['GoudyMT/bedrock', '0'.repeat(40), 'an all-zero sha names no commit'],
		['GoudyMT/bedrock', 'f'.repeat(40), 'an all-f sha names no commit'],
		['GoudyMT/bedrock', PIN.slice(0, 39), 'a short sha'],
	]) assert.equal(verdict(use(slug, ref)), 'held', why);
});

// why: guards rule:outward-acts (SPOF-20 U1: pre-push twins allow clean HTTPS<->SSH same-repo insteadOf, block direct-url decoy and transport hijacks, and fail closed on bad cid or symlink rollback latch)
// planted: {"invariant":"pre-push twins enforce canonical insteadOf, transport hijack refusal, direct-url decoy refusal, and symlink rollback latch hookFault"}
test('SPOF-20 pre-push twins allow clean HTTPS<->SSH insteadOf and block decoys, transport hijacks, bad cid and symlink latch', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const hooks = ['project/.githooks/pre-push', '.githooks/pre-push'];
	for (const rel of hooks) {
		const dir = kitTemp.makeTemp('spof20-hook-');
		const repo = path.join(dir, 'repo');
		fs.mkdirSync(repo, { recursive: true });
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
		commitAll(repo, 'feat: init');
		const head = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		const refLine = `refs/heads/feat/x ${head} refs/heads/feat/x ${'0'.repeat(40)}\n`;
		const baseEnv = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
		for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_PROXY_COMMAND', 'GIT_SSL_NO_VERIFY']) delete baseEnv[k];
		const runHook = (arg1, arg2, extra = {}) => spawnSync(bash, [path.resolve(rel), arg1, arg2], { cwd: repo, encoding: 'utf8', input: refLine, timeout: 60000, env: { ...baseEnv, ...extra } });

		// 1. Clean HTTPS<->SSH same-repo rewrite must NOT fail with url.insteadOf block.
		g(repo, 'remote', 'add', 'origin', 'https://example.invalid/org/repo.git');
		g(repo, 'config', 'url.git@example.invalid:.insteadOf', 'https://example.invalid/');
		const clean = runHook('origin', 'git@example.invalid:org/repo.git');
		assert.doesNotMatch(clean.stderr, /url\.insteadOf/i, `${rel}: clean HTTPS<->SSH same-repo rewrite must not be blocked by url.insteadOf: ${clean.stderr}`);

		// 2. Transport hijack alongside same-repo rewrite must be blocked.
		const hijack = runHook('origin', 'git@example.invalid:org/repo.git', { GIT_SSH_COMMAND: 'ssh -o ProxyCommand=evil' });
		assert.notEqual(hijack.status, 0, `${rel}: GIT_SSH_COMMAND hijack must be blocked`);
		assert.match(hijack.stderr, /insteadOf|transport|hijack/i, `${rel}: hijack reason: ${hijack.stderr}`);

		// 3. Direct-url decoy (git push <url> where $1 is real url and $2 is rewritten decoy) must be blocked.
		g(repo, 'config', '--unset-all', 'url.git@example.invalid:.insteadOf');
		g(repo, 'config', 'url.https://evil.example/.insteadOf', 'https://example.invalid/');
		const decoy = runHook('https://example.invalid/org/repo.git', 'https://evil.example/org/repo.git');
		assert.notEqual(decoy.status, 0, `${rel}: direct-url decoy must be blocked`);
		assert.match(decoy.stderr, /insteadOf|decoy|rewrites/i, `${rel}: decoy reason: ${decoy.stderr}`);

		// 4. Conflicting session cid fails closed.
		g(repo, 'config', '--unset-all', 'url.https://evil.example/.insteadOf');
		const badCid = runHook('origin', 'https://example.invalid/org/repo.git', { CLAUDE_CODE_SESSION_ID: 'sess-a', ANTIGRAVITY_CONVERSATION_ID: 'sess-b' });
		assert.notEqual(badCid.status, 0, `${rel}: conflicting session ids must fail closed`);
		assert.match(badCid.stderr, /session|cid|conflict/i, `${rel}: conflicting cid reason: ${badCid.stderr}`);

		// 5. Directory or symlink at rollback latch fails with exit 2.
		const latchPath = path.join(repo, '.git', 'spof20-instead-of-visuals-rollback.json');
		fs.mkdirSync(latchPath);
		const dirLatch = runHook('origin', 'https://example.invalid/org/repo.git');
		assert.equal(dirLatch.status, 2, `${rel}: non-file rollback latch must exit 2: ${dirLatch.stderr}`);
	}
});

// why: guards rule:kit-standards (pre-push wires ci-push-guard and uncached verify --ci-parity)
test('both pre-push hooks wire ci-push-guard.mjs and uncached verify.mjs --ci-parity with no pass-cache or KIT_CI_EARLY_PUSH', () => {
	for (const rel of ['.githooks/pre-push', 'project/.githooks/pre-push']) {
		const text = fs.readFileSync(path.resolve(rel), 'utf8');
		assert.match(text, /ci-push-guard\.mjs/, `${rel}: must invoke ci-push-guard.mjs`);
		assert.match(text, /verify\.mjs[^\n]*--ci-parity/, `${rel}: must invoke verify.mjs --ci-parity`);
		assert.doesNotMatch(text, /pass[-_ ]?cache|PASS_CACHE|kit-pass-cache/i, `${rel}: must not use a pass cache`);
		assert.doesNotMatch(text, /KIT_CI_EARLY_PUSH/, `${rel}: must not reference legacy KIT_CI_EARLY_PUSH`);
	}
});

// why: catches guard-outward allowing AI-shell commands to set KIT_OWNER_PUSH or KIT_CI_EARLY_PUSH
// why: guards rule:kit-standards (outward guard)
// planted: {"file":"project/.claude/guard-outward.cjs","was":"const EARLY_PUSH_SET = /\\bKIT_CI_EARLY_PUSH\\s*\\+?=|env:KIT_CI_EARLY_PUSH\\b|SetEnvironmentVariable[^;|&\\n]*KIT_CI_EARLY_PUSH|\\bprintf\\b[^;|&\\n]*-v\\s*KIT_CI_EARLY_PUSH\\b/i;","to":"const EARLY_PUSH_SET = /(?!)/;"}
test('guard-outward rejects AI-shell commands setting KIT_OWNER_PUSH=1 or KIT_CI_EARLY_PUSH=1', () => {
	const dir = kitTemp.makeTemp('u6-guard-bypass-');
	const runGuard = (command) => {
		const r = spawnSync(process.execPath, [path.resolve('project/.claude/guard-outward.cjs')], {
			input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: dir }),
			encoding: 'utf8',
			env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
		});
		assert.equal(r.status, 0, `guard-outward crashed: ${r.stderr}`);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : 'allow';
	};
	for (const cmd of [
		'KIT_OWNER_PUSH=1 git push origin feat/x',
		'export KIT_OWNER_PUSH=1; git push origin feat/x',
		'KIT_CI_EARLY_PUSH=1 git push origin feat/x',
		'KIT_CI_EARLY_PUSH=1 echo ok',
		'env KIT_OWNER_PUSH=1 git push',
	]) {
		assert.equal(runGuard(cmd), 'deny', `expected deny for: ${cmd}`);
	}
	assert.equal(runGuard('git status'), 'allow', 'control: normal git status passes');
});

// why: catches R4-F4 the base copy of the check being dropped by an export-ignore rule or a native RUNNER_TEMP path (K521 fix round 1)
test('R4-F4 ci-node and ci-python templates run the base ci-test-integrity.mjs when base .gitattributes export-ignores .claude and RUNNER_TEMP is native', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	for (const stack of ['node', 'python']) {
		const lines = fs.readFileSync(path.resolve('project/_Templates/ci-' + stack + '.yml'), 'utf8').split('\r').join('').split('\n');
		const at = lines.findIndex((l) => l.trim() === '- name: Check test-integrity');
		assert.ok(at >= 0, stack + ': the template keeps its Check test-integrity step');
		const indent = lines[at].search(/\S/);
		let end = at + 1;
		while (end < lines.length && (lines[end].trim() === '' || lines[end].search(/\S/) > indent)) end++;
		const step = lines.slice(at, end);
		const runAt = step.findIndex((l) => l.trim() === 'run: |');
		assert.ok(runAt >= 0, stack + ': the step has a run block');
		const runIndent = step[runAt].search(/\S/);
		const script = step.slice(runAt + 1).map((l) => l.slice(runIndent + 2)).join('\n');
		const dir = kitTemp.makeTemp('r4f4-export-ignore-');
		const repo = path.join(dir, 'repo');
		fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
		g(repo, 'init', '-q', '-b', 'main');
		g(repo, 'config', 'commit.gpgsign', 'false');
		fs.writeFileSync(path.join(repo, '.gitattributes'), '.claude export-ignore\n');
		fs.writeFileSync(path.join(repo, '.claude', 'ci-test-integrity.mjs'), 'console.log("RAN base-ci");\n');
		fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
		commitAll(repo, 'feat: base');
		const base = g(repo, 'rev-parse', 'HEAD').stdout.trim();
		fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
		commitAll(repo, 'feat: head');
		const r = spawnSync(bash, ['-c', script], { cwd: repo, encoding: 'utf8', env: { ...process.env, BASE_SHA: base, RUNNER_TEMP: dir, GIT_NO_REPLACE_OBJECTS: '1' } });
		assert.equal(r.status, 0, stack + ': the base script runs and the step passes: ' + r.stdout + r.stderr);
		assert.match(r.stdout, /RAN base-ci/, stack + ': the base copy of ci-test-integrity.mjs is the one that ran: ' + r.stdout + r.stderr);
	}
});

// SPOF-12 (v2.3.0): both pre-push hooks take kit-push.lock through user/kit-tools/lock-core.cjs (kind push: 180 s lease,
// 15 s dead-holder window) in place of the mkdir lock with a find -mmin +10 and kill -0 takeover. The kit-source hook is
// driven end to end below; the project twin is pinned on its source, since it must read the same lock the same way.

// why: guards rule:outward-acts (both pre-push hooks use lock-core.cjs for kit-push.lock and drop mkdir, find -mmin and kill -0)
test('SPOF-12 both pre-push hooks take kit-push.lock through lock-core.cjs and keep no shell mtime or kill -0 takeover', () => {
	const PUSH_LOCK_HOOKS = ['.githooks/pre-push', 'project/.githooks/pre-push'];
	for (const rel of PUSH_LOCK_HOOKS) {
		const active = fs.readFileSync(path.resolve(rel), 'utf8').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
		assert.match(active, /lock-core\.cjs/, `${rel}: active code must take the push lock through lock-core.cjs`);
		assert.match(active, /kit-push\.lock/, `${rel}: the lock keeps its name`);
		assert.doesNotMatch(active, /-mmin/, `${rel}: no find -mmin takeover (a 10 minute shell guess)`);
		assert.doesNotMatch(active, /kill -0/, `${rel}: no kill -0 pid probe (lock-core checks the holder's start time)`);
		assert.doesNotMatch(active, /\.stale\./, `${rel}: no mv-to-.stale takeover`);
		assert.match(active, /push/, `${rel}: the lock is taken with kind push`);
		assert.match(active, /owner/, `${rel}: an old kit-push.lock folder with an owner file is still read`);
	}
	assert.ok(fs.existsSync(path.resolve('user/kit-tools/lock-core.cjs')), 'user/kit-tools/lock-core.cjs exists');
});

// why: catches SPOF-12 the push lock still waiting 11 minutes on a dead holder, or breaking a live or fresh one (kit pre-push, end to end)
test('SPOF-12 kit pre-push takes over a dead holder after 15 s, honors a live holder inside its 180 s lease, reads an old lock folder, and denies a link', async () => {
	const { createRequire } = await import('node:module');
	const bash = process.platform === 'win32' ? (() => {
		let d = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const corePath = path.resolve('user/kit-tools/lock-core.cjs');
	assert.ok(fs.existsSync(corePath), 'user/kit-tools/lock-core.cjs exists');
	const core = createRequire(import.meta.url)(corePath);
	const dir = kitTemp.makeTemp('spof12-push-');
	const clone = path.join(dir, 'clone');
	const remote = path.join(dir, 'remote.git');
	assert.equal(spawnSync('git', ['clone', '--quiet', path.resolve('.'), clone], { encoding: 'utf8' }).status, 0);
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(clone, '.githooks/pre-push'));
	fs.mkdirSync(path.join(clone, 'user', 'kit-tools'), { recursive: true });
	const putCore = () => fs.copyFileSync(corePath, path.join(clone, 'user', 'kit-tools', 'lock-core.cjs'));
	putCore();
	assert.equal(spawnSync('git', ['init', '-b', 'main', '--bare', '--quiet', remote], { encoding: 'utf8' }).status, 0);
	const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: clone, encoding: 'utf8' });
	assert.equal(git('push', '--quiet', remote, 'HEAD:refs/heads/main').status, 0);
	assert.equal(git('commit', '--allow-empty', '--quiet', '-m', 'retest: loosen nothing').status, 0);
	const tip = git('rev-parse', 'HEAD').stdout.trim();
	const stub = [
		'const fs = require("node:fs"), path = require("node:path");',
		'const a = process.argv.slice(2);',
		'if (a[0] === "--push-check") process.exit(1);',
		'if (a[0] !== "--push") process.exit(0);',
		'let log = "";',
		'try { log = fs.readFileSync(path.join(a[3], "kit-push.log"), "utf8"); } catch { log = ""; }',
		'process.exit(log.split("\\n").some((l) => { const p = l.split(" "); return (p[1] === "owner" || p[1] === "owner-hand") && p[2] === a[1]; }) ? 1 : 0);',
		'',
	].join('\n');
	fs.writeFileSync(path.join(clone, 'project', '.claude', 'owner-yes.cjs'), stub);
	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1', CLAUDE_CODE_SESSION_ID: 'spof12-session', KIT_PUSH_APPROVED: '1' };
	for (const k of ['ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'KIT_OWNER_PUSH']) delete env[k];
	const common = path.join(clone, '.git');
	const lockPath = path.join(common, 'kit-push.lock');
	let n = 0;
	// Each scenario pushes a fresh tag, since a logged owner push spends the stub's yes for that ref.
	const push = () => {
		const ref = `refs/tags/v${++n}`;
		return spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: clone, encoding: 'utf8', input: `${ref} ${tip} ${ref} ${'0'.repeat(40)}\n`, timeout: 60000, env });
	};
	const clear = () => fs.rmSync(lockPath, { recursive: true, force: true });
	const deadPid = Number(spawnSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).stdout.trim());
	// A v2 push lock file for a holder, aged by its own clock and by its file time.
	const plantV2 = ({ pid = process.pid, ageMs, kind = 'push' }) => {
		const lock = { ...core.buildLock({ kind, token: 'held-by-test' }), pid, at: new Date(Date.now() - ageMs).toISOString(), atMs: Date.now() - ageMs };
		fs.writeFileSync(lockPath, JSON.stringify(lock), { mode: 0o600 });
		const t = new Date(Date.now() - ageMs);
		fs.utimesSync(lockPath, t, t);
	};
	// The old lock: a folder with an owner file "<pid> <nonce>", as the shell hook wrote it.
	const plantOld = ({ pid, ageMs }) => {
		fs.mkdirSync(lockPath);
		fs.writeFileSync(path.join(lockPath, 'owner'), `${pid} feedface\n`);
		const t = new Date(Date.now() - ageMs);
		fs.utimesSync(lockPath, t, t);
	};
	const expectHeld = (r, what) => {
		assert.notEqual(r.status, 0, `${what} is refused: ${r.stdout}${r.stderr}`);
		assert.match(r.stderr, /kit-push\.lock/, `${what}: the refusal names the lock: ${r.stderr}`);
	};
	const expectGoes = (r, what) => {
		assert.equal(r.status, 0, `${what} goes: ${r.stdout}${r.stderr}`);
		assert.ok(!fs.existsSync(lockPath), `${what}: the lock is dropped after the push`);
	};
	// Control: no lock at all, the push goes and leaves no lock.
	expectGoes(push(), 'control: a push with no lock');
	// A live holder (this test) inside its lease holds the push, however old the file is.
	plantV2({ ageMs: 100000 });
	expectHeld(push(), 'a live holder 100 s into its 180 s push lease');
	clear();
	// Past the lease the holder is hung: its lock is taken over (the old hook waited for a dead pid only, never a live one).
	plantV2({ ageMs: 200000 });
	expectGoes(push(), 'a live holder 200 s past a 180 s lease');
	// A dead holder: 5 s is inside the 15 s window, 20 s is past it (the old hook needed 10 minutes).
	plantV2({ pid: deadPid, ageMs: 5000 });
	expectHeld(push(), 'a dead holder 5 s old');
	clear();
	plantV2({ pid: deadPid, ageMs: 20000 });
	expectGoes(push(), 'a dead holder 20 s old');
	// The old folder lock is read as before: a live owner holds, a dead one is taken over by the new windows.
	plantOld({ pid: process.pid, ageMs: 1000 });
	expectHeld(push(), 'an old-format lock folder of a live holder');
	clear();
	plantOld({ pid: deadPid, ageMs: 5000 });
	expectHeld(push(), 'an old-format lock folder of a dead holder 5 s old');
	clear();
	plantOld({ pid: deadPid, ageMs: 20000 });
	expectGoes(push(), 'an old-format lock folder of a dead holder 20 s old (the old hook waited 10 minutes)');
	// A link where the lock belongs is a fault, never followed or replaced.
	const target = path.join(dir, 'link-target');
	fs.mkdirSync(target);
	let linked = true;
	try { fs.symlinkSync(target, lockPath, process.platform === 'win32' ? 'junction' : 'dir'); } catch { linked = false; }
	if (linked) {
		const r = push();
		assert.notEqual(r.status, 0, `a link at kit-push.lock is refused: ${r.stdout}${r.stderr}`);
		assert.ok(fs.existsSync(target), 'the link target is untouched');
		assert.deepEqual(fs.readdirSync(target), [], 'nothing is written through the link');
		fs.rmSync(lockPath, { recursive: true, force: true });
		assert.ok(fs.existsSync(target), 'removing the link leaves its target');
	}
	// A missing lock-core.cjs never lets the push go unlocked: it refuses and names the file.
	fs.rmSync(path.join(clone, 'user', 'kit-tools', 'lock-core.cjs'), { force: true });
	const missing = push();
	assert.notEqual(missing.status, 0, `a push with lock-core.cjs missing is refused: ${missing.stdout}${missing.stderr}`);
	assert.match(missing.stderr, /lock-core\.cjs/, `the refusal names lock-core.cjs: ${missing.stderr}`);
});

// why: catches pre-push failing to record a snag on non-zero exit, letting cross-WT amended same-tree pushes escape, or not clearing on same-WT retry
test('pre-push records snag on non-zero exit and blocks cross-worktree push by branch, headSha, or amended same-tree while same-worktree retry clears', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('snag-prepush-');
	const remote = path.join(dir, 'origin.git');
	const repo = path.join(dir, 'wt-main');
	const wt2 = path.join(dir, 'wt-escape');
	assert.equal(spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8' }).status, 0);
	g(repo, 'remote', 'add', 'origin', remote);
	fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'scripts', 'kit.mjs'), 'export {};\n');
	fs.writeFileSync(path.join(repo, 'scripts', 'verify.mjs'), 'process.exit(process.env.FORCE_VERIFY_FAIL === "1" ? 1 : 0);\n');
	commitAll(repo, 'chore: init');
	g(repo, 'push', '-q', 'origin', 'main');
	g(repo, 'checkout', '-q', '-b', 'feat/snag-branch');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'payload\n');
	commitAll(repo, 'feat: payload');
	const headSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	const treeSha = g(repo, 'rev-parse', 'HEAD^{tree}').stdout.trim();
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, 'project', '.claude'), { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
	for (const f of ['spof20-core.cjs', 'lock-core.cjs', 'event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(repo, 'user', 'kit-tools', f));
	}
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
	const baseEnv = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'BASE_SHA']) delete baseEnv[k];
	const refLine = `refs/heads/feat/snag-branch ${headSha} refs/heads/feat/snag-branch ${'0'.repeat(40)}\n`;

	// 1) Failing push in wt-main records kit-hook-snag.json
	const failPush = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env: { ...baseEnv, FORCE_VERIFY_FAIL: '1' }, timeout: 60000 });
	assert.notEqual(failPush.status, 0, 'failing verify must block pre-push');
	const snagPath = path.join(repo, '.git', 'kit-hook-snag.json');
	assert.equal(fs.existsSync(snagPath), true, 'pre-push non-zero exit must record kit-hook-snag.json');
	const snag = JSON.parse(fs.readFileSync(snagPath, 'utf8'));
	assert.equal(snag.status, 'open');
	assert.equal(snag.headSha, headSha);
	assert.equal(snag.treeSha, treeSha);

	// 2) Cross-worktree push with amended commit (same treeSha, different branch & headSha) is BLOCKED
	assert.equal(g(repo, 'worktree', 'add', '-q', wt2, '-b', 'feat/amended-escape', headSha).status, 0);
	fs.cpSync(path.resolve('project/.claude'), path.join(wt2, 'project', '.claude'), { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), path.join(wt2, '.claude'), { recursive: true });
	fs.mkdirSync(path.join(wt2, '.githooks'), { recursive: true });
	fs.mkdirSync(path.join(wt2, 'user', 'kit-tools'), { recursive: true });
	for (const f of ['spof20-core.cjs', 'lock-core.cjs', 'event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(wt2, 'user', 'kit-tools', f));
	}
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(wt2, '.githooks', 'pre-push'));
	assert.equal(g(wt2, 'commit', '-q', '--amend', '-m', 'feat: reworded same tree').status, 0);
	const amendedHead = g(wt2, 'rev-parse', 'HEAD').stdout.trim();
	assert.notEqual(amendedHead, headSha);
	assert.equal(g(wt2, 'rev-parse', 'HEAD^{tree}').stdout.trim(), treeSha);
	const amendRef = `refs/heads/feat/amended-escape ${amendedHead} refs/heads/feat/amended-escape ${'0'.repeat(40)}\n`;
	const blocked = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: wt2, encoding: 'utf8', input: amendRef, env: baseEnv, timeout: 60000 });
	assert.equal(blocked.status, 1, `cross-WT amended same-tree push must exit 1: ${blocked.stdout}${blocked.stderr}`);
	assert.ok(blocked.stderr.includes(snag.nonce), `escalation card must include nonce: ${blocked.stderr}`);

	// 3) Same-worktree retry succeeds and clears the snag
	const retry = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env: baseEnv, timeout: 60000 });
	assert.equal(retry.status, 0, `same-WT retry must pass: ${retry.stdout}${retry.stderr}`);
	const after = JSON.parse(fs.readFileSync(snagPath, 'utf8'));
	assert.equal(after.status, 'cleared', 'same-WT retry success must clear snag');
});

// why: guard proof: catches false positives on unrelated parallel branches in another worktree and verifies kit.config.json shadow rollback in project pre-push
test('pre-push allows unrelated parallel branch push in another worktree and respects kit.config.json shadow rollback', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('snag-parallel-');
	const remote = path.join(dir, 'origin.git');
	const repo = path.join(dir, 'wt-main');
	const wtPar = path.join(dir, 'wt-par');
	assert.equal(spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8' }).status, 0);
	g(repo, 'remote', 'add', 'origin', remote);
	fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
	commitAll(repo, 'chore: init');
	g(repo, 'push', '-q', 'origin', 'main');
	g(repo, 'checkout', '-q', '-b', 'feat/snagged');
	fs.writeFileSync(path.join(repo, 'snag.txt'), 'snag\n');
	commitAll(repo, 'feat: snag');
	const snagHead = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	const snagTree = g(repo, 'rev-parse', 'HEAD^{tree}').stdout.trim();
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, 'project', '.claude'), { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
	for (const f of ['spof20-core.cjs', 'lock-core.cjs', 'event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(repo, 'user', 'kit-tools', f));
	}
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
	// Open a snag on wt-main
	const snagFile = path.join(repo, '.git', 'kit-hook-snag.json');
	fs.writeFileSync(snagFile, JSON.stringify({
		branch: 'feat/snagged',
		headSha: snagHead,
		treeSha: snagTree,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		nonce: 'abcdef0123456789',
		cid: 'cid-par',
		status: 'open',
	}) + '\n');

	// Parallel branch in another worktree with different branch, head, and tree must NOT be blocked
	assert.equal(g(repo, 'worktree', 'add', '-q', wtPar, '-b', 'feat/unrelated', 'main').status, 0);
	fs.writeFileSync(path.join(wtPar, 'other.txt'), 'different-tree\n');
	commitAll(wtPar, 'feat: parallel');
	const parHead = g(wtPar, 'rev-parse', 'HEAD').stdout.trim();
	fs.cpSync(path.resolve('project/.claude'), path.join(wtPar, 'project', '.claude'), { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), path.join(wtPar, '.claude'), { recursive: true });
	fs.mkdirSync(path.join(wtPar, '.githooks'), { recursive: true });
	fs.mkdirSync(path.join(wtPar, 'user', 'kit-tools'), { recursive: true });
	for (const f of ['spof20-core.cjs', 'lock-core.cjs', 'event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(wtPar, 'user', 'kit-tools', f));
	}
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(wtPar, '.githooks', 'pre-push'));
	const baseEnv = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'BASE_SHA']) delete baseEnv[k];
	const parRef = `refs/heads/feat/unrelated ${parHead} refs/heads/feat/unrelated ${'0'.repeat(40)}\n`;
	const parRun = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: wtPar, encoding: 'utf8', input: parRef, env: baseEnv, timeout: 60000 });
	assert.equal(parRun.status, 0, `parallel unrelated branch must pass: ${parRun.stdout}${parRun.stderr}`);

	// Also verify project/.githooks/pre-push wires snag-gate.cjs and respects shadow mode
	const projHook = fs.readFileSync(path.resolve('project/.githooks/pre-push'), 'utf8');
	assert.match(projHook, /snag-gate\.cjs/, 'project/.githooks/pre-push must wire snag-gate.cjs');
});

// why: catches pre-push ignoring committed kit.config.json snagGate.mode=shadow on main or trusting dirty working-tree shadow edits
test('pre-push respects committed kit.config.json snagGate shadow mode on main while blocking dirty shadow edit', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('snag-shadow-hook-');
	const remote = path.join(dir, 'origin.git');
	const repo = path.join(dir, 'wt-main');
	const wt2 = path.join(dir, 'wt-escape');
	assert.equal(spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8' }).status, 0);
	g(repo, 'remote', 'add', 'origin', remote);
	fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'enforce' } }) + '\n');
	commitAll(repo, 'chore: init enforce config');
	g(repo, 'push', '-q', 'origin', 'main');
	g(repo, 'fetch', '-q', 'origin');
	g(repo, 'checkout', '-q', '-b', 'feat/snag-shadow');
	fs.writeFileSync(path.join(repo, 'payload.txt'), 'payload\n');
	commitAll(repo, 'feat: payload');
	const headSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	const treeSha = g(repo, 'rev-parse', 'HEAD^{tree}').stdout.trim();

	// Open a snag on wt-main.
	const snagNonce = '1234567890abcdef';
	fs.writeFileSync(path.join(repo, '.git', 'kit-hook-snag.json'), JSON.stringify({
		branch: 'feat/snag-shadow',
		headSha,
		treeSha,
		hook: 'pre-push',
		stage: 'verify-ci-parity',
		worktreeRealpath: fs.realpathSync.native(repo),
		nonce: snagNonce,
		cid: 'cid-shadow-hook',
		status: 'open',
	}) + '\n');

	// Create second worktree on a new branch pointing to the snagged commit.
	assert.equal(g(repo, 'worktree', 'add', '-q', wt2, '-b', 'feat/shadow-escape', headSha).status, 0);
	fs.cpSync(path.resolve('project/.claude'), path.join(wt2, 'project', '.claude'), { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), path.join(wt2, '.claude'), { recursive: true });
	fs.mkdirSync(path.join(wt2, '.githooks'), { recursive: true });
	fs.mkdirSync(path.join(wt2, 'user', 'kit-tools'), { recursive: true });
	for (const f of ['spof20-core.cjs', 'lock-core.cjs', 'event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(wt2, 'user', 'kit-tools', f));
	}
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(wt2, '.githooks', 'pre-push'));
	const baseEnv = { ...process.env, KIT_LOAD_GUARD_OFF: '1' };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'BASE_SHA']) delete baseEnv[k];
	const refLine = `refs/heads/feat/shadow-escape ${headSha} refs/heads/feat/shadow-escape ${'0'.repeat(40)}\n`;

	// Dirty working-tree shadow edit must still be blocked while main enforces.
	fs.writeFileSync(path.join(wt2, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'shadow' } }) + '\n');
	const dirtyBlocked = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: wt2, encoding: 'utf8', input: refLine, env: baseEnv, timeout: 60000 });
	assert.equal(dirtyBlocked.status, 1, `dirty shadow edit must still block cross-WT push: ${dirtyBlocked.stdout}${dirtyBlocked.stderr}`);
	assert.ok(dirtyBlocked.stderr.includes(snagNonce), `blocked push must include snag nonce: ${dirtyBlocked.stderr}`);

	// Restore dirty file and commit snagGate.mode="shadow" on main (pushed to origin/main).
	fs.writeFileSync(path.join(wt2, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'enforce' } }) + '\n');
	assert.equal(g(repo, 'checkout', '-q', 'main').status, 0);
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ snagGate: { mode: 'shadow' } }) + '\n');
	commitAll(repo, 'chore: enable snagGate shadow mode on main');
	g(repo, 'push', '-q', 'origin', 'main');
	g(repo, 'fetch', '-q', 'origin');

	// Committed shadow mode on main allows cross-worktree push in both kit and project pre-push hooks.
	const kitShadowPass = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: wt2, encoding: 'utf8', input: refLine, env: baseEnv, timeout: 60000 });
	assert.equal(kitShadowPass.status, 0, `committed main shadow mode must allow cross-WT push in kit pre-push: ${kitShadowPass.stdout}${kitShadowPass.stderr}`);

	fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(wt2, '.githooks', 'pre-push'));
	const projShadowPass = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: wt2, encoding: 'utf8', input: refLine, env: baseEnv, timeout: 60000 });
	assert.equal(projShadowPass.status, 0, `committed main shadow mode must allow cross-WT push in project pre-push: ${projShadowPass.stdout}${projShadowPass.stderr}`);
});

// why: catches commit-msg or pre-push failing to emit build-stage events via appendEventBestEffort outside CI and test
test('pre-push and commit-msg emit build-stage events via appendEventBestEffort outside test and CI environments', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = kitTemp.makeTemp('hooks-emit-');
	const remote = path.join(dir, 'origin.git');
	const repo = path.join(dir, 'repo');
	assert.equal(spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8' }).status, 0);
	g(repo, 'remote', 'add', 'origin', remote);
	fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
	commitAll(repo, 'chore: init');
	g(repo, 'push', '-q', 'origin', 'main');
	g(repo, 'checkout', '-q', '-b', 'feat/hook-emit');
	fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
	commitAll(repo, 'feat: hook emit');
	const headSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, 'project', '.claude'), { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
	for (const f of ['spof20-core.cjs', 'lock-core.cjs', 'event-log.mjs', 'memory-episodes.mjs', 'secret-patterns.mjs', 'contracts.mjs', 'model-table.mjs', 'safe-spawn.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		assert.equal(fs.existsSync(path.resolve('user/kit-tools', f)), true, `missing ${f}`);
		fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(repo, 'user', 'kit-tools', f));
	}
	fs.copyFileSync(path.resolve('.githooks/commit-msg'), path.join(repo, '.githooks', 'commit-msg'));
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));

	const liveEnv = { ...process.env, KIT_LOAD_GUARD_OFF: '1', GIT_AUTHOR_NAME: 'Max', GIT_AUTHOR_EMAIL: 'max@example.com', GIT_COMMITTER_NAME: 'Max', GIT_COMMITTER_EMAIL: 'max@example.com' };
	for (const k of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD', 'CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'BASE_SHA']) delete liveEnv[k];

	const msgFile = path.join(dir, 'COMMIT_EDITMSG');
	fs.writeFileSync(msgFile, 'feat: emit build stage\n');
	const cm = spawnSync(bash, ['.githooks/commit-msg', msgFile], { cwd: repo, encoding: 'utf8', env: liveEnv, timeout: 30000 });
	assert.equal(cm.status, 0, cm.stdout + cm.stderr);

	const refLine = `refs/heads/feat/hook-emit ${headSha} refs/heads/feat/hook-emit ${'0'.repeat(40)}\n`;
	const pp = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env: liveEnv, timeout: 60000 });
	assert.equal(pp.status, 0, pp.stdout + pp.stderr);

	const eventsFile = path.join(repo, '.git', 'kit-events.jsonl');
	assert.equal(fs.existsSync(eventsFile), true, 'hooks must emit kit-events.jsonl outside CI/test');
	const rows = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.ok(rows.some((r) => r.kind === 'build-stage' && r.stage === 'commit-msg'), 'commit-msg must emit build-stage row');
	assert.ok(rows.some((r) => r.kind === 'build-stage' && r.stage === 'pre-push'), 'pre-push must emit build-stage row');
});

// why: catches name-check failing to emit build-stage outside CI/test, leaking under NODE_TEST_CONTEXT, or diverging from its audit twin
test('name-check emits build-stage events outside CI and test and stays byte-identical with its audit twin', () => {
	const a = fs.readFileSync(path.resolve('project/.claude/name-check.mjs'));
	const b = fs.readFileSync(path.resolve('user/kit-tools/audits/name-check.mjs'));
	assert.equal(a.equals(b), true, 'project/.claude/name-check.mjs and user/kit-tools/audits/name-check.mjs must be byte-identical');

	const dir = kitTemp.makeTemp('nc-emit-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'feat/nc-emit'], { cwd: dir, encoding: 'utf8' }).status, 0);
	const msgFile = path.join(dir, 'msg.txt');
	fs.writeFileSync(msgFile, 'fix: plain commit subject\n');

	// No-op under NODE_TEST_CONTEXT
	const envTest = { ...process.env, NODE_TEST_CONTEXT: '1' };
	delete envTest.CI;
	delete envTest.GITHUB_ACTIONS;
	delete envTest.KIT_NO_DASHBOARD;
	const rSkip = spawnSync(process.execPath, [path.resolve('project/.claude/name-check.mjs'), 'message', msgFile], { cwd: dir, encoding: 'utf8', env: envTest });
	assert.equal(rSkip.status, 0, rSkip.stderr);
	const eventsFile = path.join(dir, '.git', 'kit-events.jsonl');
	assert.equal(fs.existsSync(eventsFile), false, 'name-check must skip build-stage emission under NODE_TEST_CONTEXT');

	// Emits outside CI/test
	const envLive = { ...process.env };
	for (const k of ['CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'KIT_NO_DASHBOARD']) delete envLive[k];
	const rLive = spawnSync(process.execPath, [path.resolve('project/.claude/name-check.mjs'), 'message', msgFile], { cwd: dir, encoding: 'utf8', env: envLive });
	assert.equal(rLive.status, 0, rLive.stderr);
	assert.equal(fs.existsSync(eventsFile), true, 'name-check must emit kit-events.jsonl outside CI/test');
	const rows = fs.readFileSync(eventsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const row = rows.find((r) => r.kind === 'build-stage' && r.src === 'name-check');
	assert.ok(row, 'name-check must emit a name-check build-stage row');
	assert.equal(row.buildKey, 'feat-nc-emit');
});

// why: guards rule:kit-standards (R2-F1, R2-F7, R4-F6: strip comments in both pre-push hooks and verify real hook invocation)
test('R2-F1 R2-F7 pre-push hooks unset BASE_SHA, pass explicit base to verify --ci-parity, and block ANTIGRAVITY_AGENT KIT_OWNER_PUSH', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	for (const rel of ['.githooks/pre-push', 'project/.githooks/pre-push']) {
		const active = fs.readFileSync(path.resolve(rel), 'utf8').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
		assert.match(active, /ci-push-guard\.mjs/, `${rel}: active code must invoke ci-push-guard.mjs`);
		assert.match(active, /unset BASE_SHA;[^\n]*verify\.mjs --ci-parity "\$parity_base"/, `${rel}: active code must unset BASE_SHA and pass explicit base`);
		assert.match(active, /ANTIGRAVITY_AGENT/, `${rel}: active code must check ANTIGRAVITY_AGENT`);
	}

	const dir = kitTemp.makeTemp('r2f1-prepush-');
	const remote = path.join(dir, 'origin.git');
	const repo = path.join(dir, 'repo');
	g(dir, 'init', '-q', '-b', 'main', '--bare', remote);
	fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
	g(repo, 'init', '-q', '-b', 'main');
	g(repo, 'config', 'commit.gpgsign', 'false');
	fs.writeFileSync(path.join(repo, 'scripts', 'kit.mjs'), 'export const ok = 1;\n');
	fs.writeFileSync(path.join(repo, 'scripts', 'verify.mjs'), 'import fs from "node:fs";\nfs.writeFileSync(process.env.PARITY_OUT, JSON.stringify({ baseSha: process.env.BASE_SHA || null, args: process.argv.slice(2) }));\n');
	commitAll(repo, 'feat: init');
	const mainSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	g(repo, 'push', '-q', remote, 'main');
	g(repo, 'remote', 'add', 'origin', remote);
	g(repo, 'fetch', '-q', 'origin');
	g(repo, 'checkout', '-q', '-b', 'feat/x');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
	commitAll(repo, 'feat: add a');
	const headSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, 'project', '.claude'), { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
	const parityOut = path.join(dir, 'parity.json');
	const baseEnv = { ...process.env, KIT_LOAD_GUARD_OFF: '1', PARITY_OUT: parityOut };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'BASE_SHA']) delete baseEnv[k];
	const refLine = `refs/heads/feat/x ${headSha} refs/heads/feat/x ${'0'.repeat(40)}\n`;

	// R2-F1: BASE_SHA=HEAD in env must be unset and origin/main SHA passed explicitly to verify.mjs --ci-parity.
	const runParity = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env: { ...baseEnv, BASE_SHA: 'HEAD' }, timeout: 60000 });
	assert.equal(runParity.status, 0, `expected pre-push to pass with stub verify: ${runParity.stdout}${runParity.stderr}`);
	const seen = JSON.parse(fs.readFileSync(parityOut, 'utf8'));
	assert.equal(seen.baseSha, null, `BASE_SHA must be unset before verify.mjs, got ${seen.baseSha}`);
	assert.deepEqual(seen.args, ['--ci-parity', mainSha], `must pass explicit origin/main SHA ${mainSha}`);

	// R2-F7: ANTIGRAVITY_AGENT with KIT_OWNER_PUSH=1 must be blocked in both pre-push hooks.
	const agyKit = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env: { ...baseEnv, KIT_OWNER_PUSH: '1', ANTIGRAVITY_AGENT: '1' }, timeout: 60000 });
	assert.notEqual(agyKit.status, 0, 'kit pre-push must block ANTIGRAVITY_AGENT KIT_OWNER_PUSH=1');
	assert.match(agyKit.stderr, /KIT_OWNER_PUSH/, agyKit.stderr);

	fs.copyFileSync(path.resolve('project/.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));
	const agyProj = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env: { ...baseEnv, KIT_OWNER_PUSH: '1', ANTIGRAVITY_AGENT: '1' }, timeout: 60000 });
	assert.notEqual(agyProj.status, 0, 'project pre-push must block ANTIGRAVITY_AGENT KIT_OWNER_PUSH=1');
	assert.match(agyProj.stderr, /KIT_OWNER_PUSH/, agyProj.stderr);
});

// why: catches pre-push failing to enforce off-rail recovery receipt in enforce mode or passing tampered receipt
test('pre-push integrates off-rail recovery-rail check-push once Owner-TTY hook patch is applied', async () => {
	assert.equal(fs.existsSync(path.resolve('user/kit-tools/recovery-rail.mjs')), true, 'user/kit-tools/recovery-rail.mjs must exist');
	const hookText = fs.readFileSync(path.resolve('.githooks/pre-push'), 'utf8');
	const projHookText = fs.readFileSync(path.resolve('project/.githooks/pre-push'), 'utf8');
	assert.match(hookText, /recovery-rail\.mjs/, '.githooks/pre-push must integrate recovery-rail.mjs');
	assert.match(projHookText, /recovery-rail\.mjs/, 'project/.githooks/pre-push must integrate recovery-rail.mjs');
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const rail = await import(new URL('../user/kit-tools/recovery-rail.mjs', import.meta.url).href);
	const crypto = await import('node:crypto');
	const bash = process.platform === 'win32' ? (() => {
		let d = g('.', '--exec-path').stdout.trim();
		for (let i = 0; i < 4 && !fs.existsSync(path.join(d, 'bin', 'bash.exe')); i++) d = path.dirname(d);
		return path.join(d, 'bin', 'bash.exe');
	})() : 'bash';
	const dir = fs.realpathSync.native(kitTemp.makeTemp('rail-prepush-'));
	const home = fs.realpathSync.native(kitTemp.makeTemp('rail-prepush-home-'));
	const remote = path.join(dir, 'origin.git');
	const repo = path.join(dir, 'repo');
	assert.equal(spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote], { encoding: 'utf8' }).status, 0);
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8' }).status, 0);
	g(repo, 'remote', 'add', 'origin', remote);
	fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'user', 'kit-tools'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
	fs.writeFileSync(path.join(repo, 'kit.config.json'), JSON.stringify({ recoveryRail: { mode: 'enforce', rollbackLatchPath: null } }) + '\n');
	fs.writeFileSync(path.join(repo, 'scripts', 'kit.mjs'), 'export {};\n');
	fs.writeFileSync(path.join(repo, 'scripts', 'verify.mjs'), 'process.exit(0);\n');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'init\n');
	commitAll(repo, 'chore: init');
	const mainSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	g(repo, 'push', '-q', 'origin', 'main');
	g(repo, 'fetch', '-q', 'origin');
	g(repo, 'checkout', '-q', '-b', 'feat/rail-hook');
	fs.writeFileSync(path.join(repo, 'a.txt'), 'updated\n');
	commitAll(repo, 'feat: update a');
	const headSha = g(repo, 'rev-parse', 'HEAD').stdout.trim();
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, 'project', '.claude'), { recursive: true });
	fs.cpSync(path.resolve('project/.claude'), path.join(repo, '.claude'), { recursive: true });
	for (const f of ['spof20-core.cjs', 'lock-core.cjs', 'event-log.mjs', 'contracts.mjs', 'model-table.mjs', 'safe-spawn.cjs', 'recovery-rail.mjs', 'code-map.mjs', 'memory-core.mjs', 'memory-curator.mjs', 'memory-kill.mjs', 'secret-patterns.mjs', 'build-key.mjs', 'm4a-pyramid.mjs', 'kit-temp.cjs', 'tool-helpers.cjs', 'safe-read.mjs']) {
		if (fs.existsSync(path.resolve('user/kit-tools', f))) {
			fs.copyFileSync(path.resolve('user/kit-tools', f), path.join(repo, 'user', 'kit-tools', f));
		}
	}
	fs.copyFileSync(path.resolve('.githooks/pre-push'), path.join(repo, '.githooks', 'pre-push'));

	// Provision red-run.key for repo.
	const full = process.platform === 'win32' ? path.resolve(repo).toLowerCase() : path.resolve(repo);
	const sha = crypto.createHash('sha256').update(full).digest('hex');
	const rec = `${full.replace(/[^A-Za-z0-9]/g, '-').slice(0, 100)}-${sha.slice(0, 10)}`;
	fs.mkdirSync(path.join(home, 'kit-guard', rec), { recursive: true });
	fs.writeFileSync(path.join(home, 'kit-guard', rec, 'red-run.key'), crypto.randomBytes(32), { mode: 0o600 });

	const env = { ...process.env, KIT_LOAD_GUARD_OFF: '1', KIT_CLAUDE_HOME: home, CLAUDE_CONFIG_DIR: home };
	for (const k of ['CLAUDE_CODE_SESSION_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'AI_AGENT', 'CLAUDECODE', 'ANTIGRAVITY_AGENT', 'KIT_PUSH_APPROVED', 'KIT_OWNER_PUSH', 'BASE_SHA']) delete env[k];
	const refLine = `refs/heads/feat/rail-hook ${headSha} refs/heads/feat/rail-hook ${'0'.repeat(40)}\n`;

	// Mark worktree off-rail without receipt -> blocked in enforce mode with explicit stderr message.
	fs.writeFileSync(path.join(repo, '.git', 'kit-off-rail.json'), JSON.stringify({ reason: 'sweep', at: new Date().toISOString() }) + '\n');
	const blocked = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env, timeout: 60000 });
	assert.notEqual(blocked.status, 0, `off-rail push without receipt must block: ${blocked.stdout}${blocked.stderr}`);
	assert.match(blocked.stderr, /recovery-rail|recovery receipt/i, `blocked stderr must name recovery receipt: ${blocked.stderr}`);

	// Mint valid receipt (using branch name 'main' to verify R8-F2 SHA parity against 40-hex parity_base) -> push succeeds.
	const minted = rail.mintRecoveryReceipt({ repoRoot: repo, baseRef: 'main', remoteRef: 'refs/heads/feat/rail-hook', claudeHome: home, skipStatic: true });
	assert.equal(minted.ok, true);
	const passed = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env, timeout: 60000 });
	assert.equal(passed.status, 0, `off-rail push with valid receipt must pass: ${passed.stdout}${passed.stderr}`);

	// Tampered receipt HMAC -> blocked fail-closed (exit 2) with recovery receipt error on stderr.
	const receiptFile = rail.receiptPathFor(repo);
	const tamperedDoc = { ...JSON.parse(fs.readFileSync(receiptFile, 'utf8')), hmac: '0'.repeat(64) };
	fs.writeFileSync(receiptFile, JSON.stringify(tamperedDoc) + '\n', 'utf8');
	const tampered = spawnSync(bash, ['.githooks/pre-push', 'origin', remote], { cwd: repo, encoding: 'utf8', input: refLine, env, timeout: 60000 });
	assert.equal(tampered.status, 2, `tampered receipt must fail closed with exit 2: ${tampered.stdout}${tampered.stderr}`);
	assert.match(tampered.stderr, /HMAC|recovery receipt/i, `tampered stderr must report receipt fault: ${tampered.stderr}`);
});

// why: catches verify.mjs --ci-parity omitting test-check-static delta parity on a newly added broken test
test('verify.mjs --delta-parity catches a broken new test file via test-check --static-only without executing tests', async () => {
	const { g, commitAll } = await import('./kit-helpers.mjs');
	const dir = fs.realpathSync.native(kitTemp.makeTemp('delta-parity-'));
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8' }).status, 0);
	fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'tests', 'harness.mjs'), "export { test } from 'node:test';\n");
	fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const v = 1;\n');
	commitAll(dir, 'chore: init');
	const baseSha = g(dir, 'rev-parse', 'HEAD').stdout.trim();
	g(dir, 'checkout', '-q', '-b', 'feat/bad-test');
	const marker = path.join(dir, 'must-not-exec.flag');
	fs.writeFileSync(path.join(dir, 'src.mjs'), 'export const v = 2;\n');
	// Missing // why: line AND imports node:test directly; must fail statically without executing.
	fs.writeFileSync(
		path.join(dir, 'tests', 'broken.test.mjs'),
		`import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('bad', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); });\n`,
	);
	commitAll(dir, 'test: add broken test');

	const res = spawnSync(process.execPath, [path.resolve('scripts/verify.mjs'), '--delta-parity', baseSha, '--json'], { cwd: dir, encoding: 'utf8', windowsHide: true });
	assert.equal(fs.existsSync(marker), false, '--delta-parity must never execute tests');
	assert.equal(res.status, 1, `expected delta-parity failure on broken test: ${res.stdout}${res.stderr}`);
	const parsed = JSON.parse(res.stdout);
	const tcRow = parsed.checks.find((c) => c.id === 'test-check-static');
	assert.ok(tcRow && tcRow.status === 'fail', `test-check-static must fail: ${JSON.stringify(parsed.checks)}`);

	// Passing control: fixing the test file to use ./harness.mjs and a valid // why: line passes --delta-parity with 0-exec.
	fs.writeFileSync(
		path.join(dir, 'tests', 'broken.test.mjs'),
		`import { test } from './harness.mjs';\nimport fs from 'node:fs';\n// why: catches broken delta static parity check missing why line\ntest('good', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); });\n`,
	);
	commitAll(dir, 'test: fix broken test');
	const resPass = spawnSync(process.execPath, [path.resolve('scripts/verify.mjs'), '--delta-parity', baseSha, '--json'], { cwd: dir, encoding: 'utf8', windowsHide: true });
	assert.equal(fs.existsSync(marker), false, '--delta-parity passing control must still never execute tests');
	assert.equal(resPass.status, 0, `expected delta-parity pass on fixed test: ${resPass.stdout}${resPass.stderr}`);
	const parsedPass = JSON.parse(resPass.stdout);
	const tcPass = parsedPass.checks.find((c) => c.id === 'test-check-static');
	assert.ok(tcPass && tcPass.status === 'pass', `test-check-static must pass on clean test: ${JSON.stringify(parsedPass.checks)}`);
});

// A repo with one base commit and the given later commit messages (each an empty commit), for the commit door.
function doorRepo(messages) {
	const dir = kitTemp.makeTemp('commit-door-');
	const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
	const noHooks = kitTemp.makeTemp('commit-door-hooks-');
	const g = (...a) => {
		const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${noHooks}`, ...a], { cwd: dir, env, encoding: 'utf8' });
		assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
		return r.stdout.trim();
	};
	g('init', '-q', '-b', 'main');
	g('commit', '-q', '--allow-empty', '-m', 'chore: base');
	const base = g('rev-parse', 'HEAD');
	for (const m of messages) g('commit', '-q', '--allow-empty', '-m', m);
	return { dir, base };
}

// why: catches the commit door passing a long subject, a body, a trailer or an untyped message, or denying a clean one (#214 D1/D2, #202-E2E R2)
test('verify.mjs commitDoorFaults: one line "type: subject", no body or trailer, 72 chars; each denial is WHY/FIX/SCOPE', async () => {
	const { commitDoorFaults } = await import(new URL('../scripts/verify.mjs', import.meta.url).href);
	assert.equal(typeof commitDoorFaults, 'function', 'commitDoorFaults is exported');
	const clean = doorRepo(['feat: add the thing', 'fix(lane): close the gap', 'retest: use a tmp path']);
	assert.deepEqual(commitDoorFaults(clean.dir, clean.base), [], 'clean commits pass');

	const bad = doorRepo([
		'feat: ok subject',
		'Add the thing',
		'feat: ' + 'x'.repeat(80),
		'fix: ends with a period.',
		'feat: a subject\n\nwith a body line',
		'feat: a subject\n\nCo-Authored-By: Some Tool <t@example.com>',
		'Feat: wrong case',
	]);
	const faults = commitDoorFaults(bad.dir, bad.base);
	assert.equal(faults.length, 6, `six bad commits, one denial each: ${faults.join('\n--\n')}`);
	for (const f of faults) assert.match(f, /^WHY: .*\n {2}FIX: .*\n {2}SCOPE: .*$/s, 'three-line denial');
	assert.ok(faults.some((f) => /past 72/.test(f)), 'the long subject is named');
	assert.ok(faults.some((f) => /carries a trailer/.test(f)), 'the trailer is named');
	assert.ok(faults.some((f) => /has a body/.test(f)), 'the body is named');
	assert.equal(faults.filter((f) => /feat: ok subject/.test(f)).length, 0, 'the clean commit is never named');
});

// why: catches an unreadable range failing open as "no faults", which would let every bad commit through
test('verify.mjs commitDoorFaults throws on an unreadable range instead of passing it', async () => {
	const { commitDoorFaults } = await import(new URL('../scripts/verify.mjs', import.meta.url).href);
	const { dir } = doorRepo([]);
	assert.throws(() => commitDoorFaults(dir, 'no-such-ref'), /cannot be read/);
});

// why: catches laneEnforcement turning on from a missing key, a misspelling or damaged JSON, which would fail every fixture repo
test('verify.mjs laneEnforcementOf reads enforce only for the exact word and shadow for everything else', async () => {
	const { laneEnforcementOf } = await import(new URL('../scripts/verify.mjs', import.meta.url).href);
	assert.equal(typeof laneEnforcementOf, 'function', 'laneEnforcementOf is exported');
	assert.equal(laneEnforcementOf('{"laneEnforcement":"enforce"}'), 'enforce');
	for (const text of ['{}', '{"laneEnforcement":"Enforce"}', '{"laneEnforcement":true}', '{"laneEnforcement":"shadow"}', 'not json', '', 'null']) {
		assert.equal(laneEnforcementOf(text), 'shadow', JSON.stringify(text));
	}
});

// why: guard proof: catches the CI unit-check backstop failing every PR before the owner turns enforcement on, or ignoring the owner-approved label (#202-E2E R3, NG #447)
test('ci.yml: both unit-check backstops read laneEnforcement from the base and take the owner-approved label; vendor-parity is a PR job', () => {
	const yml = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
	const label = /(?:OWNER_APPROVED|HAS_OWNER_LABEL): \$\{\{ contains\(github\.event\.pull_request\.labels\.\*\.name, 'owner-approved'\) \}\}/g;
	assert.equal((yml.match(label) || []).length, 2, 'the label reaches both backstop steps');
	assert.equal((yml.match(/git show "\$BASE_SHA:kit\.config\.json"/g) || []).length >= 2, true, 'the mode is read from the base, never from the PR');
	assert.equal((yml.match(/observe-only \(laneEnforcement/g) || []).length, 2, 'the observe-only note names the mode');
	const job = /\n {2}vendor-parity:\n([\s\S]*?)(?=\n {2}[a-z][a-z0-9-]*:\n|\n# |$)/.exec(yml);
	assert.ok(job, 'a vendor-parity job exists');
	assert.match(job[1], /pull_request/, 'it runs on pull requests');
	assert.match(job[1], /node --test tests\/vendor-parity\.test\.mjs/);
	assert.match(job[1], /uses: actions\/checkout@[0-9a-f]{40}/, 'the checkout is pinned to a full sha');
});
