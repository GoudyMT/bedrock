// Tests for scripts/slop-audit.mjs (#221-P6, v2.5.2): the read-only audit of helpers copied inside one code layer. It
// reads each layer's JS with round-zero's lexer, groups functions whose code is the same once comments and literal text
// are set aside, counts a byte-identical twin from docs/rule-enforcers.json as one file, leaves a copy no code calls to
// the dead-code audit, and reports only: it exits 0 whatever it finds and writes nothing.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const SCRIPT = path.resolve('scripts/slop-audit.mjs');

// A helper long enough to count (six lines, past the token floor); `tag` changes only its comment and string text.
const helper = (name, tag, call = 'check') => [
	`function ${name}(buf) {`,
	`\t// ${tag}: printable ASCII only`,
	'\tif (!Buffer.isBuffer(buf)) return false;',
	`\tfor (let i = 0; i < buf.length; i++) { const c = buf[i]; if (c < 0x20 || c > 0x7e) return ${call}('${tag}', c, i); }`,
	'\treturn buf.length > 0 && buf.length <= 512;',
	'}',
	'',
].join('\n');
const caller = (name) => `export function use${name}(b) { return ${name}(b); }\n`;

// A tree with the given files (path -> text) under a fresh root.
function tree(files) {
	const root = kitTemp.makeTemp('slop-');
	for (const [rel, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), text);
	}
	return root;
}

// The audit's JSON report on a root, with its exit status and output.
function audit(root, extra = []) {
	const r = spawnSync(process.execPath, [SCRIPT, '--root', root, '--json', ...extra], { encoding: 'utf8' });
	let report = null;
	try { report = JSON.parse(r.stdout); } catch { /* not JSON: the asserts below say so */ }
	return { status: r.status, stdout: r.stdout, stderr: r.stderr, report };
}

// why: catches a helper copied across two files of one layer going unreported, or the audit failing the job (#221-P6)
test('a helper copied across two files of one layer is one group with its sites and callers, and the run exits 0', () => {
	const root = tree({
		'scripts/a.mjs': helper('isPrintable', 'first copy') + caller('isPrintable'),
		'scripts/b.mjs': `// another file\n${helper('isPrintable', 'second copy, other words')}${caller('isPrintable')}`,
	});
	const r = audit(root);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.ok(r.report, 'no JSON report: ' + r.stdout);
	assert.equal(r.report.groups.length, 1, JSON.stringify(r.report.groups));
	const g = r.report.groups[0];
	assert.equal(g.layer, 'scripts');
	assert.equal(g.name, 'isPrintable');
	assert.deepEqual(g.sites.map((s) => `${s.file}:${s.line}`), ['scripts/a.mjs:1', 'scripts/b.mjs:2']);
	assert.equal(g.lines, 6);
	assert.equal(g.callers, 2);
	assert.equal(r.report.redundantLines, 6);
	// The text report names the group as a warning and says it reports only.
	const text = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
	assert.equal(text.status, 0, text.stdout + text.stderr);
	assert.match(text.stdout, /slop-audit: warn: scripts isPrintable x2 \(6 lines, 2 callers\): scripts\/a\.mjs:1, scripts\/b\.mjs:2/); // pin: 1
	assert.match(text.stdout, /slop-audit: 1 duplicate group\(s\), 6 redundant line\(s\), 2 file\(s\) scanned \(report only\)/); // pin: 1
});

// why: catches a cross-layer compare (user/skills against project/.agents, scripts against kit-tools) reported as slop (#221-P6)
test('copies in different layers never group, and tests/ and docs/ are never read', () => {
	const root = tree({
		'scripts/a.mjs': helper('isPrintable', 'a') + caller('isPrintable'),
		'user/kit-tools/a.mjs': helper('isPrintable', 'b') + caller('isPrintable'),
		'user/skills/x/audit.mjs': helper('isPrintable', 'c') + caller('isPrintable'),
		'project/.agents/skills/x/audit.mjs': helper('isPrintable', 'c') + caller('isPrintable'),
		'scripts/tests/t.mjs': helper('isPrintable', 'd') + caller('isPrintable'),
		'scripts/docs/d.mjs': helper('isPrintable', 'e') + caller('isPrintable'),
		'tests/t.test.mjs': helper('isPrintable', 'f') + caller('isPrintable'),
	});
	const r = audit(root);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.deepEqual(r.report.groups, []);
	assert.equal(r.report.files, 4, 'scripts, user/kit-tools, user/skills and project/.agents each hold one file read');
});

// why: catches a synced mirror from docs/rule-enforcers.json reported as slop, or a drifted mirror hidden by the list (#221-P6)
test('a byte-identical twin from docs/rule-enforcers.json counts as one file; a listed twin that drifted is still reported', () => {
	const same = helper('isPrintable', 'twin') + caller('isPrintable');
	const drift = helper('readRows', 'twin') + caller('readRows');
	const root = tree({
		'docs/rule-enforcers.json': JSON.stringify({ twins: [['user/kit-tools/t1.mjs', 'user/kit-tools/audits/t1.mjs'], ['user/kit-tools/t2.mjs', 'user/kit-tools/audits/t2.mjs']] }),
		'user/kit-tools/t1.mjs': same,
		'user/kit-tools/audits/t1.mjs': same,
		'user/kit-tools/t2.mjs': drift,
		'user/kit-tools/audits/t2.mjs': `${drift}export const drifted = 1;\n`,
	});
	const r = audit(root);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.deepEqual(r.report.mirrors, [['user/kit-tools/audits/t1.mjs', 'user/kit-tools/t1.mjs']]);
	assert.deepEqual(r.report.groups.map((g) => g.name), ['readRows']);
	assert.deepEqual(r.report.groups[0].sites.map((s) => s.file), ['user/kit-tools/audits/t2.mjs', 'user/kit-tools/t2.mjs']);
	// The same two identical files with no twin list are a group: the list, not the bytes alone, makes a mirror.
	fs.rmSync(path.join(root, 'docs'), { recursive: true });
	const unlisted = audit(root);
	assert.deepEqual(unlisted.report.groups.map((g) => g.name).sort(), ['isPrintable', 'readRows']);
	assert.deepEqual(unlisted.report.mirrors, []);
});

// why: catches a duplicate no code calls reported as slop instead of left to the dead-code audit (#221-P6, NG #484)
test('a copied helper with no live caller is left to the dead-code audit, and one caller anywhere makes it live', () => {
	const root = tree({
		'scripts/d1.mjs': helper('unusedHelper', 'one'),
		'scripts/d2.mjs': `${helper('unusedHelper', 'two')}const s = 'unusedHelper(x)'; // unusedHelper(y) in text only\n`,
	});
	const dead = audit(root);
	assert.equal(dead.status, 0, dead.stdout + dead.stderr);
	assert.deepEqual(dead.report.groups, []);
	assert.deepEqual(dead.report.dead.map((g) => [g.name, g.sites.length]), [['unusedHelper', 2]]);
	// An export called from another file of any layer is live.
	fs.writeFileSync(path.join(root, 'scripts/d1.mjs'), `export ${helper('unusedHelper', 'one')}`);
	fs.mkdirSync(path.join(root, 'user/kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(root, 'user/kit-tools/use.mjs'), `import { unusedHelper } from '../../scripts/d1.mjs';\nunusedHelper(Buffer.from('a'));\n`);
	const live = audit(root);
	assert.deepEqual(live.report.groups.map((g) => [g.name, g.callers]), [['unusedHelper', 1]]);
	assert.deepEqual(live.report.dead, []);
});

// why: catches the normalised hash grouping helpers that differ in code, or missing a copy that differs only in comments and literal text (#221-P6)
test('copies that differ only in comments, spacing and literal text group; a different identifier or a short helper does not', () => {
	const arrow = (name, call) => [
		`const ${name} = (buf) => {`,
		'\tif (!Buffer.isBuffer(buf)) return false;',
		`\tfor (let i = 0; i < buf.length; i++) { const c = buf[i]; if (c < 0x20 || c > 0x7e) return ${call}('x', c, i); }`,
		'\treturn buf.length > 0 && buf.length <= 512;',
		'',
		'};',
		`export const use${name} = (b) => ${name}(b);`,
		'',
	].join('\n');
	const root = tree({
		'project/.claude/a.mjs': arrow('isAscii', 'check'),
		'project/.claude/b.cjs': arrow('isAscii', 'check').replace(/\t/g, '    ').replace("'x'", "'other text'"),
		'project/.claude/c.js': arrow('isAscii', 'verify'),
		'project/.claude/short1.mjs': 'function tiny(a) {\n\treturn a + 1;\n}\nexport const t = tiny(1);\n',
		'project/.claude/short2.mjs': 'function tiny(a) {\n\treturn a + 1;\n}\nexport const t = tiny(2);\n',
	});
	const r = audit(root);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.deepEqual(r.report.groups.map((g) => [g.layer, g.name, g.sites.map((s) => s.file)]), [['project/.claude', 'isAscii', ['project/.claude/a.mjs', 'project/.claude/b.cjs']]]);
});

// why: guards rule:security-standards (a report-only audit that writes, follows a link out of the tree or fails the job, NG #483)
test('the audit writes nothing, skips a linked folder, says a file it cannot read, and refuses bad usage with exit 2', () => {
	const root = tree({
		'scripts/a.mjs': helper('isPrintable', 'a') + caller('isPrintable'),
		'scripts/b.mjs': helper('isPrintable', 'b') + caller('isPrintable'),
		'scripts/broken.mjs': 'function open( {\n',
	});
	const outside = tree({ 'c.mjs': helper('isPrintable', 'c') + caller('isPrintable') });
	let linked = true;
	try { fs.symlinkSync(outside, path.join(root, 'scripts', 'linked'), 'junction'); } catch { linked = false; }
	const snap = () => {
		const out = [];
		const walk = (d) => {
			for (const e of fs.readdirSync(d, { withFileTypes: true })) {
				const p = path.join(d, e.name);
				if (e.isSymbolicLink()) out.push(`${p} link`);
				else if (e.isDirectory()) walk(p);
				else out.push(`${p} ${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`);
			}
		};
		walk(root);
		return out.sort();
	};
	const before = snap();
	const r = audit(root);
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.deepEqual(snap(), before, 'the audit changed the tree');
	assert.deepEqual(r.report.groups.map((g) => g.sites.map((s) => s.file)), [['scripts/a.mjs', 'scripts/b.mjs']], linked ? 'the linked folder was read' : 'no link made');
	assert.deepEqual(r.report.unread, ['scripts/broken.mjs']);
	for (const bad of [['--bogus'], ['--root'], ['--root', path.join(root, 'no-such-dir')]]) {
		const b = spawnSync(process.execPath, [SCRIPT, ...bad], { encoding: 'utf8' });
		assert.equal(b.status, 2, `${bad.join(' ')}: ${b.stdout}${b.stderr}`);
	}
});

// why: catches the audit failing the job, scanning tests/ or docs/, or grouping across layers on the kit's own tree (#221-P6)
test('on the kit\'s own tree the audit exits 0 and every group sits in one layer, from two files or more', () => {
	const r = audit(path.resolve('.'));
	assert.equal(r.status, 0, r.stdout + r.stderr);
	assert.ok(r.report.files >= 100, `only ${r.report.files} files read`);
	const LAYERS = ['scripts', 'user/kit-tools', 'user/kit-hooks', 'user/skills', 'project/.claude', 'project/.agents'];
	for (const g of r.report.groups) {
		assert.ok(LAYERS.includes(g.layer), g.layer);
		for (const s of g.sites) {
			assert.ok(s.file.startsWith(`${g.layer}/`), `${s.file} is outside ${g.layer}`);
			assert.doesNotMatch(s.file, /(^|\/)(tests|docs)\//);
		}
		assert.ok(new Set(g.sites.map((s) => s.file)).size >= 2, JSON.stringify(g));
		assert.ok(g.callers >= 1, JSON.stringify(g));
	}
	// The kit's own synced twins (safe-spawn.cjs in kit-tools and kit-tools/audits) are mirrors, never a group.
	assert.ok(r.report.mirrors.some(([a, b]) => a === 'user/kit-tools/audits/safe-spawn.cjs' && b === 'user/kit-tools/safe-spawn.cjs'), JSON.stringify(r.report.mirrors));
});

// why: guards rule:security-standards (catches the audit wired as a gate failing the static job or placed among the PR-copy steps, #221-P6, ci-workflows C2)
test('the static job runs the slop audit report-only right after Order lint, before the PR-copy steps and Base-copy faults', () => {
	const ci = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
	const start = ci.search(/^  static:$/m);
	const rest = ci.slice(start + 1);
	const st = ci.slice(start, start + 1 + rest.search(/^  [a-z0-9_-]+:$/m));
	const at = (name) => st.indexOf(`      - name: ${name}\n`);
	const order = ['Order lint', 'Slop audit', "Scrub, the PR's own copy", 'Base-copy faults'].map(at);
	assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
	assert.deepEqual([...order].sort((a, b) => a - b), order, 'the slop audit is not between Order lint and the PR-copy steps');
	const next = st.slice(order[0] + 1).search(/^      - name: /m) + order[0] + 1;
	assert.equal(next, order[1], 'the slop audit is not the step right after Order lint');
	const step = st.slice(order[1], order[2]);
	assert.match(step, /^        id: slop$/m, 'the slop audit base-copy step has id: slop for Base-copy faults');
	assert.match(step, /^        if: \$\{\{ !cancelled\(\) \}\}$/m);
	assert.match(step, /S="\$RUNNER_TEMP\/base\/scripts\/slop-audit\.mjs"; \[ -f "\$S" \] \|\| S=scripts\/slop-audit\.mjs; node "\$S" --root \./); // pin: 1
	assert.doesNotMatch(step, /exit 1|continue-on-error/, 'the slop audit is wired to fail or to hide a failure');
	assert.match(st.slice(order[3]), /steps\.slop\.outcome == 'failure'/, 'Base-copy faults tracks the slop base-copy step');
});
