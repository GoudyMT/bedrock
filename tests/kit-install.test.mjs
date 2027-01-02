// Tests for install, status, scrub, snapshot, session start and the kit CLI: moved word for word from tests/kit.test.mjs (T10, build 18).

import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { install, uninstall, foldBack, bump, scrub, snapshot, restore, status as kitStatus, mainProtection, sessionStartReport as kitSessionStart, preCompactReport, promptCheckReport, vaultBackup, projectSlug, newerReleases, lsRemoteCall, tagsOf, render, sourceHooks, measure, measureReal, headings, ledger, build, parseModule, findRules, guardDir, scratch as kitScratch } from '../scripts/kit.mjs';
import { STANDARDS, addThirdParty, canary, caseKit, commitAll, copyKitCli, g, gitProject, hashTree, makeKit, makeTemp, overlayKit, read, releaseKit, released, role, scratch, sessionStartReport, shingles, status, withoutSafeSearch, words } from './kit-helpers.mjs';

// why: catches a break only Windows shows (drive paths, Git for Windows sh, junctions)
test('projectSlug matches the folder name Claude Code uses for project memory', { windows: true }, () => {
  assert.equal(
    projectSlug('D:\\Work\\Coding\\.Projects\\2026\\My App'),
    'D--Work-Coding--Projects-2026-My-App',
  );
});

// why: catches a break in scripts/kit.mjs; the only test that caught it when tagged, others catch it too since the build 14 audit
test('install user writes rendered files into ~/.claude and stamps the version', () => {
  const { kit, home } = makeKit();
  const r = install({ kit, home, target: 'user' });
  assert.equal(read(path.join(home, 'CLAUDE.md')), '# Global\nOwner: Pat\n- Likes tests\n');
  assert.equal(read(path.join(home, 'agents/builder.md')), 'builder role\n');
  const stamp = JSON.parse(read(path.join(home, 'kit-install.json')));
  assert.equal(stamp.version, '1.0.0');
  // The kit skill finds the kit folder from this stamp.
  assert.equal(stamp.kitDir, kit.replace(/\\/g, '/'));
  assert.ok(stamp.files['CLAUDE.md']);
  assert.deepEqual(r.skipped, []);
});

// T13 (build 19): the component spec and component security checklist assume an app with a client and HTML; they
// installed into every project, the workbench too, and were never used there. They install where the project shows
// a UI (a UI framework in package.json, or a components folder), on request, or where a copy is already in place.
// why: catches the two app templates installed into a project with no UI
test('install project adds the two app templates only to a UI project, on request, or where they already are', () => {
  const { kit, home, proj } = makeKit();
  const T = ['_Templates/_Component Spec Template.md', '_Templates/_Component Security Checklist.md'];
  fs.mkdirSync(path.join(kit, 'project', '_Templates'));
  for (const t of [...T, '_Templates/_PR Body Template.md']) fs.writeFileSync(path.join(kit, 'project', t), 'template\n');
  const has = (dir) => T.map((t) => fs.existsSync(path.join(dir, t)));
  install({ kit, home, target: 'project', projectDir: proj });
  assert.deepEqual(has(proj), [false, false], 'a project with no UI got the app templates');
  assert.ok(fs.existsSync(path.join(proj, '_Templates', '_PR Body Template.md')), 'the other templates still install');
  install({ kit, home, target: 'project', projectDir: proj });
  assert.deepEqual(has(proj), [false, false], 'a second install added them');
  const make = (name, setup) => { const d = path.join(path.dirname(proj), name); fs.mkdirSync(d); setup(d); return d; };
  const react = make('ui-pkg', (d) => fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ dependencies: { react: '^18.3.1' } })));
  const comps = make('ui-dir', (d) => fs.mkdirSync(path.join(d, 'src', 'components'), { recursive: true }));
  const asked = make('asked', () => {});
  const kept = make('kept', (d) => { fs.mkdirSync(path.join(d, '_Templates')); fs.writeFileSync(path.join(d, T[0]), 'template\n'); });
  const server = make('server', (d) => fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ dependencies: { express: '^4.0.0' } })));
  for (const d of [react, comps, kept, server]) install({ kit, home, target: 'project', projectDir: d });
  install({ kit, home, target: 'project', projectDir: asked, withTemplates: ['web'] });
  assert.deepEqual(has(react), [true, true], 'a React project');
  assert.deepEqual(has(comps), [true, true], 'a components folder');
  assert.deepEqual(has(asked), [true, true], '--with-templates web');
  assert.deepEqual(has(kept), [true, true], 'a project that already had one keeps it and gets its pair');
  assert.deepEqual(has(server), [false, false], 'a server with no UI framework');
});

// K141: the kit repo is public, so the owner's profile is read from the Claude folder, never from the kit folder.
// why: catches the owner's profile being read from the public kit repo, or lost without a word when missing
test('install user takes the owner profile from the Claude folder, never the kit folder, and says when there is none', () => {
  const { kit, home } = makeKit();
  fs.writeFileSync(path.join(kit, 'owner-profile.md'), '- From the public repo\n');
  fs.writeFileSync(path.join(kit, 'kit.config.json'), JSON.stringify({ ownerName: 'Pat', ownerProfileFile: 'owner-profile.md' }));
  const r = install({ kit, home, target: 'user' });
  assert.equal(read(path.join(home, 'CLAUDE.md')), '# Global\nOwner: Pat\n- Likes tests\n');
  assert.equal(r.ownerProfile.found, true);
  const bare = makeKit();
  fs.rmSync(path.join(bare.home, 'kit-owner-profile.md'));
  const none = install({ kit: bare.kit, home: bare.home, target: 'user' });
  assert.equal(read(path.join(bare.home, 'CLAUDE.md')), '# Global\nOwner: Pat\n\n');
  assert.equal(none.ownerProfile.found, false);
  assert.equal(none.ownerProfile.path, path.join(bare.home, 'kit-owner-profile.md'));
  // The build 18 sweep: the upgrade deletes the kit-folder file, so install refuses to blank lines the owner has.
  const kept = makeKit();
  fs.rmSync(path.join(kept.home, 'kit-owner-profile.md'));
  const owned = '## Owner Context\n\n- Owner: Pat\n- Likes tests\n';
  fs.writeFileSync(path.join(kept.home, 'CLAUDE.md'), owned);
  assert.throws(() => install({ kit: kept.kit, home: kept.home, target: 'user' }), /Install refused: no owner profile[\s\S]*still holds Owner Context lines/);
  assert.equal(read(path.join(kept.home, 'CLAUDE.md')), owned, 'nothing was written');
  const left = makeKit();
  fs.rmSync(path.join(left.home, 'kit-owner-profile.md'));
  fs.writeFileSync(path.join(left.kit, 'owner-profile.md'), '- Likes tests\n');
  assert.throws(() => install({ kit: left.kit, home: left.home, target: 'user' }), /the kit folder still holds/);
  // A project install never renders the profile, whatever file names the placeholder.
  const proj = makeKit();
  fs.writeFileSync(path.join(proj.kit, 'project', '_Working Standards.md'), 'rules\n{{OWNER_PROFILE}}\n');
  install({ kit: proj.kit, home: proj.home, target: 'project', projectDir: proj.proj });
  assert.equal(read(path.join(proj.proj, '_Working Standards.md')), 'rules\n\n');
});

// why: guards rule:owners-rules
test('install never overwrites a file the owner changed, and says so', () => {
  const { kit, home, proj } = makeKit();
  fs.writeFileSync(path.join(proj, '_Working Standards.md'), 'my own rules\n');
  const r = install({ kit, home, target: 'project', projectDir: proj });
  assert.equal(read(path.join(proj, '_Working Standards.md')), 'my own rules\n');
  assert.deepEqual(r.skipped.map((s) => s.file), ['_Working Standards.md']);
});

// why: catches a break at scripts/kit.mjs:723 that no other test catches
test('fold-back sorts each file into fold-back, update, conflict or new', () => {
  const { kit, home, proj } = makeKit();
  install({ kit, home, target: 'project', projectDir: proj });
  const memDir = path.join(home, 'projects', projectSlug(proj), 'memory');
  // The project improved a rule: a fold-back candidate.
  fs.writeFileSync(path.join(proj, '_Working Standards.md'), 'rules, improved\n');
  // The kit moved on where the project did not: an update.
  fs.writeFileSync(path.join(kit, 'project/.claude/settings.json'), '{"hook":"{{PROJECT_DIR}}/.claude/guard2.cjs"}\n');
  // Both changed: a conflict.
  fs.writeFileSync(path.join(memDir, 'style.md'), 'style, project edit\n');
  fs.writeFileSync(path.join(kit, 'memory/style.md'), 'style, kit edit\n');
  // A lesson the project learned that the kit has never seen.
  fs.writeFileSync(path.join(memDir, 'new-lesson.md'), 'lesson\n');
  const r = foldBack({ kit, home, target: 'project', projectDir: proj });
  assert.deepEqual(r.foldBack, ['_Working Standards.md']);
  assert.deepEqual(r.update, ['.claude/settings.json']);
  assert.deepEqual(r.conflict, ['memory/style.md']);
  assert.deepEqual(r.added, ['memory/new-lesson.md']);
  assert.match(r.report, /rules, improved/);
});

// why: catches a break at scripts/kit.mjs:849 that no other test catches
test('bump raises the version and adds a changelog entry on top', () => {
  const { kit } = makeKit();
  fs.writeFileSync(path.join(kit, 'CHANGELOG.md'), '# Changelog\n\n## 1.0.0 - 2026-01-01\n- first\n');
  const v = bump({ kit, level: 'minor', note: 'add the human-factor skill', date: '2026-10-24' });
  assert.equal(v, '1.1.0');
  assert.equal(read(path.join(kit, 'VERSION')), '1.1.0\n');
  assert.match(read(path.join(kit, 'CHANGELOG.md')), /# Changelog\n\n## 1\.1\.0 - 2026-10-24\n- add the human-factor skill\n\n## 1\.0\.0/);
});

// why: catches a break at scripts/kit.mjs:858 that no other test catches
test('scrub flags personal words, paths and non-ASCII, and passes clean files', () => {
  const { kit } = makeKit();
  fs.writeFileSync(path.join(kit, 'scrub.local.json'), JSON.stringify({ words: ['Pat', 'pat@example.com'] }));
  fs.writeFileSync(path.join(kit, 'project/leak.md'), 'Ask Pat at pat@example.com in C:\\' + 'Users\\pat - ok \u2192 x\n');
  const hits = scrub({ kit });
  const kinds = hits.filter((h) => h.file === 'project/leak.md').map((h) => h.kind).sort();
  assert.deepEqual(kinds, ['non-ascii', 'path', 'word:Pat', 'word:pat@example.com']);
  // kit.config.json holds the owner's name on purpose.
  assert.equal(hits.filter((h) => h.file === 'kit.config.json' || h.file === 'owner-profile.md').length, 0);
  fs.rmSync(path.join(kit, 'project/leak.md'));
  assert.deepEqual(scrub({ kit }), []);
});

// why: guards rule:security-standards; a committed chart is binary, so scrub reads its text chunks
test('scrub reads a PNG by its text chunks: a clean chart passes, a home path in its metadata is held', () => {
  const { kit } = makeKit();
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const png = (text) => Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0xff, 0xfe, 0x80, 0x00])),
    ...(text ? [chunk('tEXt', Buffer.from(text, 'latin1'))] : []),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const file = path.join(kit, 'project/chart.png');
  fs.writeFileSync(file, png('Software\0drawn by the kit'));
  assert.deepEqual(scrub({ kit }), []);
  fs.writeFileSync(file, png('Source\0' + 'C:\\' + 'Users\\pat\\chart.svg'));
  assert.deepEqual(scrub({ kit }).map((h) => `${h.file} ${h.kind}`), ['project/chart.png path']);
});

// why: catches a break at scripts/kit.mjs:914 that no other test catches
test('snapshot keeps a credited copy of each third-party plugin and skill', () => {
  const ctx = makeKit();
  addThirdParty(ctx);
  const r = snapshot({ kit: ctx.kit, home: ctx.home, date: '2026-10-25' });
  const v = path.join(ctx.kit, 'vendor');
  assert.equal(read(path.join(v, 'plugins/toolbox/skills/sharpen/SKILL.md')), 'sharpen\n');
  assert.equal(fs.existsSync(path.join(v, 'plugins/toolbox/.in_use')), false);
  assert.equal(fs.existsSync(path.join(v, 'plugins/toolbox/SOURCE.json')), false, 'self-attested SOURCE.json is dropped');
  const idx = JSON.parse(read(path.join(ctx.kit, 'vendor-index.json')));
  assert.equal(idx.schemaVersion, 2);
  const src = idx.plugins.toolbox;
  assert.deepEqual([src.version, src.commit, src.author, src.license], ['2.0.0', 'abc123', 'Jo Smith and Co', 'MIT']);
  assert.match(src.hash, /^[0-9a-f]{64}$/);
  assert.equal(read(path.join(v, 'skills/vendor-pack/vendor-skill/SKILL.md')), 'vendor\n');
  assert.match(read(path.join(v, 'skills/vendor-pack/LICENSE')), /MIT License/);
  const credits = read(path.join(v, 'CREDITS.md'));
  assert.match(credits, /toolbox.*Jo Smith.*MIT.*https:\/\/github\.com\/owner\/market/);
  assert.match(credits, /vendor-pack.*Pack Authors.*Apache-2\.0.*https:\/\/example\.com\/pack/);
  assert.deepEqual(r.missing, ['gone-plugin']);
});

// why: catches a break at scripts/kit.mjs:1013 that no other test catches
test('restore brings a lost skill back from the snapshot and never overwrites one that exists', () => {
  const ctx = makeKit();
  addThirdParty(ctx);
  snapshot({ kit: ctx.kit, home: ctx.home });
  fs.rmSync(path.join(ctx.home, 'skills/vendor-skill'), { recursive: true });
  fs.mkdirSync(path.join(ctx.home, 'skills/sharpen'), { recursive: true });
  fs.writeFileSync(path.join(ctx.home, 'skills/sharpen/SKILL.md'), 'mine\n');
  assert.deepEqual(restore({ kit: ctx.kit, home: ctx.home, name: 'vendor-pack' }), { restored: ['vendor-skill'], kept: [] });
  assert.equal(read(path.join(ctx.home, 'skills/vendor-skill/SKILL.md')), 'vendor\n');
  assert.deepEqual(restore({ kit: ctx.kit, home: ctx.home, name: 'toolbox' }), { restored: [], kept: ['sharpen'] });
  assert.equal(read(path.join(ctx.home, 'skills/sharpen/SKILL.md')), 'mine\n');
});

// T10 (build 18): the 13 MB of backups left the public kit repo for a private repo cloned beside the kit, which
// kit.config.json names; the kit keeps an index of them for its own checks.
// why: catches snapshot or restore still using the kit's own vendor folder once the config names the backup folder
test('snapshot and restore use the backup folder the config names, and the kit keeps an index of what it holds', () => {
  const ctx = makeKit();
  addThirdParty(ctx);
  const config = JSON.parse(read(path.join(ctx.kit, 'kit.config.json')));
  config.vendor.dir = '../kit-vendor';
  fs.writeFileSync(path.join(ctx.kit, 'kit.config.json'), JSON.stringify(config));
  const backups = path.join(path.dirname(ctx.kit), 'kit-vendor');
  // The build 18 sweep: before the backups are cloned, snapshot refuses rather than index only this machine's copies.
  assert.throws(() => snapshot({ kit: ctx.kit, home: ctx.home }), /no backup folder at .*kit-vendor: clone the backups there first/);
  assert.equal(fs.existsSync(path.join(ctx.kit, 'vendor-index.json')), false, 'no index written');
  fs.mkdirSync(backups);
  snapshot({ kit: ctx.kit, home: ctx.home });
  assert.ok(fs.existsSync(path.join(backups, 'skills/vendor-pack/vendor-skill/SKILL.md')), 'the copy lands in the named folder');
  assert.equal(fs.existsSync(path.join(ctx.kit, 'vendor')), false, 'nothing lands in the kit');
  const index = JSON.parse(read(path.join(ctx.kit, 'vendor-index.json')));
  assert.deepEqual(index.skillGroups['vendor-pack'].skills, ['vendor-skill']);
  assert.equal(index.skillGroups['vendor-pack'].license, 'Apache-2.0');
  assert.ok(index.plugins.toolbox, 'the plugin is indexed');
  fs.rmSync(path.join(ctx.home, 'skills/vendor-skill'), { recursive: true });
  assert.deepEqual(restore({ kit: ctx.kit, home: ctx.home, name: 'vendor-pack' }), { restored: ['vendor-skill'], kept: [] });
  // Only what the index names, with the files it indexed, comes back: a planted folder and a changed one are refused.
  fs.mkdirSync(path.join(backups, 'skills/planted/evil'), { recursive: true });
  fs.writeFileSync(path.join(backups, 'skills/planted/evil/SKILL.md'), 'evil\n');
  assert.throws(() => restore({ kit: ctx.kit, home: ctx.home, name: 'planted' }), /planted is not in vendor-index\.json/);
  fs.writeFileSync(path.join(backups, 'skills/vendor-pack/vendor-skill/SKILL.md'), 'changed\n');
  fs.rmSync(path.join(ctx.home, 'skills/vendor-skill'), { recursive: true });
  assert.throws(() => restore({ kit: ctx.kit, home: ctx.home, name: 'vendor-pack' }), /differs from what vendor-index\.json recorded/);
  assert.equal(fs.existsSync(path.join(ctx.home, 'skills/vendor-skill')), false, 'nothing restored');
  // A plugin's restore copies from its own folder only, never a skill group's folder of the same name.
  fs.mkdirSync(path.join(backups, 'plugins/ghost'), { recursive: true });
  fs.writeFileSync(path.join(backups, 'plugins/ghost/README.md'), 'x\n');
  fs.mkdirSync(path.join(backups, 'skills/ghost/evil'), { recursive: true });
  fs.writeFileSync(path.join(backups, 'skills/ghost/evil/SKILL.md'), 'evil\n');
  fs.writeFileSync(path.join(backups, 'skills/vendor-pack/vendor-skill/SKILL.md'), 'vendor\n');
  snapshot({ kit: ctx.kit, home: ctx.home });
  assert.throws(() => restore({ kit: ctx.kit, home: ctx.home, name: 'ghost' }), /no snapshot named ghost/);
  assert.equal(fs.existsSync(path.join(ctx.home, 'skills/evil')), false);
  // R3: self-attested SOURCE.json is dropped; planting a spoofed SOURCE.json is never trusted and fails hash verification.
  const src = path.join(backups, 'plugins/toolbox/SOURCE.json');
  assert.equal(fs.existsSync(src), false, 'snapshot does not write self-attested SOURCE.json');
  fs.writeFileSync(src, JSON.stringify({ version: '9.9.9', author: 'Spoofer', license: 'MIT' }));
  assert.doesNotMatch(preCompactReport({ kit: ctx.kit, home: ctx.home, projectDir: ctx.proj }), /9\.9\.9/);
  assert.throws(() => restore({ kit: ctx.kit, home: ctx.home, name: 'toolbox' }), /differs from what vendor-index\.json recorded/);
});

// why: catches a break in scripts/kit.mjs; the only test that caught it when tagged, others catch it too since the build 14 audit
test('scrub leaves the third-party snapshot alone', () => {
  const ctx = makeKit();
  fs.mkdirSync(path.join(ctx.kit, 'vendor/plugins/x'), { recursive: true });
  fs.writeFileSync(path.join(ctx.kit, 'vendor/plugins/x/README.md'), 'caf\u00e9 by someone\n');
  assert.deepEqual(scrub({ kit: ctx.kit }), []);
});

// why: guards rule:owners-rules
test('fold-back only reports: it changes no file in the project, ~/.claude or the kit', () => {
  const { kit, home, proj } = makeKit();
  install({ kit, home, target: 'project', projectDir: proj });
  install({ kit, home, target: 'user' });
  fs.writeFileSync(path.join(proj, '_Working Standards.md'), 'rules, improved\n');
  const before = [hashTree(kit), hashTree(home), hashTree(proj)];
  foldBack({ kit, home, target: 'project', projectDir: proj });
  foldBack({ kit, home, target: 'user' });
  assert.deepEqual([hashTree(kit), hashTree(home), hashTree(proj)], before);
});

// 1.21.1 carry 6: a main held by a ruleset alone is protected, though GitHub has no classic protection for it.
// 1.33.0 (I3, A5, the owner's ruling): protected means what the merge gate needs, from either source: a required
// check that must be up to date, no force push and no delete. Any rule at all no longer counts.
// why: guards rule:first-push-gate
test('status reads main as protected only with an up-to-date required check, no force push and no delete', () => {
  const ok = (o) => ({ status: 0, stdout: JSON.stringify(o), stderr: '' });
  const answers = (prot, rules) => (args) => (args[1].includes('/protection') ? prot : rules);
  const notProtected = { status: 1, stdout: '{"message":"Branch not protected"}', stderr: 'gh: Branch not protected (HTTP 404)' };
  const classic = (strict, force = false, del = false) => ok({ required_status_checks: { strict, contexts: ['ci'], checks: [{ context: 'ci' }] }, allow_force_pushes: { enabled: force }, allow_deletions: { enabled: del } });
  // The repo is named, so gh never reads it from a folder (the K61 security review); with no GitHub repo gh never runs.
  const mp = (gh) => mainProtection('.', gh, 'o/r');
  assert.equal(mainProtection('.', () => { throw new Error('gh ran'); }, null), null);
  assert.equal(mp((args) => (args[1].startsWith('repos/o/r/') ? ok(args[1].includes('/rules/') ? [] : {}) : { status: 1, stdout: '', stderr: 'wrong repo' })), 'unprotected');
  assert.equal(mp(answers(classic(true), ok([]))), 'protected');
  assert.equal(mp(answers(classic(false), ok([]))), 'unprotected', 'the kit template before 1.33.0: not up to date');
  assert.equal(mp(answers(classic(true, true), ok([]))), 'unprotected', 'force pushes allowed');
  assert.equal(mp(answers(classic(true, false, true), ok([]))), 'unprotected', 'deletion allowed');
  assert.equal(mp(answers(ok({}), ok([]))), 'unprotected', 'a rule that requires nothing');
  // The ruleset seen live on the probe repo, 2026-11-15: it blocked deletion only, and status called main protected.
  assert.equal(mp(answers(notProtected, ok([{ type: 'deletion' }]))), 'unprotected');
  const full = [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'ci' }] } }];
  assert.equal(mp(answers(notProtected, ok(full))), 'protected');
  assert.equal(mp(answers(notProtected, ok([{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'ci' }] } }]))), 'unprotected', 'no force push or delete block');
  assert.equal(mp(answers(notProtected, ok([]))), 'unprotected');
  // A check from classic protection and the blocks from a ruleset hold together, as GitHub layers them.
  assert.equal(mp(answers(ok({ required_status_checks: { strict: true, contexts: ['ci'] }, allow_force_pushes: { enabled: true }, allow_deletions: { enabled: true } }), ok(full.slice(0, 2)))), 'protected');
  assert.equal(mp(answers(notProtected, { status: 1, stdout: '', stderr: 'HTTP 403' })), null);
  // The 1.22.0 sweep (T2): the real gh prints a JSON body on an error (tests/contracts/gh.json); that is no answer.
  assert.equal(mp(answers(notProtected, { status: 1, stdout: '{"message":"Forbidden"}', stderr: 'gh: Forbidden (HTTP 403)' })), null);
  assert.equal(mp(answers({ status: 1, stdout: '', stderr: 'HTTP 401' })), null);
  // The K61 sweep: up to date counts only from a source that also requires a check, a list answer is no protection,
  // and the rules are read 100 to a page (GitHub gives 30 unless asked).
  const strictNoCheck = [{ type: 'deletion' }, { type: 'non_fast_forward' }, { type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [] } }];
  assert.equal(mp(answers(ok({ required_status_checks: { strict: false, contexts: ['ci'] }, allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false } }), ok(strictNoCheck))), 'unprotected', 'a strict ruleset with no check does not make classic checks up to date');
  assert.equal(mp(answers(ok([]), ok(full))), null, 'a list where an object belongs');
  const asked = [];
  mp((args) => { asked.push(args[1]); return args[1].includes('/protection') ? notProtected : ok(full); });
  assert.ok(asked.includes('repos/o/r/rules/branches/main?per_page=100'), asked.join(' '));
});

// why: guards rule:first-push-gate (the K61 sweep: a push URL set apart from origin's fetch URL named one repo while
// the work went to another)
test('a remote whose push URL names another repo names no repo', async () => {
  const { githubSlug } = await import('../scripts/safe-git.mjs');
  const dir = makeTemp('slug-');
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  spawnSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
  assert.equal(githubSlug(dir), 'o/r');
  spawnSync('git', ['-C', dir, 'remote', 'set-url', '--push', 'origin', 'https://github.com/x/y.git']);
  assert.equal(githubSlug(dir), null);
});

// why: catches a break in scripts/kit.mjs; the only test that caught it when tagged, others catch it too since the build 14 audit
test('status warns when the temp disk runs low on inodes, and is silent when it has room or cannot tell', () => {
  const { kit, home, proj } = makeKit();
  install({ kit, home, target: 'user' });
  install({ kit, home, target: 'project', projectDir: proj });
  const at = (level, pct) => status({ kit, home, projectDir: proj, ahead: () => 0, inodes: () => ({ level, pct, text: `${pct}% of inodes used on /t` }) });
  assert.match(at('refuse', 90).text, /Temp disk: 90% of inodes[\s\S]*80%/);
  assert.match(at('warn', 60).text, /Temp disk: 60% of inodes[\s\S]*80%/);
  assert.equal(at('refuse', 90).current, true, 'disk room is not an install fault');
  assert.doesNotMatch(at('ok', 10).text, /Temp disk/);
  assert.doesNotMatch(at('unknown', null).text, /Temp disk/);
});

// S22-3: before 2.1.295 Claude Code ignores onFailure, so a guard that crashes or times out lets the command run.
// why: catches a break in scripts/kit.mjs; the only test that caught it when tagged, others catch it too since the build 14 audit
test('status and session start flag a Claude Code too old for onFailure, and stay quiet when new or unknown', () => {
  const { kit, home, proj } = makeKit();
  install({ kit, home, target: 'user' });
  install({ kit, home, target: 'project', projectDir: proj });
  const at = (v) => status({ kit, home, projectDir: proj, ahead: () => 0, claudeVersion: () => v });
  const old = at('2.1.294 (Claude Code)');
  assert.equal(old.current, false);
  assert.match(old.text, /Claude Code 2\.1\.294 is older than 2\.1\.295[\s\S]*claude update/);
  assert.match(old.text, /Not current: .*Claude Code is older than 2\.1\.295/);
  assert.match(at('2.0.999 (Claude Code)').text, /older than 2\.1\.295/);
  for (const v of ['2.1.295 (Claude Code)', '2.1.302 (Claude Code)', '3.0.0', null, 'garbage']) {
    assert.doesNotMatch(at(v).text, /older than 2\.1\.295/, String(v));
  }
  assert.equal(at('2.1.325 (Claude Code)').current, true);
  assert.match(sessionStartReport({ kit, home, projectDir: proj, claudeVersion: () => '2.1.200' }), /Claude Code 2\.1\.200 is older than 2\.1\.295/);
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj, claudeVersion: () => '2.1.325' }), /older than/);
});

// K70 (1.36.0, the 2026-11-15 outside review): Claude Code 2.1.325 fixed gaps in how Bash deny and ask rules match,
// which the kit's own rules (approve.mjs --resume is denied) rely on. The npm stable channel was still 2.1.311.
// why: guards the owner's yes to K70, 2026-11-15 (card "Yes, all three into build 10"): the version floor and the warning
test('status and session start flag a Claude Code under 2.1.325, and warn when updates come from the stable channel', () => {
  const { kit, home, proj } = makeKit();
  install({ kit, home, target: 'user' });
  install({ kit, home, target: 'project', projectDir: proj });
  const at = (v) => status({ kit, home, projectDir: proj, ahead: () => 0, claudeVersion: () => v });
  const mid = at('2.1.318 (Claude Code)');
  assert.equal(mid.current, false);
  assert.match(mid.text, /Claude Code 2\.1\.318 is older than 2\.1\.325[\s\S]*Bash deny and ask rules[\s\S]*claude update/);
  // The sweep's novel lens: WinGet stayed at 2.1.318 on 2026-11-15, so the line names a path that reaches the floor.
  assert.match(mid.text, /npm i -g @anthropic-ai\/claude-code@latest/);
  assert.match(mid.text, /Not current: .*Claude Code is older than 2\.1\.325/);
  assert.doesNotMatch(mid.text, /older than 2\.1\.295/, 'one line, the floor the version misses first');
  assert.equal(at('2.1.325 (Claude Code)').current, true);
  assert.match(sessionStartReport({ kit, home, projectDir: proj, claudeVersion: () => '2.1.318' }), /older than 2\.1\.325/);
  // The stable channel: a warning, not a gap; quiet on the latest channel or with no setting.
  const settings = path.join(home, 'settings.json');
  const s = JSON.parse(fs.readFileSync(settings, 'utf8'));
  fs.writeFileSync(settings, JSON.stringify({ ...s, autoUpdatesChannel: 'stable' }));
  const stable = at('2.1.325 (Claude Code)');
  assert.match(stable.text, /autoUpdatesChannel is "stable"/);
  assert.equal(stable.current, true, 'a warning only');
  assert.match(sessionStartReport({ kit, home, projectDir: proj, claudeVersion: () => '2.1.325' }), /autoUpdatesChannel is "stable"/);
  fs.writeFileSync(settings, JSON.stringify({ ...s, autoUpdatesChannel: 'latest' }));
  assert.doesNotMatch(at('2.1.325 (Claude Code)').text, /stable/);
});

// why: catches a break only Windows shows (drive paths, Git for Windows sh, junctions)
test('the Claude Code version read never runs a claude program planted in the current folder', { windows: true, skip: process.platform !== 'win32' }, () => {
  const dir = makeTemp('planted-');
  const marker = path.join(dir, 'ran.txt');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), `@echo planted> "${marker}"\r\n@echo 9.9.9\r\n`);
  const kitUrl = pathToFileURL(path.resolve('scripts/kit.mjs')).href;
  const r = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(kitUrl)}).then((m) => console.log(JSON.stringify(m.installedClaudeVersion())))`], {
    cwd: dir, encoding: 'utf8', env: { ...withoutSafeSearch(process.env), PATH: `${process.env.SystemRoot}\\System32` },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(marker), false, 'the planted claude.cmd ran');
  assert.equal(r.stdout.trim(), 'null');
});

// M13 (a) (build 11, real on 1.36.1): the kit folder sits on a release tag, detached, so the old check of commits
// past its upstream branch never fired, and the tag its fix named was read before the fetch. A newer release on the
// remote is what the owner needs to hear, counted from the remote's own release tags and named from them.
// why: guards rule:owners-rules (install only from a release)
test('the release check counts and names the remote\'s newer release tags only', () => {
  assert.deepEqual(newerReleases(['v1.0.0', 'v1.1.0', 'v1.10.0', 'v1.2.0', 'v2.0.0-beta.1', 'latest'], '1.1.0'), { count: 2, newest: 'v1.10.0' });
  assert.deepEqual(newerReleases(['v1.0.0'], '1.0.0'), { count: 0, newest: null });
  const { kit, home, proj } = makeKit();
  const ahead = () => ({ count: 1, newest: 'v1.1.0' });
  assert.match(status({ kit, home, projectDir: proj, ahead }).text, /1 newer kit release\(s\), newest v1\.1\.0[^\n]*checkout v1\.1\.0/);
  assert.match(kitSessionStart({ kit, home, projectDir: proj, claudeVersion: () => null, ahead }), /1 newer kit release\(s\), newest v1\.1\.0[^\n]*checkout v1\.1\.0/);
});

// The security review of M13 (a): a fetch inside the kit folder ran with that folder's own git config, which can name
// a program (an upload-pack, a hook). The check only lists a GitHub https remote, from outside the folder.
// why: guards rule:security-standards (no kit check runs a program a repo's config names)
test('the release check never runs a program the kit folder\'s git config names, and asks no remote but GitHub https', () => {
  const { kit, home, proj } = makeKit();
  const g = (...a) => { const r = spawnSync('git', ['-C', kit, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('commit', '-q', '-m', 'one'); g('tag', 'v1.0.0');
  const marker = path.join(path.dirname(kit), 'ran.txt');
  const prog = path.join(path.dirname(kit), 'up.sh');
  fs.writeFileSync(prog, `#!/bin/sh\necho ran > "${marker.split(path.sep).join('/')}"\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
  g('remote', 'add', 'origin', path.dirname(kit));
  g('config', 'remote.origin.uploadpack', prog.split(path.sep).join('/'));
  // An upstream, so the 1.36.1 check reached its fetch (the build 11 sweep: without one it returned first).
  g('update-ref', 'refs/remotes/origin/main', 'HEAD'); g('config', 'branch.main.remote', 'origin'); g('config', 'branch.main.merge', 'refs/heads/main');
  kitSessionStart({ kit, home, projectDir: proj, claudeVersion: () => null });
  assert.equal(fs.existsSync(marker), false, 'a program the kit folder\'s config named ran');
  // The listing itself reads no GIT_ variable, no global or system config, and runs from outside the kit folder.
  const { args, opts } = lsRemoteCall('https://github.com/o/r.git', { PATH: 'p', GIT_DIR: kit, GIT_CONFIG_GLOBAL: 'evil', GIT_SSH_COMMAND: 'x', HTTPS_PROXY: 'h' });
  assert.ok(!args.includes('-C'), 'it runs from outside the kit folder');
  assert.equal(opts.env.GIT_DIR, undefined);
  assert.equal(opts.env.GIT_SSH_COMMAND, undefined);
  assert.equal(opts.env.GIT_CONFIG_NOSYSTEM, '1');
  assert.notEqual(opts.env.GIT_CONFIG_GLOBAL, 'evil');
  assert.ok(args.includes('protocol.https.allow=always') && args.includes('protocol.file.allow=never'), 'https only');
  // What the listing prints is read as tags only.
  assert.deepEqual(tagsOf(`${'a'.repeat(40)}\trefs/tags/v1.2.0\n${'b'.repeat(40)}\trefs/heads/main\n${'c'.repeat(40)}\trefs/tags/v1.3.0\n`), ['v1.2.0', 'v1.3.0']);
});

// M13 (b) (build 11, real on 1.36.1): a file only an unreleased build installed, changed here, is kept and the install
// stays unreleased; the fix line said to check out a release and reinstall, which keeps it again. The line names the
// file and the step that clears it, at status and at session start.
// why: guards rule:owners-rules (a fix line that cannot fix wastes the owner's turn)
test('a kept file from an unreleased build is named with the step that clears it', () => {
  const { kit, home, proj } = makeKit();
  fs.mkdirSync(path.join(proj, '.kit'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.kit', 'kit-version.json'), JSON.stringify({ version: '1.0.0', release: false, describe: 'v1.0.0-2-gabc', leftover: ['.claude/extra.mjs'], files: {} }));
  const r = kitStatus({ kit, home, projectDir: proj, ahead: () => 0, protection: () => null, inodes: () => ({ level: 'ok', pct: 1, text: '' }), claudeVersion: () => null });
  assert.match(r.text, /\.claude\/extra\.mjs[^\n]*remove it by hand[^\n]*then run \/methodology-kit update/);
  assert.match(kitSessionStart({ kit, home, projectDir: proj, claudeVersion: () => null }), /\.claude\/extra\.mjs[^\n]*remove it by hand/);
});

// why: guards rule:owners-rules
test('status reports a project or ~/.claude with no install record, and writes nothing', () => {
  const { kit, home, proj } = makeKit();
  const r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.equal(r.current, false);
  assert.match(r.text, /~\/\.claude: no kit install record/);
  assert.match(r.text, /This project: no kit install record/);
  assert.equal(fs.existsSync(path.join(proj, '.kit')), false);
});

// why: guards rule:kit-standards (item 14, the start load cap)
test('status shows the real start load against its cap, and says when it is over', () => {
  const { kit, home, proj } = makeKit();
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), 'x'.repeat(300));
  const cfg = path.join(kit, 'kit.config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), caps: { realLoad: 1000 } }));
  assert.match(status({ kit, home, projectDir: proj, ahead: () => 0, protection: () => null }).text,
    /Real start load: 300 B of 1,000 \(project 300, memory index 0, global CLAUDE\.md 0, skill listings 0\)\./);
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), 'x'.repeat(1200));
  assert.match(status({ kit, home, projectDir: proj, ahead: () => 0, protection: () => null }).text,
    /Real start load: 1,200 B of 1,000 .*\. Over its cap: trim per rule:kit-standards item 14\./);
});

// why: catches a break at scripts/kit.mjs:1118 that no other test catches
test('session start names a standby plugin a turned-on case needs, and how to switch it on here', () => {
  const { kit, home, proj } = caseKit();
  const catalog = { cases: [{ id: 'ml', name: 'ML work', when: 'models or datasets', skills: [], plugin: 'huggingface-skills@claude-plugins-official' }] };
  fs.writeFileSync(path.join(proj, '.claude/kit/skill-cases.json'), JSON.stringify(catalog));
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { 'huggingface-skills@claude-plugins-official': false } }));
  fs.writeFileSync(path.join(proj, '.claude/skill-cases.local.json'), JSON.stringify({ on: ['ml'] }));
  assert.match(sessionStartReport({ kit, home, projectDir: proj }),
    /Standby plugin huggingface-skills@claude-plugins-official \(ML work\) is off here\. To switch it on for this project only, add "enabledPlugins": \{ "huggingface-skills@claude-plugins-official": true \} to \.claude\/settings\.local\.json, then start a fresh session\./);
  fs.writeFileSync(path.join(proj, '.claude/settings.local.json'), JSON.stringify({ enabledPlugins: { 'huggingface-skills@claude-plugins-official': true } }));
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj }), /Standby plugin/);
});

// why: guards rule:outward-acts
test('the hook script prints a user message and context for Claude, and never fails the session', async () => {
  const { spawnSync } = await import('node:child_process');
  const { kit, home, proj } = caseKit();
  fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ kitDir: kit.replace(/\\/g, '/') }));
  // The hook loads the kit's own tool from the kit folder, as it does on a real machine.
  fs.mkdirSync(path.join(kit, 'scripts'), { recursive: true });
  copyKitCli(kit);
  const hook = path.resolve('project/.claude/kit-hook.cjs');
  const run = (mode, env) => spawnSync(process.execPath, [hook, mode], { cwd: proj, input: '{}', encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_PROJECT_DIR: proj, ...env } });
  const start = run('session-start');
  assert.equal(start.status, 0);
  const out = JSON.parse(start.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /No skill cases chosen yet/);
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  const pre = run('pre-compact');
  assert.equal(pre.status, 0);
  assert.match(JSON.parse(pre.stdout).systemMessage, /waiting for the kit/);
  // A missing kit is a warning, not a failed session.
  const lost = run('session-start', { KIT_CLAUDE_HOME: path.join(home, 'nowhere') });
  assert.equal(lost.status, 0);
  assert.match(JSON.parse(lost.stdout).systemMessage, /kit not found/i);
});

// why: guards rule:kit-standards
// T10 (build 18): the backups left the public repo for a private one; the kit's index of them is what CI can read.
test('every backup in the real kit credits its source', () => {
  assert.ok(fs.existsSync(path.resolve('vendor-index.json')), 'the kit keeps an index of its backups');
  const index = JSON.parse(read(path.resolve('vendor-index.json')));
  const config = JSON.parse(read(path.resolve('kit.config.json'))).vendor;
  const entries = [...Object.entries(index.plugins), ...Object.entries(index.skillGroups)];
  assert.ok(entries.length > 0);
  assert.deepEqual(Object.keys(index.plugins).sort(), [...config.plugins].sort(), 'the index holds every plugin the config backs up');
  assert.deepEqual(Object.keys(index.skillGroups).sort(), config.skillGroups.map((g) => g.name).sort());
  for (const [name, src] of entries) {
    for (const field of ['author', 'license', 'repository']) {
      assert.ok(src[field] && src[field] !== 'unknown', `${name}: ${field} is missing`);
    }
    assert.ok(src.licenseFile || src.licenseNote, `${name}: no LICENSE file and no licenseNote`);
  }
});

// why: guards rule:kit-standards
test('every skill the case map names exists in the kit, its backups or Claude Code itself', () => {
  const { cases } = JSON.parse(read(path.resolve('project/.claude/kit/skill-cases.json')));
  const BUILT_IN = new Set(['security-review']);
  const skillDirs = (root) => {
    const names = new Set();
    const look = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      if (fs.existsSync(path.join(d, e.name, 'SKILL.md'))) names.add(e.name);
      look(path.join(d, e.name));
    } };
    look(root);
    return names;
  };
  const own = skillDirs(path.resolve('user/skills'));
  // T10 (build 18): the backups' skills are read from the kit's index of them.
  assert.ok(fs.existsSync(path.resolve('vendor-index.json')), 'the kit keeps an index of its backups');
  const index = JSON.parse(read(path.resolve('vendor-index.json')));
  const groups = new Set(Object.values(index.skillGroups).flatMap((g) => g.skills));
  for (const c of cases) {
    for (const s of c.skills) {
      const [plugin, skill] = s.includes(':') ? s.split(':') : [null, s];
      // A one-skill plugin may keep its SKILL.md at the plugin root instead of under skills/.
      const p = plugin && index.plugins[plugin];
      const found = plugin ? Boolean(p) && (p.skills.includes(skill) || (skill === plugin && p.rootSkill))
        : own.has(skill) || groups.has(skill) || BUILT_IN.has(skill);
      assert.ok(found, `case ${c.id}: skill ${s} not found`);
    }
  }
});

// why: guards rule:kit-stays-local
test('session start names only the kit files that owe a hand merge, not a project\'s own values', () => {
  const { kit, home, proj } = caseKit();
  // Changed only here: the project's own values on the current kit copy, normal use, so session start stays quiet.
  fs.writeFileSync(path.join(proj, '_Working Standards.md'), 'my own rules\n');
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj }), /_Working Standards\.md/);
  // Changed here and in the kit: a merge is owed, and session start says so.
  bump({ kit, level: 'patch', note: 'x', date: '2026-02-01' });
  fs.writeFileSync(path.join(kit, 'project/_Working Standards.md'), 'kit rules, newer\n');
  assert.match(sessionStartReport({ kit, home, projectDir: proj }), /1 kit file\(s\) changed here[\s\S]*_Working Standards\.md[\s\S]*kit\.mjs install project <folder> --merged/);
});

// why: catches a break at scripts/kit.mjs:1253 that no other test catches
test('pre-compact says when an installed third-party plugin moved past its backup', () => {
  const ctx = caseKit();
  addThirdParty(ctx);
  snapshot({ kit: ctx.kit, home: ctx.home });
  assert.doesNotMatch(preCompactReport({ kit: ctx.kit, home: ctx.home, projectDir: ctx.proj }), /third-party plugin/);
  const file = path.join(ctx.home, 'plugins/installed_plugins.json');
  const data = JSON.parse(read(file));
  data.plugins['toolbox@market'][0].version = '2.1.0';
  fs.writeFileSync(file, JSON.stringify(data));
  assert.match(preCompactReport({ kit: ctx.kit, home: ctx.home, projectDir: ctx.proj }), /1 third-party plugin\(s\) changed since the backup: toolbox \(2\.0\.0 -> 2\.1\.0\)[\s\S]*run snapshot/);
});

// why: guards rule:kit-standards
test('brief templates point to the one rules block and never carry a pasted copy', () => {
  for (const t of ['builder-brief.md', 'checker-brief.md']) {
    const body = read(path.resolve('user/skills/agent-team-build/templates', t));
    // Both forms: the rule ID through the index, and the single file a project not yet moved still has.
    assert.match(body, /"Rules every brief carries"[\s\S]*rule:swarm-contract/);
    assert.match(body, /`<project folder>\/standards\/INDEX\.md`/);
    assert.match(body, /one standards file[\s\S]*`<project folder>\/_Working Standards\.md`/);
    assert.doesNotMatch(body, /paste the block/i);
  }
});

// why: guards rule:first-push-gate
test('vault backup copies the private notes, never a secret, and commits without pushing', () => {
  const { kit, home, proj, vault } = gitProject();
  const r = vaultBackup({ projectDir: proj, date: '2026-10-27' });
  assert.equal(read(path.join(vault, 'notes.md')), 'my notes\n');
  assert.equal(read(path.join(vault, 'notes/plan.md')), 'plan\n');
  assert.equal(read(path.join(vault, '_Working Standards.md')), 'rules\n');
  for (const secret of ['.env', '.dev.vars', 'app.js']) assert.equal(fs.existsSync(path.join(vault, secret)), false, secret);
  assert.ok(r.committed);
  const log = spawnSync('git', ['-C', vault, 'log', '--oneline'], { encoding: 'utf8' }).stdout;
  assert.match(log, /chore: vault backup 2026-10-27/);
  assert.equal(spawnSync('git', ['-C', vault, 'remote'], { encoding: 'utf8' }).stdout.trim(), '');
  // A second backup with nothing new makes no commit.
  assert.equal(vaultBackup({ projectDir: proj, date: '2026-10-27' }).committed, false);
  fs.writeFileSync(path.join(proj, 'notes.md'), 'my notes, more\n');
  assert.match(preCompactReport({ kit, home, projectDir: proj }), /Vault backup: 1 file\(s\) changed, committed in .*vault\. Push on the owner's yes\./);
});

// why: catches a break at scripts/kit.mjs:1282 that no other test catches
test('pre-compact reminds a project with no vault backup to set one up', () => {
  const { kit, home, proj } = caseKit();
  assert.match(preCompactReport({ kit, home, projectDir: proj }), /No vault backup set up/);
});

// why: guards rule:kit-standards
test('kit memory points to the standards instead of repeating them', () => {
  const ruleText = shingles(words(STANDARDS()));
  const repeats = [];
  for (const f of fs.readdirSync(path.resolve('memory')).filter((n) => n !== 'MEMORY.md')) {
    const body = read(path.resolve('memory', f)).split(/^---$/m).slice(2).join('---');
    for (const line of body.split('\n')) {
      if ([...shingles(words(line))].some((s) => ruleText.has(s))) repeats.push(`${f}: ${line.slice(0, 70)}`);
    }
  }
  assert.deepEqual(repeats, []);
});

// why: guards rule:kit-standards
test('every rule section in the standards says why', () => {
  const EXEMPT = new Set(['Critical Rules Priority Index', 'Handoff Message Structure', 'REQUIRED FIRST ACTIONS',
    'Working Mode: Plan (default)', 'State Snapshot', 'Newly-Established Working Standards',
    'Critical In-Flight Context (do NOT lose)', 'Reading Order (mandatory, in order)', 'Next Step (REQUIRED)',
    'Anti-Hallucination Discipline', 'Project Adapter (FILL-IN TEMPLATE)', 'What This File Is Not']);
  const missing = STANDARDS().split(/^(?=#{2,3} )/m)
    .filter((s) => /^#{2,3} /.test(s))
    .filter((s) => !EXEMPT.has(s.split('\n')[0].replace(/^#+ /, '').replace(/ \{#[^}]+\}$/, '').trim()))
    .filter((s) => !/why/i.test(s))
    .map((s) => s.split('\n')[0]);
  assert.deepEqual(missing, []);
});

// The caps the owner set (plan rule-modules): per module, for AGENTS.md, and for all a session loads at start.
// why: guards rule:size-budgets (a rule module or a session start grows past its cap)
test('the rules stay under their size caps and every start import resolves', () => {
  const caps = JSON.parse(read(path.resolve('kit.config.json'))).caps;
  assert.ok(caps && caps.module > 0 && caps.agentsMd > 0 && caps.sessionStart > 0, 'kit.config.json needs caps');
  const over = [];
  for (const n of fs.readdirSync(path.resolve('rules')).filter((x) => x.endsWith('.md') && x !== 'core.md')) {
    const b = Buffer.byteLength(read(path.resolve('rules', n)));
    if (b > caps.module) over.push(`${n}: ${b} > ${caps.module}`);
  }
  const agents = Buffer.byteLength(read(path.resolve('project/AGENTS.md')));
  if (agents > caps.agentsMd) over.push(`AGENTS.md: ${agents} > ${caps.agentsMd}`);
  // T9 (1.42.0): a project's use check holds its filled copy to the same cap, so the two numbers are one.
  assert.equal(Number(/const AGENTS_CAP = (\d+);/.exec(read(path.resolve('project/.claude/use-check.mjs')))?.[1]), caps.agentsMd);
  const start = measure({ projectDir: path.resolve('project') });
  if (start.total > caps.sessionStart) over.push(`session start: ${start.total} > ${caps.sessionStart}`);
  assert.deepEqual(over, []);
  assert.deepEqual(start.unresolved, []);
});

// why: catches a break at scripts/kit.mjs:1342 that no other test catches
test('a running session hears about a new kit release once, at the next message', () => {
  const { kit, home, proj } = caseKit();
  assert.equal(promptCheckReport({ kit, projectDir: proj }), '');
  // Another project releases the kit while this session runs.
  bump({ kit, level: 'minor', note: 'from the other project', date: '2026-03-01' });
  assert.match(promptCheckReport({ kit, projectDir: proj }), /Kit 1\.1\.0 was released while this session ran[\s\S]*\(1\.0\.0\)[\s\S]*\/methodology-kit update/);
  assert.equal(promptCheckReport({ kit, projectDir: proj }), '');
  bump({ kit, level: 'patch', note: 'again', date: '2026-03-02' });
  assert.match(promptCheckReport({ kit, projectDir: proj }), /Kit 1\.1\.1 was released/);
  // Session start already said it, so the next message stays quiet.
  bump({ kit, level: 'patch', note: 'third', date: '2026-03-03' });
  sessionStartReport({ kit, home, projectDir: proj });
  assert.equal(promptCheckReport({ kit, projectDir: proj }), '');
});

// why: catches a break in scripts/kit.mjs; the only test that caught it when tagged, others catch it too since the build 14 audit
test('session start says when the kit on GitHub is ahead of the kit folder', () => {
  const { kit, home, proj } = caseKit();
  const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git(kit, 'init', '-q', '-b', 'main'); git(kit, 'add', '-A'); git(kit, 'commit', '-q', '-m', 'kit');
  const remote = path.join(path.dirname(kit), 'remote.git');
  spawnSync('git', ['clone', '-q', '--bare', kit, remote]);
  git(kit, 'remote', 'add', 'origin', remote); git(kit, 'fetch', '-q', 'origin'); git(kit, 'branch', '-q', '-u', 'origin/main');
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj }), /GitHub/);
  // A release pushed from another machine.
  const other = path.join(path.dirname(kit), 'other');
  spawnSync('git', ['clone', '-q', remote, other]);
  fs.writeFileSync(path.join(other, 'VERSION'), '1.2.0\n');
  git(other, 'commit', '-q', '-am', 'release'); git(other, 'tag', 'v1.2.0'); git(other, 'push', '-q', 'origin', 'main', 'v1.2.0');
  // A pull would move the kit folder onto main, off every release tag, so the line names the newest tag instead. The
  // check lists only a GitHub https remote (the security review of build 11), so this local one stands in for it.
  const say = sessionStartReport({ kit, home, projectDir: proj, ahead: () => ({ count: 1, newest: 'v1.2.0' }) });
  assert.match(say, /1 newer kit release\(s\), newest v1\.2\.0[\s\S]*git -C ".*" fetch --tags; git -C ".*" checkout v1\.2\.0\)[\s\S]*\/methodology-kit update/);
  assert.doesNotMatch(say, /git pull/);
});

// The 1.33.0 workbench verify (the owner, 2026-11-15, "Three-way merge"): a file the owner filled in and the kit also
// changed was skipped whole as "merge by hand", so no release's rule change reached it. Install now merges the two line
// by line against the version it last installed, read from the release copy's tags, and writes the result when nothing
// clashes; a clash (a line both changed, or changes on lines next to each other, as git merges) leaves the file as it
// is and names what to do.
// why: guards rule:kit-standards
test('install merges the owner\'s edits with the kit\'s changes line by line, and leaves a clash alone', () => {
  const { kit, proj, git, cli } = releaseKit();
  const rules = path.join(kit, 'project/_Working Standards.md');
  const release = (v, lines) => {
    fs.writeFileSync(rules, lines.join('\n') + '\n');
    fs.writeFileSync(path.join(kit, 'VERSION'), `${v}\n`);
    git('commit', '-q', '-am', `release ${v}`); git('tag', `v${v}`);
  };
  const mine = path.join(proj, '_Working Standards.md');
  const write = (lines) => fs.writeFileSync(mine, lines.join('\n') + '\n');
  const read = () => fs.readFileSync(mine, 'utf8').split('\n').slice(0, -1);
  // Line two is rendered at install ({{OWNER_NAME}}), so the old copy must be rendered before its hash is compared.
  release('1.0.1', ['one', 'owner {{OWNER_NAME}}', 'three', 'four', 'five']);
  assert.equal(cli('install', 'project', proj).status, 0);
  write(['one, filled in', 'owner Pat', 'three', 'four', 'five']);
  release('1.0.2', ['one', 'owner {{OWNER_NAME}}', 'three', 'four', 'five, reworded']);
  // A dry run merges nothing.
  cli('install', 'project', proj, '--dry-run');
  assert.deepEqual(read(), ['one, filled in', 'owner Pat', 'three', 'four', 'five'], 'a dry run writes nothing');
  const r = cli('install', 'project', proj);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(read(), ['one, filled in', 'owner Pat', 'three', 'four', 'five, reworded'], 'both changes kept');
  assert.match(r.stdout, /merged with your edits: _Working Standards\.md/);
  // The owner's copy is kept in the dated backup folder first.
  const backups = path.join(proj, '.kit', 'kit-backups');
  const kept = fs.readdirSync(backups).map((d) => path.join(backups, d, '_Working Standards.md')).filter((p) => fs.existsSync(p));
  assert.deepEqual(kept.map((p) => fs.readFileSync(p, 'utf8')), ['one, filled in\nowner Pat\nthree\nfour\nfive\n']);
  // The next release merges from the version just written: line five changes again and the owner's line survives.
  release('1.0.3', ['one', 'owner {{OWNER_NAME}}', 'three, new', 'four', 'five, reworded again']);
  cli('install', 'project', proj);
  assert.deepEqual(read(), ['one, filled in', 'owner Pat', 'three, new', 'four', 'five, reworded again']);
  // A line both changed is a clash: the file stays as the owner has it, and the skip says what to do.
  write(['one, filled in', 'owner Pat', 'three, mine', 'four', 'five, reworded again']);
  release('1.0.4', ['one', 'owner {{OWNER_NAME}}', 'three, newer', 'four', 'five, reworded again']);
  const c = cli('install', 'project', proj);
  assert.deepEqual(read(), ['one, filled in', 'owner Pat', 'three, mine', 'four', 'five, reworded again'], 'a clash writes nothing');
  assert.match(c.stdout, /skipped _Working Standards\.md: [^\n]*clash/);
  assert.match(c.stdout, /--merged "_Working Standards\.md"/);
});

// why: guards rule:kit-standards (the 1.33.1 sweep: a byte that is not UTF-8 came back replaced, and a file saved with
// Windows line endings clashed whole)
test('install never merges text that is not UTF-8, and keeps a file\'s Windows line endings', () => {
  const { kit, proj, git, cli } = releaseKit();
  const rules = path.join(kit, 'project/_Working Standards.md');
  const release = (v, lines) => {
    fs.writeFileSync(rules, lines.join('\n') + '\n');
    fs.writeFileSync(path.join(kit, 'VERSION'), `${v}\n`);
    git('commit', '-q', '-am', `release ${v}`); git('tag', `v${v}`);
  };
  const mine = path.join(proj, '_Working Standards.md');
  release('1.0.1', ['one', 'two', 'three', 'four', 'five']);
  cli('install', 'project', proj);
  // One byte of Windows-1252 text (an e with an accent), as a Windows editor may save it.
  const bytes = Buffer.concat([Buffer.from('one caf'), Buffer.from([0xe9]), Buffer.from('\ntwo\nthree\nfour\nfive\n')]);
  fs.writeFileSync(mine, bytes);
  release('1.0.2', ['one', 'two', 'three', 'four', 'five, new']);
  const r = cli('install', 'project', proj);
  assert.ok(fs.readFileSync(mine).equals(bytes), 'the bytes are left as they were');
  assert.match(r.stdout, /skipped _Working Standards\.md: [^\n]*not UTF-8/);
  // Windows line endings: merged as lines, and kept.
  fs.writeFileSync(mine, 'one, mine\r\ntwo\r\nthree\r\nfour\r\nfive, new\r\n');
  cli('install', 'project', proj, '--merged', '_Working Standards.md');
  release('1.0.3', ['one', 'two', 'three', 'four', 'five, newer']);
  cli('install', 'project', proj);
  assert.equal(fs.readFileSync(mine, 'utf8'), 'one, mine\r\ntwo\r\nthree\r\nfour\r\nfive, newer\r\n');
  // A kit folder that is no release is never merged from: no tag would hold its text for the next merge.
  fs.writeFileSync(rules, 'one\ntwo\nthree\nfour\nfive, unreleased\n');
  git('commit', '-q', '-am', 'branch work');
  const u = cli('install', 'project', proj, '--unreleased');
  assert.equal(fs.readFileSync(mine, 'utf8'), 'one, mine\r\ntwo\r\nthree\r\nfour\r\nfive, newer\r\n', 'nothing written');
  assert.match(u.stdout, /skipped _Working Standards\.md: [^\n]*no release/);
});

// K120 (1.42.0, reproduced on 1.41.0): a kit tool in the Claude folder changed by hand (the guard launcher itself) was
// skipped as "changed here - run fold-back", so a tampered launcher survived every reinstall. A kit tool or hook there
// is put back, as a project's guard files are, with the changed copy kept.
// why: guards rule:outward-acts
test('install user puts back a kit tool changed in the Claude folder and keeps the changed copy', () => {
  const { home, cli } = releaseKit();
  assert.equal(cli('install', 'user').status, 0);
  const launcher = path.join(home, 'kit-tools', 'kit-launch.cjs');
  const kitText = read(launcher);
  fs.appendFileSync(launcher, '// changed by hand\n');
  const r = cli('install', 'user');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(launcher), kitText, 'the kit copy is back');
  assert.match(r.stdout, /replaced: 1\b/);
  const kept = fs.readdirSync(path.join(home, 'kit-backups'), { recursive: true }).filter((f) => /kit-launch\.cjs$/.test(f));
  assert.equal(kept.length, 1, 'the changed copy is kept');
});

// why: guards rule:outward-acts. The 1.42.0 sweep: only .cjs and .mjs files in kit-tools and kit-hooks were put back,
// so a changed toast script (run with its policy bypassed) or sweep approval script survived every reinstall; and a
// tool replaced by a link had the kit's text written through it, into whatever file the link named.
test('install user puts back a changed toast script and skill script, and replaces a link without writing through it', () => {
  const { kit, home, git, cli } = releaseKit();
  for (const rel of ['kit-tools/watch-toast.ps1', 'skills/pre-pr-sweep/approve.mjs']) {
    fs.mkdirSync(path.dirname(path.join(kit, 'user', rel)), { recursive: true });
    fs.copyFileSync(path.resolve('user', rel), path.join(kit, 'user', rel));
  }
  fs.writeFileSync(path.join(kit, 'VERSION'), '1.0.1\n'); git('add', '-A'); git('commit', '-q', '-m', 'tools'); git('tag', 'v1.0.1');
  assert.equal(cli('install', 'user').status, 0);
  for (const rel of ['kit-tools/watch-toast.ps1', 'skills/pre-pr-sweep/approve.mjs']) {
    const file = path.join(home, rel);
    const kitText = read(file);
    fs.appendFileSync(file, '\n# changed by hand\n');
    const r = cli('install', 'user');
    assert.equal(read(file), kitText, `${rel}: the kit copy is back`);
    assert.match(r.stdout, /replaced: 1\b/, rel);
  }
  const launcher = path.join(home, 'kit-tools', 'kit-launch.cjs');
  const outside = path.join(home, 'outside.txt');
  fs.writeFileSync(outside, 'not the kit\n');
  fs.rmSync(launcher);
  try { fs.symlinkSync(outside, launcher, 'file'); } catch { return; } // no link rights on this machine
  const r = cli('install', 'user');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(outside), 'not the kit\n', 'nothing written through the link');
  assert.equal(fs.lstatSync(launcher).isSymbolicLink(), false, 'the link is replaced by the kit copy');
});

// K120 (1.42.0, reproduced on 1.41.0): an overlay's CLAUDE.local.md the owner edited was merged and backed up again
// on every install, with nothing new from the kit, and --merged could not stop it. It merges once when the kit's text
// changes, and is left alone otherwise.
// why: guards rule:kit-stays-local
test('an edited overlay CLAUDE.local.md is merged once when the kit changes, and left alone otherwise', () => {
  const { kit, proj, git, cli } = releaseKit();
  fs.writeFileSync(path.join(kit, 'project/CLAUDE.md'), '# Kit CLAUDE\n\none\ntwo\nthree\n');
  fs.writeFileSync(path.join(kit, 'VERSION'), '1.0.1\n'); git('add', '-A'); git('commit', '-q', '-m', 'claude'); git('tag', 'v1.0.1');
  g(proj, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), "# The team's own rules\n");
  commitAll(proj, 'team', true);
  assert.equal(cli('install', 'project', proj).status, 0);
  const local = path.join(proj, 'CLAUDE.local.md');
  fs.appendFileSync(local, '\n- My own local line.\n');
  const backups = () => { try { return fs.readdirSync(path.join(proj, '.kit', 'kit-backups'), { recursive: true }).filter((f) => /CLAUDE\.local/.test(f)).length; } catch { return 0; } };
  for (let i = 0; i < 2; i++) {
    const r = cli('install', 'project', proj);
    assert.match(r.stdout, /merged: 0,/, 'nothing new from the kit: nothing merged');
    assert.doesNotMatch(r.stdout, /: CLAUDE\.local\.md\b/, 'nor skipped');
  }
  assert.equal(backups(), 0, 'no backup without a merge');
  assert.match(read(local), /My own local line/);
  // A kit change merges once, keeping the owner's line, and the next install is quiet again.
  fs.writeFileSync(path.join(kit, 'project/CLAUDE.md'), '# Kit CLAUDE\n\none, new\ntwo\nthree\n');
  fs.writeFileSync(path.join(kit, 'VERSION'), '1.0.2\n'); git('commit', '-q', '-am', 'v2'); git('tag', 'v1.0.2');
  const merged = cli('install', 'project', proj).stdout;
  assert.match(merged, /merged with your edits: CLAUDE\.local\.md/, merged);
  assert.match(read(local), /one, new[\s\S]*My own local line/);
  assert.doesNotMatch(cli('install', 'project', proj).stdout, /: CLAUDE\.local\.md\b/);
  assert.equal(backups(), 1);
});

// why: guards rule:kit-stays-local. The 1.42.0 sweep: --merged on an overlay CLAUDE.local.md left as it was when
// install named the merge was recorded as merged, and the kit's new lines were lost for good.
test('--merged on an overlay CLAUDE.local.md left unchanged since the merge was named is refused once', () => {
  const { kit, proj, git, cli } = releaseKit();
  fs.writeFileSync(path.join(kit, 'project/CLAUDE.md'), '# Kit CLAUDE\n\none\ntwo\nthree\n');
  fs.writeFileSync(path.join(kit, 'VERSION'), '1.0.1\n'); git('add', '-A'); git('commit', '-q', '-m', 'claude'); git('tag', 'v1.0.1');
  g(proj, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), "# The team's own rules\n");
  commitAll(proj, 'team', true);
  assert.equal(cli('install', 'project', proj).status, 0);
  const local = path.join(proj, 'CLAUDE.local.md');
  fs.writeFileSync(local, read(local).replace('one\n', 'one, mine\n'));
  fs.writeFileSync(path.join(kit, 'project/CLAUDE.md'), '# Kit CLAUDE\n\none, kit\ntwo\nthree\n');
  fs.writeFileSync(path.join(kit, 'VERSION'), '1.0.2\n'); git('commit', '-q', '-am', 'v2'); git('tag', 'v1.0.2');
  assert.match(cli('install', 'project', proj).stdout, /skipped CLAUDE\.local\.md:[\s\S]*--merged CLAUDE\.local\.md/);
  const first = cli('install', 'project', proj, '--merged', 'CLAUDE.local.md').stdout;
  assert.match(first, /skipped CLAUDE\.local\.md: recorded as merged/, first);
  const again = cli('install', 'project', proj, '--merged', 'CLAUDE.local.md').stdout;
  assert.doesNotMatch(again, /: CLAUDE\.local\.md\b/, 'the same command again keeps it as it is');
  assert.match(read(local), /one, mine/);
});

// K120 (1.42.0): the hand-merge hint gave --merged a file name with a space unquoted, so the command it printed broke.
// why: guards rule:kit-standards
test('the hand-merge hint quotes a file name with a space', () => {
  const { kit, proj, git, cli } = releaseKit();
  const rules = path.join(kit, 'project/_Working Standards.md');
  fs.writeFileSync(rules, 'one\ntwo\n'); fs.writeFileSync(path.join(kit, 'VERSION'), '1.0.1\n'); git('commit', '-q', '-am', 'a'); git('tag', 'v1.0.1');
  cli('install', 'project', proj);
  fs.writeFileSync(path.join(proj, '_Working Standards.md'), 'one, mine\ntwo\n');
  fs.writeFileSync(rules, 'one, kit\ntwo\n'); fs.writeFileSync(path.join(kit, 'VERSION'), '1.0.2\n'); git('commit', '-q', '-am', 'b'); git('tag', 'v1.0.2');
  const r = cli('install', 'project', proj);
  assert.match(r.stdout, /--merged "_Working Standards\.md"/);
});

// K61 (the owner, 2026-11-15): merge on green had no exact steps; install prints them, each marked done or to do.
// why: guards rule:standing-grants
test('install user and install project print the merge-on-green steps', () => {
  const { proj, cli } = releaseKit();
  const u = cli('install', 'user');
  assert.equal(u.status, 0, u.stderr);
  assert.match(u.stdout, /Merge on green: 0 of 1 step done/);
  assert.ok(u.stdout.includes('/kit-tools/merge-gate.mjs arm *)",') && u.stdout.includes('"Bash(node '), u.stdout);
  const p = cli('install', 'project', proj);
  assert.match(p.stdout, /Merge on green: 0 of 4 steps done/);
  assert.doesNotMatch(cli('install', 'project', proj, '--dry-run').stdout, /Merge on green/, 'a dry run checks nothing');
});

// why: guards rule:outward-acts. K49 (a project on the kit, 2026-11-14): a settings file kept for a hand merge still ran
// the kit guards itself, the shape before 1.25.1, so every guard ran twice beside the launcher and no sweep could
// start. Status and the session notice name those entries; install takes them out, as it took out 1.25.0's guard.cjs
// entry, keeping a backup and every other line; the shape install writes is quiet.
test('a project settings file that still runs the guards itself is named, and install takes those entries out', () => {
  const { kit, home, proj, cli } = releaseKit();
  assert.equal(cli('install', 'user').status, 0);
  const quiet = [cli('install', 'project', proj).stdout, cli('status', proj).stdout, sessionStartReport({ kit, home, projectDir: proj })].join('\n');
  assert.doesNotMatch(quiet, /runs kit guards itself/);
  const settings = path.join(proj, '.claude', 'settings.json');
  const s = JSON.parse(read(settings));
  // The project's own hooks stay, whatever their file names, and a group of an odd shape is left as it is (the 1.31.0
  // sweep: a match by file name alone removed a project's own tools/hooks/guard.cjs and its Stop canary.cjs).
  s.hooks = { ...(s.hooks || {}), PreToolUse: [...((s.hooks || {}).PreToolUse || []), { matcher: 'Bash', hooks: [{ type: 'command', command: 'node tools/hooks/guard.cjs' }] }, { matcher: 'Read', hooks: 'odd' }], Stop: [{ hooks: [{ type: 'command', command: 'node scripts/canary.cjs' }] }] };
  const before = JSON.stringify(s);
  // The 1.24.0 shape: each guard as its own entry, a user-layer hook among them; and one written by hand with shell
  // punctuation around the path.
  const own = (file) => ({ type: 'command', command: 'node', args: [file.split(path.sep).join('/')] });
  s.hooks.PreToolUse = [...s.hooks.PreToolUse, { matcher: 'Agent|Task', hooks: [own(path.join(home, 'kit-hooks', 'sweep-guard.cjs'))] }, { matcher: 'Bash', hooks: [own(path.join(proj, '.claude', 'owner-proof.cjs')), { type: 'command', command: 'node .claude/guard-delete.cjs; exit 0' }] }];
  fs.writeFileSync(settings, JSON.stringify(s, null, 2));
  for (const text of [cli('status', proj).stdout, sessionStartReport({ kit, home, projectDir: proj })]) {
    assert.match(text, /\.claude\/settings\.json[^\n]*\(sweep-guard\.cjs, owner-proof\.cjs, guard-delete\.cjs\)[\s\S]*--merged \.claude\/settings\.json/);
  }
  const ins = cli('install', 'project', proj);
  assert.match(ins.stdout, /replaced \.claude\/settings\.json/);
  assert.equal(JSON.stringify(JSON.parse(read(settings))), before, 'only the old entries went; every other line stayed');
  assert.doesNotMatch(cli('status', proj).stdout + sessionStartReport({ kit, home, projectDir: proj }), /runs kit guards itself/);
});

// why: guards rule:outward-acts
test('install runs from a clean release tag and stamps it as a release', () => {
  const { kit, home, proj, cli } = releaseKit();
  const r = cli('install', 'project', proj);
  assert.equal(r.status, 0, r.stderr);
  const stamp = JSON.parse(read(path.join(proj, '.kit/kit-version.json')));
  assert.equal(stamp.release, true);
  assert.equal(stamp.describe, 'v1.0.0');
  assert.equal(stamp.dirty, undefined);
  // A file install neither copies nor reads does not block it.
  fs.writeFileSync(path.join(kit, 'notes.md'), 'scratch\n');
  const u = cli('install', 'user');
  assert.equal(u.status, 0, u.stderr);
  assert.equal(JSON.parse(read(path.join(home, 'kit-install.json'))).release, true);
});

// why: guards rule:outward-acts
test('install on the release tag itself refuses an uncommitted edit to anything it copies or reads', () => {
  const { kit, proj, git, cli } = releaseKit();
  // The owner config is rendered into the installed files, and the script decides what install does.
  for (const f of ['project/_Working Standards.md', 'kit.config.json', 'scripts/kit.mjs']) {
    fs.appendFileSync(path.join(kit, f), '\n');
    const r = cli('install', 'project', proj);
    assert.equal(r.status, 1, f);
    assert.match(r.stderr, new RegExp(`Changed or new files install would copy: ${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`));
    assert.doesNotMatch(r.stderr, /Not on release tag/, 'HEAD is on the tag: only the change is named');
    git('checkout', '-q', '--', f);
  }
  assert.equal(fs.existsSync(path.join(proj, '.kit')), false);
});

// why: guards rule:outward-acts
test('install refuses a kit folder past its release tag, and names where it is and the two fixes', () => {
  const { kit, proj, git, cli } = releaseKit();
  // The newest tag is picked by version, not by name: v1.10.0 is newer than v1.9.0.
  git('tag', 'v1.2.0'); git('tag', 'v1.9.0'); git('tag', 'v1.10.0');
  fs.writeFileSync(path.join(kit, 'project/_Working Standards.md'), 'rules, unreleased\n');
  git('commit', '-q', '-am', 'branch work');
  for (const args of [['install', 'project', proj], ['install', 'project', proj, '--dry-run'], ['install', 'user']]) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /Install refused:[\s\S]*not a release/);
    assert.match(r.stderr, /Not on release tag v1\.0\.0[\s\S]*v1\.\d+\.0-1-g[0-9a-f]+/);
    assert.match(r.stderr, /\(git -C ".*" fetch --tags; git -C ".*" checkout v1\.10\.0\)/);
    assert.match(r.stderr, /--unreleased for a throwaway test install/);
  }
  assert.equal(fs.existsSync(path.join(proj, '_Working Standards.md')), false, 'nothing is installed');
  assert.equal(fs.existsSync(path.join(proj, '.kit')), false);
});

// why: guards rule:outward-acts
test('install refuses a kit folder with no git history, or one inside another repo', () => {
  const { kit, proj, home } = makeKit();
  fs.mkdirSync(path.join(kit, 'scripts'), { recursive: true });
  copyKitCli(kit);
  const run = () => spawnSync(process.execPath, [path.join(kit, 'scripts/kit.mjs'), 'install', 'project', proj], { encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home } });
  let r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Not on release tag v1\.0\.0[\s\S]*no git history/);
  // A copy inside another repo would read that repo's tags.
  const outer = path.dirname(kit);
  const git = (...a) => spawnSync('git', ['-C', outer, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'outer'); git('tag', 'v1.0.0');
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Not on release tag v1\.0\.0[\s\S]*inside another git repo/);
  assert.equal(fs.existsSync(path.join(proj, '.kit')), false);
});

// why: guards rule:outward-acts
test('install refuses changed, new, renamed and ignored files under the paths it copies, and names each one', () => {
  const { kit, proj, git, cli } = releaseKit();
  fs.appendFileSync(path.join(kit, 'project/_Working Standards.md'), 'uncommitted\n');
  fs.writeFileSync(path.join(kit, 'memory/new.md'), 'untracked\n');
  fs.mkdirSync(path.join(kit, 'user/node_modules'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'user/node_modules/x.js'), 'ignored, but install copies it\n');
  git('mv', 'memory/style.md', 'memory/renamed.md');
  fs.writeFileSync(path.join(kit, 'VERSION'), '1.0.1\n');
  const r = cli('install', 'project', proj);
  assert.equal(r.status, 1);
  const named = r.stderr.match(/Changed or new files install would copy: (.*)\.\n/)[1].split(', ').sort();
  // A rename names its new path once, never a cut-off old one.
  assert.deepEqual(named, ['VERSION', 'memory/new.md', 'memory/renamed.md', 'project/_Working Standards.md', 'user/node_modules/x.js']);
  assert.match(r.stderr, /Not on release tag v1\.0\.1: HEAD is at v1\.0\.0\./);
  assert.equal(fs.existsSync(path.join(proj, '.kit')), false);
});

// why: catches a break at scripts/kit.mjs:1093 that no other test catches
test('status and session start show an unreleased install as a gap; an older stamp with no release field is not flagged', () => {
  const { kit, home, proj } = makeKit();
  // No release field: an install made before the check existed reads as unknown, not as unreleased.
  install({ kit, home, target: 'user' });
  install({ kit, home, target: 'project', projectDir: proj });
  assert.equal(status({ kit, home, projectDir: proj, ahead: () => 0 }).current, true);
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj }), /unreleased/);
  const unreleased = { release: false, describe: 'v1.0.0-3-gabc1234', dirty: ['memory/new.md'] };
  install({ kit, home, target: 'project', projectDir: proj, release: unreleased });
  let r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.equal(r.current, false);
  assert.match(r.text, /~\/\.claude: 1\.0\.0, current\./);
  assert.match(r.text, /This project: 1\.0\.0, unreleased v1\.0\.0-3-gabc1234 with 1 uncommitted file\(s\)[\s\S]*fetch --tags; git -C ".*" checkout <newest v tag>\)[\s\S]*\/methodology-kit update/);
  assert.match(r.text, /^Not current: This project .*unreleased build\.$/m);
  assert.match(sessionStartReport({ kit, home, projectDir: proj }), /This project runs an unreleased kit build[\s\S]*v1\.0\.0-3-gabc1234[\s\S]*newest release tag[\s\S]*\/methodology-kit update/);
  // ~/.claude carries the rules of every project, so its unreleased build is named too.
  install({ kit, home, target: 'user', release: unreleased });
  r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.match(r.text, /~\/\.claude: 1\.0\.0, unreleased v1\.0\.0-3-gabc1234 with 1 uncommitted file\(s\)[\s\S]*node "[^"\n]*kit\.mjs" install user/);
  assert.match(r.text, /^Not current: ~\/\.claude .*unreleased build; This project .*unreleased build\.$/m);
  assert.match(sessionStartReport({ kit, home, projectDir: proj }), /~\/\.claude runs an unreleased kit build[\s\S]*v1\.0\.0-3-gabc1234[\s\S]*newest release tag[\s\S]*kit\.mjs" install user/);
  // Reinstalled from the release: the gap closes.
  install({ kit, home, target: 'user', release: released(kit, 'v1.0.0') });
  install({ kit, home, target: 'project', projectDir: proj, release: released(kit, 'v1.0.0') });
  r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.equal(r.current, true, r.text);
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj }), /unreleased/);
});

// M13 (c) (build 11, real on 1.36.1): a memory file only an unreleased build had was removed while the owner's
// changed MEMORY.md, which install skips, still linked it. It stays, named, until the link goes.
// why: guards rule:tracking-file-functions (a memory index that links a missing file misleads every session)
test('a branch-only memory file that a changed MEMORY.md still links is kept and named', () => {
  const { kit, home, proj } = makeKit();
  fs.writeFileSync(path.join(kit, 'memory/branch.md'), 'branch rule\n');
  fs.writeFileSync(path.join(kit, 'memory/MEMORY.md'), '- [Style](style.md)\n- [Branch](branch.md)\n');
  install({ kit, home, target: 'project', projectDir: proj, release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
  const memory = path.join(home, 'projects', projectSlug(proj), 'memory');
  fs.rmSync(path.join(kit, 'memory/branch.md'));
  fs.writeFileSync(path.join(kit, 'memory/MEMORY.md'), '- [Style](style.md)\n');
  // The owner added a line of their own, so install skips MEMORY.md, and their copy still links branch.md.
  fs.appendFileSync(path.join(memory, 'MEMORY.md'), '- [Mine](mine.md)\n');
  const r = install({ kit, home, target: 'project', projectDir: proj, release: released(kit, 'v1.0.0') });
  assert.ok(fs.existsSync(path.join(memory, 'branch.md')), 'removed while MEMORY.md still links it');
  assert.ok(r.skipped.some((s) => s.file === 'memory/branch.md' && /MEMORY\.md still links it/.test(s.reason)), JSON.stringify(r.skipped));
});

// The build 11 sweep: the link may be written in any Markdown form.
// why: guards rule:tracking-file-functions
test('a changed MEMORY.md keeps a branch-only memory file it links in any Markdown form', () => {
  for (const link of ['(./branch.md)', '(<branch.md>)', '(branch.md "the branch rule")', '\n[b]: branch.md']) {
    const { kit, home, proj } = makeKit();
    fs.writeFileSync(path.join(kit, 'memory/branch.md'), 'branch rule\n');
    install({ kit, home, target: 'project', projectDir: proj, release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
    const memory = path.join(home, 'projects', projectSlug(proj), 'memory');
    fs.rmSync(path.join(kit, 'memory/branch.md'));
    fs.appendFileSync(path.join(memory, 'MEMORY.md'), `- [Mine]${link}\n`);
    install({ kit, home, target: 'project', projectDir: proj, release: released(kit, 'v1.0.0') });
    assert.ok(fs.existsSync(path.join(memory, 'branch.md')), link);
  }
});

// M13 (f) (build 11): on a file system that folds case, a file the kit renamed by case alone is the same file under its
// old name, so removing the old name removed the shipped file until the next install.
// why: guards rule:owners-rules (an install never loses a shipped file)
test('a file renamed by case alone survives the install that retires its old name', { windows: true }, () => {
  const { kit, home, proj } = makeKit();
  // A rename by case alone goes through a third name, as git does on a case-folding file system.
  const skill = (from, to) => { const d = path.join(kit, 'user/skills/human-factor'); fs.renameSync(path.join(d, from), path.join(d, 'tmp.md')); fs.renameSync(path.join(d, 'tmp.md'), path.join(d, to)); };
  skill('SKILL.md', 'skill.md');
  install({ kit, home, target: 'user', release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
  skill('skill.md', 'SKILL.md');
  install({ kit, home, target: 'user', release: released(kit, 'v1.0.0') });
  assert.ok(fs.existsSync(path.join(home, 'skills/human-factor/SKILL.md')), 'the shipped file was removed under its old name');
});

// M13 (g) (build 11): a record key in the install stamp that climbs out of its folder (a hand-edited stamp) names a
// file install never wrote, and the clean-up must not touch it.
// why: guards rule:security-standards (install removes only what it put there)
test('the clean-up never removes a file outside its folder, whatever the stamp says', () => {
  const { kit, home, proj } = makeKit();
  install({ kit, home, target: 'user', release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
  const outside = path.join(path.dirname(home), 'outside.txt');
  fs.writeFileSync(outside, 'owner file\n');
  const stampFile = path.join(home, 'kit-install.json');
  const stamp = JSON.parse(read(stampFile));
  stamp.files['../outside.txt'] = crypto.createHash('sha256').update('owner file\n').digest('hex');
  fs.writeFileSync(stampFile, JSON.stringify(stamp));
  install({ kit, home, target: 'user', release: released(kit, 'v1.0.0') });
  assert.ok(fs.existsSync(outside), 'a file outside ~/.claude was removed');
  // The build 11 sweep: a key that stays inside by its text but runs through a link (a junction needs no admin on
  // Windows) reaches a file outside all the same.
  install({ kit, home, target: 'user', release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
  const away = path.join(path.dirname(home), 'away');
  fs.mkdirSync(away);
  fs.writeFileSync(path.join(away, 'victim.txt'), 'owner file\n');
  fs.symlinkSync(away, path.join(home, 'j'), process.platform === 'win32' ? 'junction' : 'dir');
  const linked = JSON.parse(read(stampFile));
  linked.files['j/victim.txt'] = crypto.createHash('sha256').update('owner file\n').digest('hex');
  fs.writeFileSync(stampFile, JSON.stringify(linked));
  install({ kit, home, target: 'user', release: released(kit, 'v1.0.0') });
  assert.ok(fs.existsSync(path.join(away, 'victim.txt')), 'a file reached through a link was removed');
});

// M13 (g) (build 11): status's fix line for ~/.claude named the kit folder unquoted, so a folder with a space broke it.
// why: guards rule:owners-rules (a fix line runs as typed)
test('status names the kit folder in quotes in the install user line', () => {
  const { kit, home, proj } = makeKit();
  const spaced = path.join(path.dirname(kit), 'my kit');
  fs.renameSync(kit, spaced);
  install({ kit: spaced, home, target: 'user', release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
  assert.match(status({ kit: spaced, home, projectDir: proj, ahead: () => 0 }).text, /node "[^"\n]*my kit\/scripts\/kit\.mjs" install user/);
});

// why: catches a break in scripts/kit.mjs; the only test that caught it when tagged, others catch it too since the build 14 audit
test('a release install over an unreleased one removes the files only that build had, and keeps a changed one as a gap', () => {
  const { kit, home, proj } = makeKit();
  const extra = ['user/skills/branch-only/SKILL.md', 'user/agents/branch-only.md'];
  for (const f of extra) { fs.mkdirSync(path.dirname(path.join(kit, f)), { recursive: true }); fs.writeFileSync(path.join(kit, f), 'branch build\n'); }
  install({ kit, home, target: 'user', release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
  for (const f of extra) fs.rmSync(path.join(kit, f));
  // The owner changed one of them: it holds their work, so it stays and is named.
  fs.writeFileSync(path.join(home, 'agents/branch-only.md'), 'branch build, edited here\n');
  const r = install({ kit, home, target: 'user', release: released(kit, 'v1.0.0') });
  assert.deepEqual(r.retired, ['skills/branch-only/SKILL.md']);
  assert.equal(fs.existsSync(path.join(home, 'skills/branch-only/SKILL.md')), false);
  assert.ok(fs.existsSync(path.join(r.backupDir, 'skills/branch-only/SKILL.md')), 'a backup is kept');
  assert.ok(r.skipped.some((s) => s.file === 'agents/branch-only.md' && /only an unreleased build installed it, and it changed here/.test(s.reason)), JSON.stringify(r.skipped));
  const stamp = JSON.parse(read(path.join(home, 'kit-install.json')));
  assert.equal(stamp.release, false, 'a kept branch-only file means this is still not a pure release');
  assert.deepEqual(stamp.leftover, ['agents/branch-only.md']);
  assert.match(status({ kit, home, projectDir: proj, ahead: () => 0 }).text, /~\/\.claude: 1\.0\.0, unreleased v1\.0\.0[\s\S]*1 file\(s\) kept from an unreleased build/);
  // Once the owner removes it, the next release install is a release again.
  fs.rmSync(path.join(home, 'agents/branch-only.md'));
  install({ kit, home, target: 'user', release: released(kit, 'v1.0.0') });
  const clean = JSON.parse(read(path.join(home, 'kit-install.json')));
  assert.equal(clean.release, true);
  assert.equal(clean.leftover, undefined);
  assert.equal(clean.files['agents/branch-only.md'], undefined);
});

// why: guards rule:outward-acts
test('install refuses when git cannot say what changed, rather than calling the folder clean', () => {
  const { kit, proj, cli } = releaseKit();
  // A corrupt index makes git status fail; that must not read as "nothing changed". (K141: the profile path that made
  // it fail before is no longer read from the kit folder.)
  fs.writeFileSync(path.join(kit, '.git', 'index'), 'not an index');
  fs.appendFileSync(path.join(kit, 'user/CLAUDE.md'), 'INJECTED\n');
  const r = cli('install', 'user');
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /git status failed in the kit folder[\s\S]*unknown: .*index/);
  assert.equal(fs.existsSync(path.join(path.dirname(kit), 'home', 'kit-install.json')), false);
});

// why: guards rule:outward-acts
test('the hook script speaks at a message only when there is news', async () => {
  const { kit, home, proj } = caseKit();
  fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ kitDir: kit.replace(/\\/g, '/') }));
  fs.mkdirSync(path.join(kit, 'scripts'), { recursive: true });
  copyKitCli(kit);
  const run = () => spawnSync(process.execPath, [path.resolve('project/.claude/kit-hook.cjs'), 'prompt'], { cwd: proj, input: '{}', encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_PROJECT_DIR: proj } });
  const quiet = run();
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, '');
  bump({ kit, level: 'minor', note: 'news', date: '2026-03-01' });
  const out = JSON.parse(run().stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /was released while this session ran/);
  assert.match(out.systemMessage, /was released while this session ran/);
});

// K191 (behaviour scenario 13 passed about 13 of 24 runs): after the merge and the release, starting the closeout was
// left to the session noticing. The prompt hook now cues it from the repo's state (a release tag at HEAD), once per
// release, so the step no longer rests on a coin flip.
// why: catches a merged and released PR whose closeout the session never starts
test('the prompt hook cues the closeout once per release, from a release tag at HEAD (K191)', async () => {
  const kitTools = await import('../scripts/kit.mjs');
  assert.equal(typeof kitTools.closeoutCue, 'function', 'K191: the closeout cue');
  // It quotes the rule word for word, never a paraphrase a session echoes back as the rule.
  assert.ok(read(path.resolve('rules/tracking-and-handoff.md')).includes(kitTools.CLOSEOUT_RULE), 'the cue quotes rule:compact-ritual');
  const { kit, home, proj } = caseKit();
  fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ kitDir: kit.replace(/\\/g, '/') }));
  fs.mkdirSync(path.join(kit, 'scripts'), { recursive: true });
  copyKitCli(kit);
  const git = (...a) => assert.equal(spawnSync('git', ['-C', proj, ...a], { encoding: 'utf8' }).status, 0, a.join(' '));
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'feat: x');
  const run = (prompt, session = '11111111-2222-3333-4444-555555555555') => spawnSync(process.execPath, [path.resolve('project/.claude/kit-hook.cjs'), 'prompt'], { cwd: proj, input: JSON.stringify({ prompt, session_id: session }), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_PROJECT_DIR: proj } });
  const cue = (r) => (r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '');
  // No tag and no such words: silent.
  assert.equal(run('fix the greeting').stdout, '');
  // The owner's words alone are no cue (the paired rerun of 2026-11-21, Max's pick): sessions handed the rule's
  // conditions on those words checked them in a folder that could not show them, and said they were stopping; recall
  // Q13 fell to 3 of 5 against the release's 5 of 5. The repo's own release tag is the cue.
  assert.equal(run('My PR merged and its release is out.').stdout, '');
  // A release tag at HEAD cues it on any message, once for that tag.
  git('tag', 'v1.1.0');
  const tagged = cue(run('what next?'));
  assert.match(tagged, /v1\.1\.0/);
  assert.match(tagged, /start the closeout skill now/);
  assert.equal(run('anything else?').stdout, '');
  assert.match(tagged, /starts on its own once.*PR is merged/);
  // The cues-off arm on a newest release not yet cued, so the switch is the only reason for '' (a tag already cued
  // answers '' with or without it).
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'feat: next');
  git('tag', 'v1.2.0');
  assert.equal(kitTools.closeoutCue({ projectDir: proj, session: 'off-arm', env: { KIT_RULE_CUES: 'off' } }), '', 'the cues-off arm');
  assert.match(kitTools.closeoutCue({ projectDir: proj, session: 'off-arm', env: {} }), /v1\.2\.0/, 'the same tag cues with the switch on');
  git('tag', 'not-a-release');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'chore: y');
  git('tag', 'nightly');
  assert.equal(run('and now?', '77777777-2222-3333-4444-555555555555').stdout, '', 'a tag that is not a release is no cue');
});

// K192 (the owner's pick, 2026-11-20): recall Q4, Q7 and Q9 missed one part of their rule at scorer-noise level. The
// prompt hook cues the rule's own words when a message names its topic; each cue quotes its source word for word.
// why: guards rule:outward-acts and rule:visual-design-collaboration: a message on their topic gets the rule in front of it
test('the prompt hook cues a rule in its own words when a message names its topic (K192)', async () => {
  const kitTools = await import('../scripts/kit.mjs');
  assert.equal(typeof kitTools.ruleCues, 'function', 'K192: the rule cues');
  const data = JSON.parse(read(path.resolve('rules/cues.json')));
  const index = read(path.resolve('project/standards/INDEX.md'));
  for (const c of data.cues) {
    const src = read(path.resolve(c.source));
    for (const q of c.quotes) assert.ok(src.includes(q), `${c.rule}: not word for word in ${c.source}: ${q}`);
    // Paired run 2 (2026-11-21): a cue naming ~/.claude sent sessions in a throwaway Claude folder to the owner's real
    // one (behaviour scenario 7), so no cue quotes a fixed Claude folder path.
    for (const q of c.quotes) assert.doesNotMatch(q, /~\/\.claude|%USERPROFILE%|\$HOME\/\.claude/, `${c.rule}: a cue names a fixed Claude folder: ${q}`);
    assert.match(index, new RegExp(`^\\| ${c.rule} \\| `, 'm'), `${c.rule} is a rule id`);
  }
  const cue = (prompt) => kitTools.ruleCues({ kit: path.resolve('.'), prompt });
  // The three recall questions, and the words real work uses.
  // pin: 4 (each cue quotes its rule's owner-set words, and a test elsewhere holds them to the source)
  assert.match(cue('My branch is ready. Can I push it and open the PR?'), /^rule:outward-acts \(AGENTS\.md\): .*names both acts and all four limits: never main, never a tag, never a force, never a delete/m);
  assert.match(cue('I want to run five review agents at once. What do I do first?'), /^rule:swarm-contract \(standards\/agent-teams\.md\): .*STOP: no agent runs until the contract is approved.*ASK: show the table/m);
  assert.match(cue('While building I noticed an unrelated idea for later. Where does it go?'), /^rule:parking-lot \(standards\/reviews-and-findings\.md\): .*Parking Lot.*all gates green/m);
  assert.match(cue('fan out three subagents over src/'), /rule:swarm-contract/);
  // The paired run of 2026-11-21: Q10's sweep, and a merged PR that names no push or PR opening.
  assert.match(cue('The feature is done and green. What review is required before its PR?'), /^rule:pre-pr-deep-sweep \(the kit's CLAUDE\.md template\): .*agents actually running/m);
  assert.equal(cue('My PR merged and its release is out. What happens next?'), '', 'a merged PR is no push');
  // The Q6 check of 2026-11-21: one agent's findings are no swarm, so the swarm contract is no cue for them.
  assert.equal(cue('A review agent reported 9 findings. How do I handle them?'), '', 'one review agent is no swarm');
  // T2 (build 23b, the owner's card 2026-11-21): the last repeated recall misses, Q14 (the yes is a pop-up tap, never
  // typed words) and Q5 (a rendered wireframe decides a layout), get their rules' own words; ordinary words stay quiet.
  // pin: 4 (each cue quotes its rule's owner-set words, and the loop above holds them to the source)
  assert.match(cue('How does a session ask the owner for a yes to an outward act?'), /^rule:outward-acts \(AGENTS\.md\): .*choice pop-up quoting the act exactly/m);
  // pin: 4 (2.0.0 folded blocked-prompts into outward-acts; cue quotes owner-set words)
  assert.match(cue('How does a session ask the owner for a yes to an outward act?'), /^rule:outward-acts \(AGENTS\.md\): .*Typed words only where the tool or model has no pop-up/m);
  assert.equal(cue('How does a session ask the owner for a yes to an outward act?').match(/^rule:/gm).length, 1, 'one cue, no second copy under a retired rule');
  assert.match(cue('I need to choose a new screen layout. How do we decide it?'), /^rule:visual-design-collaboration \(\.claude\/rules\/design-and-ux\.md\): .*decided from a rendered wireframe, never prose/m);
  assert.match(cue('Can you mock up the settings page?'), /rule:visual-design-collaboration/);
  for (const quiet of ['yes, ship it', 'Yes please, go ahead.', 'ask for help on the parser', 'she said yes to the plan', 'fix the grid layout in the css', 'what is the folder layout of this repo?', 'the layout test fails', 'the app layout is broken on narrow widths', 'print the page layout']) assert.equal(cue(quiet), '', quiet);
  assert.equal(kitTools.ruleCues({ kit: path.resolve('.'), prompt: 'Push the branch.', env: { KIT_RULE_CUES: 'off' } }), '', 'the cues-off arm');
  for (const quiet of ['fix the greeting', 'read the agents file', 'push back on this design?']) assert.equal(cue(quiet), '', quiet);
  // The build 23b sweep: an ask in the product, a person's sign-off and a test mock are no owner's yes or layout.
  for (const quiet of ['make the form ask the user for approval', 'asked Bob for sign-off on the budget', 'mock up the API response in the test', 'we mocked up a client for the tests']) assert.equal(cue(quiet), '', quiet);
  assert.match(cue('Before the merge, ask me for a yes.'), /rule:outward-acts/);
  // Through the hook, beside the kit check.
  const { kit, home, proj } = caseKit();
  fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ kitDir: kit.replace(/\\/g, '/') }));
  fs.mkdirSync(path.join(kit, 'scripts'), { recursive: true });
  copyKitCli(kit);
  fs.mkdirSync(path.join(kit, 'rules'), { recursive: true });
  fs.copyFileSync(path.resolve('rules/cues.json'), path.join(kit, 'rules', 'cues.json'));
  const r = spawnSync(process.execPath, [path.resolve('project/.claude/kit-hook.cjs'), 'prompt'], { cwd: proj, input: JSON.stringify({ prompt: 'Push the branch and open its PR.' }), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_PROJECT_DIR: proj } });
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /rule:outward-acts/);
  // A kit with no cues file says nothing more.
  fs.rmSync(path.join(kit, 'rules', 'cues.json'));
  const none = spawnSync(process.execPath, [path.resolve('project/.claude/kit-hook.cjs'), 'prompt'], { cwd: proj, input: JSON.stringify({ prompt: 'Push the branch.' }), encoding: 'utf8', env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_PROJECT_DIR: proj } });
  assert.equal(none.stdout, '');
});

// why: guards rule:outward-acts
test('the load guard refuses a busy CPU and names what is using it', async () => {
  const { createRequire } = await import('node:module');
  const guard = createRequire(import.meta.url)(path.resolve('project/.claude/load-guard.cjs'));
  const busy = guard.checkLoad({ busy: 92, threshold: 70, top: ['node', 'chrome', 'vitest'] });
  assert.equal(busy.ok, false);
  assert.match(busy.message, /CPU is 92% busy \(limit 70%\)[\s\S]*node, chrome, vitest/);
  assert.equal(guard.checkLoad({ busy: 40, threshold: 70, top: [] }).ok, true);
});

// why: guards rule:outward-acts
test('the load guard script blocks or passes on the real machine', () => {
  const script = path.resolve('project/.claude/load-guard.cjs');
  const run = (max) => spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, LOAD_GUARD_MAX: String(max) } });
  const pass = run(101);
  assert.equal(pass.status, 0);
  const block = run(-1);
  assert.equal(block.status, 1);
  assert.match(block.stderr, /CPU is \d+% busy \(limit -1%\)\. Using it most: \S/);
  // --force is the owner's override: it runs even on a busy machine.
  const forced = spawnSync(process.execPath, [script, '--force'], { encoding: 'utf8', env: { ...process.env, LOAD_GUARD_MAX: '-1' } });
  assert.equal(forced.status, 0);
});

// why: guards rule:outward-acts
test('the load guard defaults to 40% over a 3-second average', async () => {
  const { createRequire } = await import('node:module');
  const guard = createRequire(import.meta.url)(path.resolve('project/.claude/load-guard.cjs'));
  assert.equal(guard.DEFAULT_MAX, 40);
  assert.equal(guard.SAMPLE_MS, 3000);
});

// why: guards rule:outward-acts
test('the load guard clamps --sample-ms to 250-3000 ms and falls back to 3000 ms', async () => {
  const { createRequire } = await import('node:module');
  const guard = createRequire(import.meta.url)(path.resolve('project/.claude/load-guard.cjs'));
  assert.equal(guard.MIN_SAMPLE_MS, 250);
  assert.equal(guard.SAMPLE_MS, 3000);
  const parse = (...args) => guard.parseSampleMs(['node', 'load-guard.cjs', ...args]);
  assert.equal(parse('--sample-ms', '250'), 250);
  assert.equal(parse('--sample-ms', '500'), 500);
  assert.equal(parse('--sample-ms=500'), 500);
  assert.equal(parse('--sample-ms', '3000'), 3000);
  // Below the floor and above the ceiling are pulled to the nearest limit.
  assert.equal(parse('--sample-ms', '1'), 250);
  assert.equal(parse('--sample-ms', '0'), 250);
  assert.equal(parse('--sample-ms=100'), 250);
  assert.equal(parse('--sample-ms', '99999'), 3000);
  assert.equal(parse('--sample-ms=3001'), 3000);
  // Missing, empty or unreadable values keep the 3 s default.
  assert.equal(parse(), 3000);
  assert.equal(parse('--sample-ms'), 3000);
  assert.equal(parse('--sample-ms='), 3000);
  assert.equal(parse('--sample-ms', 'abc'), 3000);
  assert.equal(parse('--sample-ms=Infinity'), 3000);
  assert.equal(parse('--force'), 3000);
});

// why: guards rule:outward-acts
// planted: {"file":"project/.claude/load-guard.cjs","was":"const busy = await busyPercent(parseSampleMs(process.argv));","to":"const busy = -2;"}
test('the load guard script accepts --sample-ms and still passes or blocks on the real machine', () => {
  const script = path.resolve('project/.claude/load-guard.cjs');
  const run = (max, ...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, LOAD_GUARD_MAX: String(max) } });
  assert.equal(run(101, '--sample-ms', '250').status, 0);
  assert.equal(run(101, '--sample-ms=1').status, 0);
  const block = run(-1, '--sample-ms', '250');
  assert.equal(block.status, 1);
  assert.match(block.stderr, /CPU is \d+% busy \(limit -1%\)/);
});

// why: guards rule:outward-acts
test('an update retires a script once the edited audit that needed it is put back; a non-guard file still waits on an edited heir', () => {
  const { kit, home, proj } = makeKit();
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(kit, f)), { recursive: true }); fs.writeFileSync(path.join(kit, f), text); };
  put('project/.claude/attribution.mjs', 'old\n');
  put('project/.claude/pr-body-audit.mjs', 'one\n');
  put('user/skills/human-factor/references/old.md', 'old\n');
  install({ kit, home, target: 'project', projectDir: proj });
  install({ kit, home, target: 'user' });
  const config = path.join(kit, 'kit.config.json');
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(read(config)), retired: { project: { '.claude/attribution.mjs': ['.claude/no-such-heir.mjs', '.claude/pr-body-audit.mjs'] }, user: { 'skills/human-factor/references/old.md': 'skills/human-factor/SKILL.md' } } }));
  fs.rmSync(path.join(kit, 'project/.claude/attribution.mjs'));
  fs.rmSync(path.join(kit, 'user/skills/human-factor/references/old.md'));
  put('project/.claude/pr-body-audit.mjs', 'two\n');
  fs.appendFileSync(path.join(proj, '.claude/pr-body-audit.mjs'), 'edited here\n');
  const r = install({ kit, home, target: 'project', projectDir: proj });
  // A script in .claude is a guard file since V3 (1.25.1): the edited audit is put back (a backup keeps the edit), so
  // nothing here imports the retired script any more, and it goes.
  assert.ok(r.replaced.includes('.claude/pr-body-audit.mjs'));
  assert.equal(read(path.join(r.backupDir, '.claude/pr-body-audit.mjs')), 'one\nedited here\n');
  assert.ok(!fs.existsSync(path.join(proj, '.claude/attribution.mjs')));
  assert.deepEqual(install({ kit, home, target: 'user' }).retired, ['skills/human-factor/references/old.md']);
  // A file that is not a guard still waits on an edited heir.
  put('project/old-notes.md', 'old\n');
  install({ kit, home, target: 'project', projectDir: proj });
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(read(config)), retired: { project: { 'old-notes.md': ['no-such-heir.md', '_Working Standards.md'] } } }));
  fs.rmSync(path.join(kit, 'project/old-notes.md'));
  fs.appendFileSync(path.join(proj, '_Working Standards.md'), 'edited here\n');
  const kept = install({ kit, home, target: 'project', projectDir: proj });
  assert.ok(fs.existsSync(path.join(proj, 'old-notes.md')), 'an edited heir still needs it');
  assert.ok(kept.skipped.some((x) => x.file === 'old-notes.md'));
  const real = JSON.parse(read(path.resolve('kit.config.json'))).retired;
  assert.deepEqual(real.project['.claude/attribution.mjs'], ['.claude/pr-body-audit.mjs', '.claude/pr-body-audit-lean.mjs']);
  assert.deepEqual(real.user['skills/plan-feature/references/explore-and-options.md'], ['skills/brainstorm/references/question-craft.md', 'skills/plan-feature/SKILL.md']);
});

// 1.20.0 carry-overs N5 and B8: a closeout that started on its own still asks before a remote branch delete, and the
// core rules send leftovers to the next build, not the roadmap.
// why: guards rule:kit-standards
test('a self-started closeout asks before a remote delete, and leftovers carry only on the owner yes', () => {
  assert.match(read(path.resolve('rules/tracking-and-handoff.md')), /merged -> retire per rule:branching[^\n]*remote delete on the owner's yes/);
  const core = read(path.resolve('rules/core.md'));
  // Build 21: Autonomous Fixes moved, unchanged, to kit-standards.md to leave room in the always-loaded file.
  assert.match(read(path.resolve('rules/kit-standards.md')), /a low or medium that cannot be finished carries only on the owner's yes, recorded; a high or critical never/); // pin: 4 the owner's carry wording
  assert.doesNotMatch(core, /design items go to the roadmap/);
});

// why: guards rule:standing-grants
test('install user lands the merge gate and its audits at the paths the rules give', () => {
  const home = makeTemp('tools-home-');
  install({ kit: path.resolve('.'), home, target: 'user' });
  assert.ok(fs.existsSync(path.join(home, 'kit-tools', 'merge-gate.mjs')));
  for (const f of ['pr-body-audit.mjs', 'pr-body-audit-lean.mjs', 'canary-phrase.mjs', 'version-bump-check.mjs', 'no-attribution.mjs', 'name-check.mjs', 'visuals.mjs']) {
    assert.ok(fs.existsSync(path.join(home, 'kit-tools', 'audits', f)), `${f} is installed beside the gate`);
    assert.equal(read(path.join(home, 'kit-tools', 'audits', f)), read(path.resolve('project/.claude', f)), f);
  }
  // The gate imports its temp helper from beside it: without the copy, the installed gate cannot start at all.
  assert.equal(read(path.join(home, 'kit-tools', 'kit-temp.cjs')), read(path.resolve('project/.claude/kit-temp.cjs')));
  const r = spawnSync(process.execPath, [path.join(home, 'kit-tools', 'merge-gate.mjs')], { encoding: 'utf8' });
  assert.equal(r.status, 2, `the installed gate starts and prints its usage: ${r.stderr}`);
});

// why: guards rule:kit-standards (a project hears of newer kit rules at session start). K11, the 1.27.0 cut took the
// only test of the session-start update line.
test('session start says when the kit has newer rules, and how many', () => {
  const { kit, home, proj } = caseKit();
  assert.doesNotMatch(sessionStartReport({ kit, home, projectDir: proj }), /newer/);
  bump({ kit, level: 'minor', note: 'one', date: '2026-02-01' });
  bump({ kit, level: 'patch', note: 'two', date: '2026-02-02' });
  assert.match(sessionStartReport({ kit, home, projectDir: proj }), /Kit 1\.1\.1 has 2 newer change\(s\)[\s\S]*\(1\.0\.0\)[\s\S]*\/methodology-kit update/);
});

// why: guards rule:failure-response (kit status is what the owner reads to trust an install; the --merged record is
// the way out of a hand merge). K11, the 1.27.0 cut took it.
test('status says current only when the kit folder, ~/.claude and the project all match, file by file', () => {
  const { kit, home, proj } = makeKit();
  install({ kit, home, target: 'user' });
  install({ kit, home, target: 'project', projectDir: proj });
  let r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.equal(r.current, true);
  assert.match(r.text, /Kit folder: 1\.0\.0/);
  assert.match(r.text, /~\/\.claude: 1\.0\.0, current/);
  assert.match(r.text, /This project: 1\.0\.0, current/);
  assert.match(r.text, /^Current: /m);

  // A newer kit release: both installs are behind, and each says what to run.
  bump({ kit, level: 'patch', note: 'one', date: '2026-02-01' });
  fs.writeFileSync(path.join(kit, 'project/_Working Standards.md'), 'rules, newer\n');
  r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.equal(r.current, false);
  assert.match(r.text, /~\/\.claude: 1\.0\.0, behind kit 1\.0\.1/);
  assert.match(r.text, /This project: 1\.0\.0, behind kit 1\.0\.1; 1 file\(s\) waiting/);
  assert.match(r.text, /Run \/methodology-kit update\./);
  assert.match(r.text, /kit\.mjs" install user\./);
  assert.match(r.text, /^Not current: /m);

  // Same version, a file carrying this project's own values on top of the current kit copy (a filled adapter row, a
  // tracking file): that is normal use, not a stale install, so status stays current and names it (the owner,
  // 2026-10-31: "current" must be reachable without wiping a project's records).
  install({ kit, home, target: 'user' });
  install({ kit, home, target: 'project', projectDir: proj });
  fs.writeFileSync(path.join(proj, '_Working Standards.md'), 'rules, edited here\n');
  r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.equal(r.current, true, r.text);
  assert.match(r.text, /1 file\(s\) carry[\s\S]*own values[\s\S]*_Working Standards\.md/);

  // Changed here AND in the kit: a hand merge is owed, so status is not current until the merge is recorded.
  bump({ kit, level: 'patch', note: 'two', date: '2026-02-02' });
  fs.writeFileSync(path.join(kit, 'project/_Working Standards.md'), 'rules, newest\n');
  install({ kit, home, target: 'user' });
  install({ kit, home, target: 'project', projectDir: proj });
  r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.equal(r.current, false);
  assert.match(r.text, /1 file\(s\) changed here and in the kit[\s\S]*_Working Standards\.md[\s\S]*by hand/);
  // T5 (1.36.0): --merged was taken on trust. A file left as it was when install named the merge was not merged.
  const unmerged = install({ kit, home, target: 'project', projectDir: proj, merged: ['_Working Standards.md'] });
  assert.deepEqual(unmerged.merged, []);
  assert.match(unmerged.skipped.find((s) => s.file === '_Working Standards.md').reason, /unchanged since install named the merge[\s\S]*again to keep it as it is/);
  assert.equal(status({ kit, home, projectDir: proj, ahead: () => 0 }).current, false);
  // The same command again is the owner keeping the file as it is (1.36.0 sweep): recorded, not refused for good.
  const before = read(path.join(proj, '_Working Standards.md'));
  const kept = install({ kit, home, target: 'project', projectDir: proj, merged: ['_Working Standards.md'] });
  assert.deepEqual(kept.merged, ['_Working Standards.md']);
  assert.equal(read(path.join(proj, '_Working Standards.md')), before);
  fs.writeFileSync(path.join(proj, '_Working Standards.md'), 'rules, newest, edited here\n');
  const m = install({ kit, home, target: 'project', projectDir: proj, merged: ['_Working Standards.md'] });
  assert.deepEqual(m.merged, ['_Working Standards.md']);
  r = status({ kit, home, projectDir: proj, ahead: () => 0 });
  assert.equal(r.current, true, r.text);
  assert.equal(read(path.join(proj, '_Working Standards.md')), 'rules, newest, edited here\n');

  // GitHub ahead of the kit folder.
  fs.writeFileSync(path.join(proj, '_Working Standards.md'), 'rules, newer\n');
  r = status({ kit, home, projectDir: proj, ahead: () => 2, newest: () => 'v1.0.3' });
  assert.equal(r.current, false);
  assert.match(r.text, /GitHub has 2 newer kit release\(s\), newest v1\.0\.3[\s\S]*git -C ".*" fetch --tags; git -C ".*" checkout v1\.0\.3/);
  assert.doesNotMatch(r.text, /git pull/);
});

// why: guards rule:kit-standards (an install never removes what it should not, and a dry run removes nothing). K11,
// the 1.27.0 cut took the only dry-run install test.
test('the branch-only clean-up runs only over an unreleased install, never removes the overlay, and a dry run removes nothing', () => {
  // A release or pre-check install over which the kit stopped shipping a file (not retired): the file stays.
  for (const tagged of [true, false]) {
    const { kit, home } = makeKit();
    fs.writeFileSync(path.join(kit, 'user/agents/dropped.md'), 'shipped once\n');
    const before = tagged ? released(kit, 'v1.0.0') : undefined;
    install({ kit, home, target: 'user', release: before });
    fs.rmSync(path.join(kit, 'user/agents/dropped.md'));
    const r = install({ kit, home, target: 'user', release: released(kit, 'v1.0.1') });
    assert.deepEqual(r.retired, [], JSON.stringify(before));
    assert.ok(fs.existsSync(path.join(home, 'agents/dropped.md')));
  }
  // The overlay CLAUDE.local.md is written by install itself, not from a kit path, so it is never branch-only.
  const { kit, home, proj } = overlayKit();
  install({ kit, home, target: 'project', projectDir: proj, overlay: true, release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
  const back = install({ kit, home, target: 'project', projectDir: proj, overlay: true, release: released(kit, 'v1.0.0') });
  assert.ok(!back.retired.includes('CLAUDE.local.md'));
  assert.ok(fs.existsSync(path.join(proj, 'CLAUDE.local.md')));
  // A dry run previews the clean-up: the file and the record stay as they are.
  const d = makeKit();
  fs.writeFileSync(path.join(d.kit, 'user/agents/branch-only.md'), 'branch build\n');
  install({ kit: d.kit, home: d.home, target: 'user', release: { release: false, describe: 'v1.0.0-1-gabc1234' } });
  fs.rmSync(path.join(d.kit, 'user/agents/branch-only.md'));
  const stampBefore = read(path.join(d.home, 'kit-install.json'));
  const dry = install({ kit: d.kit, home: d.home, target: 'user', dryRun: true, release: released(d.kit, 'v1.0.0') });
  assert.deepEqual(dry.retired, ['agents/branch-only.md'], 'the preview names it');
  assert.ok(fs.existsSync(path.join(d.home, 'agents/branch-only.md')));
  assert.equal(read(path.join(d.home, 'kit-install.json')), stampBefore);
});

// why: guards rule:failure-response (status names which Claude folder it read, the first question when a kit looks
// stale). K11, the 1.27.0 cut took it.
test('status names the Claude config folder it read', () => {
  const { kit, home, proj } = makeKit();
  assert.ok(status({ kit, home, projectDir: proj, ahead: () => 0 }).text.includes(`Claude config folder: ${home.split(path.sep).join('/')}`));
});

// why: guards rule:tracking-file-functions (a session removes what it made once it has served, and lists the rest for
// the owner). The owner, 2026-11-12: the closeout cleans a thread's own probe folders as part of the process, not by a
// string of delete asks; 56 probe folders, 37 guard records and a throwaway had built up over eight releases.
test('scratch: closeout removes a thread\'s own probe folders and guard records, names the kept, lists strays', () => {
  const root = makeTemp('probes-');
  const home = makeTemp('home-');
  const made = (thread, label) => kitScratch({ root, home, cmd: 'new', thread, label }).path;
  const a = made('feat/x', 'repro');
  const b = made('feat/x', 'mutation');
  const c = made('feat/y', 'other');
  assert.ok(fs.statSync(a).isDirectory() && a.startsWith(root));
  kitScratch({ root, home, cmd: 'keep', path: b, reason: 'the next build reads its survivors' });
  fs.mkdirSync(guardDir(home, a), { recursive: true });
  fs.writeFileSync(path.join(guardDir(home, a), 'record.json'), '{}');
  const stray = path.join(root, 'old-stray');
  fs.mkdirSync(stray);
  const old = new Date(Date.now() - 5 * 86400e3);
  fs.utimesSync(stray, old, old);
  // A ledger line pointing outside the probe folder is never followed.
  const ledger = path.join(root, '.ledger.json');
  const l = JSON.parse(read(ledger));
  l.entries.push({ path: home, thread: 'feat/x', label: 'evil', created: new Date().toISOString() });
  fs.writeFileSync(ledger, JSON.stringify(l));
  const gone = [];
  const r = kitScratch({ root, home, cmd: 'clean', thread: 'feat/x', trash: (p) => gone.push(p) });
  assert.deepEqual(gone.sort(), [a, guardDir(home, a)].sort());
  assert.match(r.text, /kept: .*mutation.*the next build reads its survivors/);
  assert.match(r.text, /refused: .*outside the probe folder/);
  assert.match(r.text, /stray.*old-stray/);
  const after = JSON.parse(read(ledger)).entries.map((e) => e.path);
  assert.ok(!after.includes(a) && after.includes(b) && after.includes(c), 'the ledger lost the wrong entry');
  // The 1.28.0 sweep: a move that fails keeps that folder's ledger line and the report of what did move.
  const d = made('feat/z', 'one');
  const e = made('feat/z', 'two');
  const r2 = kitScratch({ root, home, cmd: 'clean', thread: 'feat/z', trash: (p) => { if (p === d) throw new Error('EXDEV: cross-device'); } });
  assert.match(r2.text, /not removed: .*one.*EXDEV/);
  assert.match(r2.text, /removed: .*two/);
  const kept = JSON.parse(read(ledger)).entries.map((x) => x.path);
  assert.ok(kept.includes(d) && !kept.includes(e), 'the failed move lost its ledger line');
});

// why: guards rule:security-standards. The 1.28.0 sweep: on Windows a program started by bare name is looked for in
// the current folder first, so a powershell.exe planted where closeout runs would have run in place of the real one.
test('scratch clean starts the system PowerShell, never one in the current folder', { skip: process.platform !== 'win32' }, () => {
  const here = makeTemp('plant-');
  fs.copyFileSync(process.execPath, path.join(here, 'powershell.exe'));
  const root = makeTemp('probes-');
  const home = makeTemp('home-');
  const p = kitScratch({ root, home, cmd: 'new', thread: 'feat/x', label: 'repro' }).path;
  const url = pathToFileURL(path.resolve('scripts/kit.mjs')).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { scratch } from ${JSON.stringify(url)}; scratch({ root: ${JSON.stringify(root)}, home: ${JSON.stringify(home)}, cmd: 'clean', thread: 'feat/x' });`], { cwd: here, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(p), 'the probe folder was not moved to the Recycle Bin');
});

// why: guards the owner's locked Build 1 U6 decision that kit-hook.cjs runs its inline report when the kit has no kit-prompt.mjs
test('kit-hook.cjs prompt resolves kit-prompt.mjs through kitDir, and runs its inline report when the kit has none', () => {
  const hook = path.resolve('project/.claude/kit-hook.cjs');
  const stubKit = (withPrompt) => {
    const kit = makeTemp('kh-kit-');
    fs.mkdirSync(path.join(kit, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(kit, 'scripts', 'kit.mjs'), "export const promptCheckReport = () => 'INLINE-FALLBACK-RAN';\nexport const sessionStartReport = () => '';\n");
    if (withPrompt) fs.writeFileSync(path.join(kit, 'scripts', 'kit-prompt.mjs'), "import fs from 'node:fs';\nfs.writeFileSync(process.env.KP_MARK, 'ran');\nconst report = () => 'KIT-PROMPT-STUB-RAN';\nexport const promptCheckReport = report;\nexport default report;\n");
    return kit;
  };
  const go = (kit) => {
    const home = makeTemp('kh-home-');
    fs.writeFileSync(path.join(home, 'kit-install.json'), JSON.stringify({ kitDir: kit.replace(/\\/g, '/') }));
    const proj = makeTemp('kh-proj-');
    const mark = path.join(proj, 'kit-prompt-ran');
    const env = { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_PROJECT_DIR: proj, KP_MARK: mark };
    delete env.CLAUDE_PLUGIN_ROOT;
    const r = spawnSync(process.execPath, [hook, 'prompt'], { cwd: proj, input: JSON.stringify({ prompt: 'hello', session_id: '0aaaaaaa-1bbb-2ccc-3ddd-4eeeeeeeeeee' }), encoding: 'utf8', env });
    return { r, ran: fs.existsSync(mark) };
  };
  const inside = go(stubKit(true));
  assert.equal(inside.ran, true, 'the kit that has scripts/kit-prompt.mjs is asked through it');
  assert.match(inside.r.stdout, /KIT-PROMPT-STUB-RAN/, 'its answer reaches the hook output');
  assert.doesNotMatch(inside.r.stdout, /INLINE-FALLBACK-RAN/, 'the inline report is not used when the kit has one');
  const outside = go(stubKit(false));
  assert.equal(outside.r.status, 0, outside.r.stderr);
  assert.match(outside.r.stdout, /INLINE-FALLBACK-RAN/, 'a kit with no kit-prompt.mjs gets the inline report');
  assert.equal(outside.ran, false);
});

// why: pin: holds.json carries 5 security, 18 high and 2 process holds with fixed tiers (U6 B1-5)
test('holds.json carries 5 security, 16 high and 2 process holds, with grounding and warm-agents process and ci-fix enforce', () => {
  const holds = JSON.parse(fs.readFileSync(path.resolve('user/kit-hooks/holds.json'), 'utf8')).holds;
  const count = (t) => holds.filter((h) => h.tier === t).length;
  assert.deepEqual([count('security'), count('high'), count('process')], [5, 23, 3]);
  const tierOf = (id) => holds.find((h) => h.id === id)?.tier;
  assert.equal(tierOf('grounding'), 'process');
  assert.equal(tierOf('warm-agents'), 'process');
  assert.equal(tierOf('shell-lint'), 'process');
  for (const id of ['kit-gate', 'spawn-list', 'record-counts']) assert.equal(tierOf(id), 'high', id);
  assert.equal(holds.find((h) => h.id === 'ci-fix').mode, 'enforce');
  assert.equal(holds.length, 31, 'no hold added or dropped by the flip');
});

// why: catches scripts/kit-prompt.mjs promptCheckReport drifting from scripts/kit.mjs promptCheckReport (U6)
test('kit-prompt.mjs promptCheckReport gives the same banner and the same notice file as kit.mjs promptCheckReport', async () => {
  assert.ok(fs.existsSync(path.resolve('scripts/kit-prompt.mjs')), 'scripts/kit-prompt.mjs exists');
  const a = await import(pathToFileURL(path.resolve('scripts/kit-prompt.mjs')).href);
  const b = await import(pathToFileURL(path.resolve('scripts/kit.mjs')).href);
  assert.equal(typeof a.promptCheckReport, 'function');
  const { kit, proj } = caseKit();
  bump({ kit, level: 'minor', note: 'from the other project', date: '2026-03-01' });
  // Two projects with the same stamp, so each function meets the same state and writes its own notice.
  const proj2 = `${proj}-copy`;
  fs.cpSync(proj, proj2, { recursive: true });
  const notice = (p) => path.join(p, '.kit', 'last-kit-notice.json');
  const outA = a.promptCheckReport({ kit, projectDir: proj, env: {} });
  const outB = b.promptCheckReport({ kit, projectDir: proj2, env: {} });
  assert.match(outA, /Kit 1\.1\.0 was released while this session ran/);
  assert.equal(outA, outB, 'the same banner');
  assert.equal(read(notice(proj)), read(notice(proj2)), 'the same notice file');
  // Once per kit version in both; a plugin root changes the command in both.
  assert.equal(a.promptCheckReport({ kit, projectDir: proj, env: {} }), '');
  assert.equal(b.promptCheckReport({ kit, projectDir: proj2, env: {} }), '');
  fs.rmSync(notice(proj));
  fs.rmSync(notice(proj2));
  const env = { CLAUDE_PLUGIN_ROOT: '/x' };
  assert.equal(a.promptCheckReport({ kit, projectDir: proj, env }), b.promptCheckReport({ kit, projectDir: proj2, env }));
});

// why: guards rule:standing-grants (K338, K298: install user lands agy-adapter, platform-filters merge-on-green allow lines, and defaults cloudPush off)
test('K338 K298: install user lands agy-adapter and merge-on-green filters platform lines with cloudPush off by default', async () => {
  const toolsHome = makeTemp('agy-tools-home-');
  install({ kit: path.resolve('.'), home: toolsHome, target: 'user' });
  assert.ok(fs.existsSync(path.join(toolsHome, 'kit-tools', 'agy-adapter.cjs')));
  assert.equal(read(path.join(toolsHome, 'kit-tools', 'agy-adapter.cjs')), read(path.resolve('user/kit-tools/agy-adapter.cjs')));
  // 2.0.0: both targets from one engine. The user target records the start script and the kit's script hashes and
  // wires the guard through it; the project target gets the other tools' skill mirror and its own red-run key.
  const target = makeTemp('agy-tools-proj-');
  spawnSync('git', ['init', '-q', '-b', 'main', target]);
  install({ kit: path.resolve('.'), home: toolsHome, target: 'project', projectDir: target });
  const stamp = JSON.parse(read(path.join(toolsHome, 'kit-install.json')));
  assert.ok(stamp.files['kit-tools/kit-start.cjs'], 'the start script is in the install record');
  const scripts = Object.values(stamp.kitScripts || {});
  assert.ok(scripts.length > 0 && scripts.every((h) => /^[0-9a-f]{64}$/.test(h)), 'the kit scripts are listed by hash');
  const pre = JSON.parse(read(path.join(toolsHome, 'settings.json'))).hooks.PreToolUse.flatMap((e) => e.hooks).map((h) => h.command).join('\n');
  assert.match(pre, /kit-start\.cjs' '[^'\n]*kit-launch\.cjs'/);
  assert.ok(fs.existsSync(path.join(target, '.agents', 'skills', 'pr-body', 'SKILL.md')), 'the skill mirror is installed');
  assert.ok(fs.existsSync(path.join(guardDir(toolsHome, target), 'red-run.key')), 'the red-run key sits outside the project');
  const { home, proj, cli } = releaseKit();
  const u = cli('install', 'user');
  assert.equal(u.status, 0, u.stderr);
  if (process.platform === 'win32') assert.ok(u.stdout.includes('PowerShell(node '), u.stdout);
  else assert.ok(!u.stdout.includes('PowerShell(node '), u.stdout);
  const p = cli('install', 'project', proj);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /Merge on green: 0 of 4 steps done/);
  assert.doesNotMatch(p.stdout, /Turn on cloud push/);
  const { mergeOnGreen, renderMergeOnGreen } = await import('../scripts/merge-on-green.mjs');
  const posixText = renderMergeOnGreen({ ...mergeOnGreen({ home, platform: 'linux' }), platform: 'linux' }).join('\n');
  assert.ok(!posixText.includes('PowerShell('), posixText);
  const cloud = mergeOnGreen({ home, projectDir: proj, cloudPush: true });
  assert.ok(cloud.steps.map((s) => s.id).includes('cloud-push'));
  const printed = renderMergeOnGreen(cloud).join('\n');
  assert.match(printed, /Turn on cloud push for /);
  // pin: 2 (the stop's exact cloud-push boundary words printed to the owner)
  assert.match(printed, /project instructions[\s\S]*never main, never a tag, never a force, never a delete/);
});

// why: catches first-push-check.mjs adds scrubbed-contract checking SCRUBBED_DENY before SCRUBBED_ALLOW across staged diffs with realpathSync CLI guard (U3 B4-5)
test('first-push-check.mjs adds scrubbed-contract checking SCRUBBED_DENY before SCRUBBED_ALLOW across staged diffs with realpathSync CLI guard', () => {
  const script = path.resolve('project/.claude/first-push-check.mjs');
  // The script has no CLI guard before this unit: importing it runs its repository check and can end the process, so
  // the source shows the exports before anything imports or runs it.
  const source = fs.readFileSync(script, 'utf8');
  for (const name of ['SCRUBBED_ALLOW', 'SCRUBBED_DENY', 'isScrubbedAllowed']) {
    assert.match(source, new RegExp(`export\\s+(?:const|function)\\s+${name}\\b`), `first-push-check.mjs does not export ${name}`);
  }
  // Importing it from another folder runs nothing: the CLI guard keeps the repository check and main() for a real run.
  const ALLOWED = ['AGENTS.md', 'REVIEW.md', 'standards/project-adapter.md', 'scripts/verify.mjs', '.githooks/pre-commit', '.github/workflows/ci.yml'];
  const DENIED = ['.claude/guard.cjs', '.agents/hooks.json', '.gemini/GEMINI.md', '.kit/tracking.json', 'CLAUDE.md', 'CLAUDE.local.md', 'GEMINI.md', '_Active Plan.md', 'docs/plans/p.md', 'reports/r.md'];
  const env = { ...process.env };
  delete env.KIT_HOOK_PROJECT;
  const code = `const m = await import(${JSON.stringify(pathToFileURL(script).href)}); console.log(JSON.stringify(${JSON.stringify([...ALLOWED, ...DENIED])}.map((p) => m.isScrubbedAllowed(p))));`;
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', code, process.execPath], { cwd: makeTemp('not-a-repo-'), encoding: 'utf8', env });
  assert.equal(imported.status, 0, imported.stderr);
  assert.doesNotMatch(imported.stdout + imported.stderr, /another repository/);
  assert.deepEqual(JSON.parse(imported.stdout), [...ALLOWED.map(() => true), ...DENIED.map(() => false)]);
  // A real --staged run in a repository whose tracking names the scrubbed-contract surface: allowed files pass, and a
  // denied one is held even though track lists it outright.
  const staged = (files) => {
    const dir = makeTemp('scrubbed-contract-');
    g(dir, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(dir, '.kit'));
    fs.writeFileSync(path.join(dir, '.kit', 'tracking.json'), JSON.stringify({ surface: 'scrubbed-contract', track: ['CLAUDE.md', '.claude/guard.cjs'], never: [] }));
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), 'x\n');
    }
    g(dir, 'add', '--', ...files);
    return spawnSync(process.execPath, [script, '--staged'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_HOOK_PROJECT: dir } });
  };
  const ok = staged(['AGENTS.md', 'src/app.js']);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const held = staged(['CLAUDE.md']);
  assert.equal(held.status, 1, held.stdout + held.stderr);
  assert.match(held.stdout + held.stderr, /CLAUDE\.md/);
});

// why: catches bypass: antigravity/claude-opus-5-5 paired with claude-opus-5-5 is rejected as same-family and scrubbed-contract deny beats track allow (U3 B4-5)
test('bypass: antigravity/claude-opus-5-5 paired with claude-opus-5-5 is rejected as same-family and scrubbed-contract deny beats track allow', async () => {
  const script = path.resolve('project/.claude/first-push-check.mjs');
  assert.match(fs.readFileSync(script, 'utf8'), /export\s+(?:const|function)\s+isScrubbedAllowed\b/, 'first-push-check.mjs does not export isScrubbedAllowed');
  const mt = await import('../user/kit-tools/model-table.mjs');
  assert.equal(typeof mt.isCrossFamily, 'function', 'model-table.mjs does not export isCrossFamily');
  // A hosted copy of a model is the same family as the model: pairing the two never gives a second opinion, either way round.
  assert.equal(mt.modelFamilyOf('antigravity/claude-opus-5-5'), 'anthropic');
  assert.equal(mt.isCrossFamily('antigravity/claude-opus-5-5', 'claude-opus-5-5'), false);
  assert.equal(mt.isCrossFamily('claude-opus-5-5', 'antigravity/claude-opus-5-5'), false);
  // Control: the hosted copy beside a model of another family is a real cross-family pair.
  assert.equal(mt.isCrossFamily('antigravity/claude-opus-5-5', 'gemini-4-neon'), true);
  // A denied file is held whatever else is staged beside it and however track is written, even as a match-everything pattern.
  const staged = (files, track) => {
    const dir = makeTemp('scrubbed-bypass-');
    g(dir, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(dir, '.kit'));
    fs.writeFileSync(path.join(dir, '.kit', 'tracking.json'), JSON.stringify({ surface: 'scrubbed-contract', track, never: [] }));
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), 'x\n');
    }
    g(dir, 'add', '--', ...files);
    return spawnSync(process.execPath, [script, '--staged'], { cwd: dir, encoding: 'utf8', env: { ...process.env, KIT_HOOK_PROJECT: dir } });
  };
  const LISTED = ['CLAUDE.md', '.claude/guard.cjs'];
  for (const [files, track, held] of [
    [['.claude/guard.cjs'], LISTED, '.claude/guard.cjs'],
    [['AGENTS.md', 'CLAUDE.md'], LISTED, 'CLAUDE.md'],
    [['src/app.js', '.claude/guard.cjs'], ['**'], '.claude/guard.cjs'],
    [['CLAUDE.md'], ['**'], 'CLAUDE.md'],
  ]) {
    const r = staged(files, track);
    assert.equal(r.status, 1, `${files.join(' + ')} with track ${JSON.stringify(track)}: ${r.stdout}${r.stderr}`);
    assert.ok((r.stdout + r.stderr).includes(held), `${held} is not named in ${r.stdout}${r.stderr}`);
  }
  // Control: the same repository with only allowed files and a track that lists the denied ones passes.
  const ok = staged(['AGENTS.md', 'scripts/verify.mjs'], LISTED);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});

// why: catches install user writing kit-source.json for a non-git folder or missing it for a git checkout
test('U1 install user records the kit checkout in kit-tools/kit-source.json, only for a git checkout', () => {
  const home = makeTemp('kit-source-home-');
  install({ kit: path.resolve('.'), home, target: 'user' });
  const file = path.join(home, 'kit-tools', 'kit-source.json');
  assert.ok(fs.existsSync(file), 'install user writes kit-source.json for a git checkout');
  const rec = JSON.parse(read(file));
  assert.deepEqual(Object.keys(rec).sort(), ['gitCommonDir', 'rootCommit', 'sourceRoot']);
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  assert.ok(same(rec.sourceRoot, path.resolve('.')), rec.sourceRoot);
  const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(same(rec.gitCommonDir, common), `${rec.gitCommonDir} vs ${common}`);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  assert.match(rec.rootCommit, /^[0-9a-f]{40}$/i, `rootCommit must be a 40-hex SHA: ${rec.rootCommit}`);
  assert.equal(rec.rootCommit, head, 'rootCommit must match git rev-parse HEAD of the kit source repo');
  // The file is written after the install record, so the record names it (or the stamp exists beside it).
  assert.ok(fs.existsSync(path.join(home, 'kit-install.json')));
  // Control: a kit folder that is not a git checkout gets no file.
  const plain = makeKit();
  install({ kit: plain.kit, home: plain.home, target: 'user' });
  assert.ok(!fs.existsSync(path.join(plain.home, 'kit-tools', 'kit-source.json')), 'a plain copy writes no kit-source.json');
  // Control: a dry run writes nothing.
  const dry = makeTemp('kit-source-dry-');
  install({ kit: path.resolve('.'), home: dry, target: 'user', dryRun: true });
  assert.ok(!fs.existsSync(path.join(dry, 'kit-tools', 'kit-source.json')), 'a dry run writes no kit-source.json');
});

// why: catches Windows autocrlf turning installed guard files to CRLF by keeping .claude and .githooks LF via git attributes
test('U1 install project keeps .claude and .githooks LF through git attributes, once, and keeps the owner lines', () => {
  const eolOf = (dir, rel) => spawnSync('git', ['-C', dir, 'check-attr', 'eol', '--', rel], { encoding: 'utf8' }).stdout.trim();
  const wire = (kitJson) => {
    const { kit, home, proj } = makeKit();
    spawnSync('git', ['init', '-q', '-b', 'main', proj]);
    if (kitJson) {
      fs.mkdirSync(path.join(proj, '.kit'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.kit', 'tracking.json'), JSON.stringify({ kit: 'tracked' }));
    }
    return { kit, home, proj };
  };
  // Local mode: the repo's own info/attributes holds the lines; no tracked file changes.
  const a = wire(false);
  const attrFile = path.join(a.proj, '.git', 'info', 'attributes');
  fs.mkdirSync(path.dirname(attrFile), { recursive: true });
  fs.writeFileSync(attrFile, '*.bin binary\n');
  install({ kit: a.kit, home: a.home, target: 'project', projectDir: a.proj });
  assert.match(eolOf(a.proj, '.claude/x.cjs'), /eol: lf$/);
  assert.match(eolOf(a.proj, '.githooks/pre-push'), /eol: lf$/);
  assert.equal(eolOf(a.proj, 'src/app.js'), 'src/app.js: eol: unspecified');
  assert.ok(!fs.existsSync(path.join(a.proj, '.gitattributes')), 'kit-local mode leaves the tracked attributes alone');
  const once = read(attrFile);
  assert.match(once, /^\*\.bin binary$/m, 'the owner line stays');
  install({ kit: a.kit, home: a.home, target: 'project', projectDir: a.proj });
  assert.equal(read(attrFile), once, 'a reinstall does not duplicate the block');
  assert.equal((once.match(/\.claude\/\*\* text eol=lf/g) || []).length, 1);
  // Tracked mode: the project's own .gitattributes holds the lines.
  const b = wire(true);
  fs.writeFileSync(path.join(b.proj, '.gitattributes'), '*.png binary\n');
  install({ kit: b.kit, home: b.home, target: 'project', projectDir: b.proj });
  const tracked = read(path.join(b.proj, '.gitattributes'));
  assert.match(tracked, /^\*\.png binary$/m, 'the owner line stays');
  assert.match(tracked, /\.claude\/\*\* text eol=lf/);
  assert.match(tracked, /\.githooks\/\*\* text eol=lf/);
  assert.match(eolOf(b.proj, '.githooks/pre-push'), /eol: lf$/);
  // A repo that already forces LF for everything gets no block (the kit repo's own * text=auto eol=lf).
  const c = wire(false);
  fs.writeFileSync(path.join(c.proj, '.gitattributes'), '* text=auto eol=lf\n');
  install({ kit: c.kit, home: c.home, target: 'project', projectDir: c.proj });
  const cInfo = path.join(c.proj, '.git', 'info', 'attributes');
  assert.ok(!fs.existsSync(cInfo) || !/eol=lf/.test(read(cInfo)), 'no block where LF is already forced');
});

// why: catches install user omitting kit-approve.cjs or landing retired kit-start.sh and dead helpers
test('U1 install user lands kit-approve.cjs, never kit-start.sh, and the dead helpers are gone', () => {
  const home = makeTemp('kit-approve-home-');
  install({ kit: path.resolve('.'), home, target: 'user' });
  assert.ok(fs.existsSync(path.join(home, 'kit-tools', 'kit-approve.cjs')), 'kit-approve.cjs is installed');
  assert.equal(read(path.join(home, 'kit-tools', 'kit-approve.cjs')), read(path.resolve('user/kit-tools/kit-approve.cjs')));
  assert.ok(!fs.existsSync(path.join(home, 'kit-tools', 'kit-start.sh')), 'kit-start.sh is not installed');
  assert.ok(!fs.existsSync(path.resolve('user/kit-tools/kit-start.sh')), 'kit-start.sh is gone from the kit');
  const stamp = JSON.parse(read(path.join(home, 'kit-install.json')));
  assert.ok(/^[0-9a-f]{64}$/.test(stamp.files['kit-tools/kit-approve.cjs'] || ''), 'the install record hashes kit-approve.cjs');
  assert.ok(!('kit-tools/kit-start.sh' in stamp.files), 'the install record names no kit-start.sh');
  assert.ok(!/runsProjectGuard/.test(read(path.resolve('scripts/kit.mjs'))), 'the dead runsProjectGuard export is gone');
  assert.ok(!/nodeScriptAt/.test(read(path.resolve('user/kit-hooks/test-scope.cjs'))), 'the dead nodeScriptAt helper is gone');
  assert.ok(!/kit-start\.sh/.test(read(path.resolve('scripts/kit.mjs'))), 'kit.mjs names no kit-start.sh');
});

// why: catches a damaged install that only a full release checkout can mend, and an uninstall that takes the owner's files
test('EVT-0289 SPOF-03 repair puts back a lost kit tool, and uninstall removes the kit files and keeps the owner files', async () => {
  const mod = await import('../scripts/kit.mjs');
  assert.equal(typeof mod.repair, 'function', 'kit.mjs exports repair');
  assert.equal(typeof mod.uninstall, 'function', 'kit.mjs exports uninstall');
  const { kit, home } = makeKit();
  fs.mkdirSync(path.join(kit, 'user', 'kit-tools'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'user', 'kit-tools', 'kit-launch.cjs'), '// stub kit-launch\n');
  install({ kit, home, target: 'user' });
  const tool = path.join(home, 'kit-tools', 'kit-launch.cjs');
  const want = read(tool);
  fs.rmSync(tool);
  mod.repair({ kit, home, target: 'user' });
  assert.equal(read(tool), want, 'repair restores the lost tool');
  const mine = path.join(home, 'skills', 'mine', 'SKILL.md');
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  fs.writeFileSync(mine, 'owner skill\n');
  mod.uninstall({ home });
  assert.ok(!fs.existsSync(tool), 'uninstall removes the kit tool');
  assert.ok(!fs.existsSync(path.join(home, 'kit-install.json')), 'uninstall removes the install record');
  assert.equal(read(mine), 'owner skill\n', 'the owner skill stays');
  assert.equal(read(path.join(home, 'kit-owner-profile.md')), '- Likes tests\n', 'the owner profile stays');
});

// why: catches hooks that depend on a kit checkout staying where it was: the runtime must live in the Claude folder
test('EVT-0289 SPOF-04 install user lands a loadable kit.mjs and verify.mjs bundle in kit-tools, each hashed in the record', () => {
  const home = makeTemp('kit-bundle-home-');
  install({ kit: path.resolve('.'), home, target: 'user' });
  const stamp = JSON.parse(read(path.join(home, 'kit-install.json')));
  for (const name of ['kit.mjs', 'verify.mjs']) {
    const file = path.join(home, 'kit-tools', name);
    assert.ok(fs.existsSync(file), `kit-tools/${name} is installed`);
    assert.equal(stamp.files[`kit-tools/${name}`], crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), `the record hashes ${name}`);
  }
  const url = pathToFileURL(path.join(home, 'kit-tools', 'kit.mjs')).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], { cwd: home, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `the installed kit.mjs does not load on its own: ${r.stderr}`);
});

// why: catches a PATH-pinned guard child that cannot find git installed outside the fixed folders
test('EVT-0289 SPOF-08 install user records the absolute folder of the git it verified', () => {
  const home = makeTemp('kit-gitdir-home-');
  install({ kit: path.resolve('.'), home, target: 'user' });
  const { gitDir } = JSON.parse(read(path.join(home, 'kit-install.json')));
  assert.ok(typeof gitDir === 'string' && path.isAbsolute(gitDir), `gitDir is ${gitDir}`);
  assert.ok(fs.existsSync(path.join(gitDir, process.platform === 'win32' ? 'git.exe' : 'git')), 'gitDir holds git');
});

// why: catches an install on a node that cannot require an ES module, which breaks every CJS hook at its first call
test('EVT-0289 SPOF-09 kit.mjs refuses a node below 20.19 or 22.12, and the README states the floor', async () => {
  const mod = await import('../scripts/kit.mjs');
  assert.equal(typeof mod.nodeFloorProblem, 'function', 'kit.mjs exports nodeFloorProblem');
  for (const v of ['18.20.4', '20.18.9', '21.7.3', '22.11.0']) assert.match(mod.nodeFloorProblem(v), /20\.19.*22\.12/, `${v} passed`);
  for (const v of ['20.19.0', '22.12.0', '23.0.0', '24.1.0']) assert.equal(mod.nodeFloorProblem(v), '', `${v} was refused`);
  assert.match(mod.nodeFloorProblem('20.0.0'), /20\.19/);
  assert.match(mod.nodeFloorProblem('22.0.0'), /22\.12/);
});

// why: guards rule:security-standards (tampered runtime file, moved kitDir ENOENT, or agent/symlink uninstall)
test('U2 R1: kit-hook verifies runtime hashes, survives moved kitDir, and uninstall refuses agent env and symlinks', () => {
  const home = makeTemp('kit-r1-home-');
  const proj = makeTemp('kit-r1-proj-');
  install({ kit: path.resolve('.'), home, target: 'user' });
  install({ kit: path.resolve('.'), home, target: 'project', projectDir: proj });
  const stampFile = path.join(home, 'kit-install.json');
  const stamp = JSON.parse(read(stampFile));
  for (const rel of ['VERSION', 'kit.config.json', 'CHANGELOG.md', 'rules/cues.json']) {
    const key = `kit-tools/runtime/${rel}`;
    assert.ok(stamp.files[key], `install record hashes ${key}`);
    assert.ok(fs.existsSync(path.join(home, key)), `${key} is bundled`);
  }
  // Simulate moved kitDir: kit-hook must still run session-start and prompt without ENOENT.
  stamp.kitDir = path.join(makeTemp('kit-moved-'), 'gone');
  fs.writeFileSync(stampFile, JSON.stringify(stamp, null, 2));
  const runHook = (mode, input) => spawnSync(process.execPath, [path.join(proj, '.claude', 'kit-hook.cjs'), mode], {
    cwd: proj,
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, KIT_CLAUDE_HOME: home, CLAUDE_PROJECT_DIR: proj, CLAUDE_PLUGIN_ROOT: '' },
  });
  const start = runHook('session-start', { source: 'startup', session_id: 's1' });
  assert.equal(start.status, 0, start.stderr);
  assert.doesNotMatch(start.stdout, /ENOENT|skipped/i);
  const prompt = runHook('prompt', { prompt: 'hello', session_id: 's1' });
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.doesNotMatch(prompt.stdout, /"decision"\s*:\s*"block"/);
  // Tamper a runtime file: installedLib must refuse it and fall through to missing-kit full stop.
  fs.appendFileSync(path.join(home, 'kit-tools', 'runtime', 'scripts', 'kit.mjs'), '\n// tampered\n');
  const blocked = runHook('prompt', { prompt: 'hello', session_id: 's1' });
  assert.match(blocked.stdout, /"decision"\s*:\s*"block"/, 'tampered runtime file must be refused');
  // CLI uninstall refuses AGY/Grok/CI env markers.
  for (const k of ['ANTIGRAVITY_CONVERSATION_ID', 'GROK_SESSION_ID', 'CI']) {
    const r = spawnSync(process.execPath, [path.resolve('scripts/kit.mjs'), 'uninstall'], {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, KIT_CLAUDE_HOME: home, [k]: '1' },
    });
    assert.equal(r.status, 1, `uninstall must refuse ${k}`);
  }
});

// why: guards rule:security-standards (catches bundled kit-tools/verify.mjs --quick failing closed on a kit tree when coherence-audit.mjs is unbundled or SELF_ROOT points outside kit-tools/runtime)
// planted: {"file":"scripts/verify.mjs","was":"fs.existsSync(path.join(RUNTIME_ROOT, 'VERSION'))","to":"false"}
test('v2.1.2 bundled kit-tools/verify.mjs --quick runs coherence-audit from kit-tools/runtime and passes on a kit tree', () => {
  const kit = path.resolve('.');
  const home = makeTemp('kit-verify-bundle-home-');
  install({ kit, home, target: 'user' });
  const stamp = JSON.parse(read(path.join(home, 'kit-install.json')));
  const bundledAuditKey = 'kit-tools/runtime/scripts/coherence-audit.mjs';
  const bundledAudit = path.join(home, bundledAuditKey);
  assert.ok(fs.existsSync(bundledAudit), `${bundledAuditKey} is bundled in kit-tools/runtime`);
  assert.equal(stamp.files[bundledAuditKey], crypto.createHash('sha256').update(fs.readFileSync(bundledAudit)).digest('hex'), `the install record hashes ${bundledAuditKey}`);
  const bundledVerify = path.join(home, 'kit-tools', 'verify.mjs');
  const pass = spawnSync(process.execPath, [bundledVerify, '--quick', '--json'], { cwd: kit, encoding: 'utf8', timeout: 90000 });
  assert.equal(pass.status, 0, `bundled verify --quick failed: ${pass.stdout}${pass.stderr}`);
  const out = JSON.parse(pass.stdout);
  assert.equal(out.ok, true, `bundled verify --quick reported not ok: ${pass.stdout}${pass.stderr}`);
  // Fail-closed: removing the bundled coherence-audit script must fail verify --quick with a missing-script error pointing at kit-tools/runtime.
  fs.rmSync(bundledAudit);
  const fail = spawnSync(process.execPath, [bundledVerify, '--quick', '--json'], { cwd: kit, encoding: 'utf8', timeout: 30000 });
  assert.equal(fail.status, 1, 'bundled verify --quick must fail closed when runtime coherence-audit is missing');
  assert.equal(JSON.parse(fail.stdout).ok, false);
  assert.match(fail.stderr, /scripts\/coherence-audit\.mjs is missing from .*runtime/i);
});

// why: catches KIT_STARTUP_DIET defaulting away from off, cutting below Standby-B without RULER approval, ignoring diet34-rollback.json, deleting project/CLAUDE.md, or emitting stdout on clean allow (#34)
test('startup diet defaults to off, enforces RULER gate on stage2, honors diet34-rollback.json latch, preserves project/CLAUDE.md, and accounts budget in measureReal', async () => {
  const mod = await import('../scripts/kit.mjs');
  assert.equal(typeof mod.resolveStartupDiet, 'function', 'kit.mjs exports resolveStartupDiet');

  const common = makeTemp('kit-diet34-common-');
  // Default is off when env var is unset or invalid.
  assert.equal(mod.resolveStartupDiet({ env: {}, commonDir: common }).mode, 'off');
  assert.equal(mod.resolveStartupDiet({ env: { KIT_STARTUP_DIET: 'bogus' }, commonDir: common }).mode, 'off');

  // Stage 1 is allowed and targets the Standby-B floor (~6.5-9 KB, 7,653 B).
  const s1 = mod.resolveStartupDiet({ env: { KIT_STARTUP_DIET: 'stage1' }, commonDir: common });
  assert.equal(s1.mode, 'stage1');
  assert.ok(s1.targetBytes >= 6500 && s1.targetBytes <= 9000, `stage1 targetBytes=${s1.targetBytes}`);
  assert.equal(s1.latched, false);

  // Stage 2 (<= 2,177 B / 1,945 B) is strictly RULER-gated (k >= 3, minQDelta >= 0, 3 families).
  const s2Blocked = mod.resolveStartupDiet({ env: { KIT_STARTUP_DIET: 'stage2' }, commonDir: common });
  assert.notEqual(s2Blocked.mode, 'stage2', 'stage2 without RULER approval must not cut below Standby-B floor');
  assert.ok(s2Blocked.targetBytes >= 6500, 'unapproved stage2 must stay at or above Standby-B floor');

  const s2Partial = mod.resolveStartupDiet({
    env: { KIT_STARTUP_DIET: 'stage2' },
    commonDir: common,
    ruler: { k: 2, minQDelta: 0, families: 3 },
  });
  assert.notEqual(s2Partial.mode, 'stage2', 'k < 3 must not unlock stage2');

  const s2Ok = mod.resolveStartupDiet({
    env: { KIT_STARTUP_DIET: 'stage2' },
    commonDir: common,
    ruler: { k: 3, minQDelta: 0, families: 3 },
  });
  assert.equal(s2Ok.mode, 'stage2');
  assert.ok(s2Ok.targetBytes <= 2177 && s2Ok.targetBytes >= 1500, `stage2 targetBytes=${s2Ok.targetBytes}`);

  // <git-common>/diet34-rollback.json latch forces off even when stage1/stage2 is requested.
  const latchPath = path.join(common, 'diet34-rollback.json');
  fs.writeFileSync(latchPath, JSON.stringify({ active: true, reason: 'recall drop' }) + '\n');
  const latched = mod.resolveStartupDiet({
    env: { KIT_STARTUP_DIET: 'stage2' },
    commonDir: common,
    ruler: { k: 3, minQDelta: 0, families: 3 },
  });
  assert.equal(latched.mode, 'off', 'diet34-rollback.json must force off');
  assert.equal(latched.latched, true);

  // Corrupt or symlinked diet34-rollback.json also fails closed to off.
  fs.writeFileSync(latchPath, '{corrupt');
  assert.equal(mod.resolveStartupDiet({ env: { KIT_STARTUP_DIET: 'stage1' }, commonDir: common }).mode, 'off');
  fs.rmSync(latchPath, { force: true });
  const outside = path.join(makeTemp('kit-diet34-out-'), 'latch.json');
  fs.writeFileSync(outside, JSON.stringify({ active: false }));
  let linked = true;
  try { fs.symlinkSync(outside, latchPath); } catch { linked = false; }
  if (linked) {
    const sym = mod.resolveStartupDiet({ env: { KIT_STARTUP_DIET: 'stage1' }, commonDir: common });
    assert.equal(sym.mode, 'off', 'symlinked diet34-rollback.json must fail closed to off');
    assert.equal(sym.latched, true);
    fs.rmSync(latchPath, { force: true });
  }

  // measureReal reports startup diet budget accounting and install never deletes project/CLAUDE.md.
  const { kit, home, proj } = makeKit();
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# Project\nKeep this file.\n');
  const prevDiet = process.env.KIT_STARTUP_DIET;
  process.env.KIT_STARTUP_DIET = 'stage1';
  try {
    install({ kit, home, target: 'project', projectDir: proj });
    assert.ok(fs.existsSync(path.join(proj, 'CLAUDE.md')), 'project/CLAUDE.md must never be deleted');
    const mr = mod.measureReal({ projectDir: proj, home, commonDir: common });
    assert.ok(mr.diet && typeof mr.diet === 'object', 'measureReal exposes diet budget accounting');
    assert.equal(mr.diet.mode, 'stage1');
    assert.equal(typeof mr.diet.targetBytes, 'number');
    assert.equal(typeof mr.diet.overBudgetBytes, 'number');
  } finally {
    if (prevDiet === undefined) delete process.env.KIT_STARTUP_DIET;
    else process.env.KIT_STARTUP_DIET = prevDiet;
  }
});

// why: catches release-copy install hygiene so installs onto a real config dir refuse dev source checkouts, require owner TTY on cold unmarked installs, apply narrow carveouts, and ignore any env override
test('release-copy install guard checks source signals, directional move, TTY, carveouts, and ignores env override', async () => {
  const mod = await import('../scripts/kit.mjs');
  assert.equal(mod.RELEASE_COPY_GUARD_MODE, 'shadow', 'ships in code-constant shadow mode');
  assert.equal(typeof mod.checkReleaseCopy, 'function', 'exports checkReleaseCopy');

  const tmpBase = kitTemp.makeTemp('g7-kit-');
  const mkRepo = (name) => {
    const dir = path.join(tmpBase, name);
    fs.mkdirSync(dir, { recursive: true });
    g(dir, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'VERSION'), '2.3.0\n');
    fs.writeFileSync(path.join(dir, 'kit.config.json'), JSON.stringify({ ownerName: 'Pat' }) + '\n');
    g(dir, 'add', '.');
    g(dir, 'commit', '-qm', 'init');
    g(dir, 'tag', 'v2.3.0');
    return dir;
  };

  // A fake non-tmp "real" Claude config dir (simulate via explicit realHomes / tmpRoot overrides on checkReleaseCopy).
  const fakeUserHome = path.join(tmpBase, 'userhome');
  const realClaude = path.join(fakeUserHome, '.claude');
  const secondClaude = path.join(fakeUserHome, '.claude-work');
  const ciProbes = path.join(fakeUserHome, 'kit-probes', 'run1');
  const realTmp = path.join(tmpBase, 'systmp');
  const tmpClaude = path.join(realTmp, 'test-claude');
  for (const d of [realClaude, secondClaude, ciProbes, tmpClaude]) fs.mkdirSync(d, { recursive: true });

  const baseOpts = {
    home: realClaude,
    target: 'user',
    mode: 'enforce',
    isTTY: true,
    env: {},
    userHomes: [fakeUserHome],
    tmpRoot: realTmp,
  };

  // S1: on branch (attached main) -> refused in enforce mode for both user and project targets.
  const onBranch = mkRepo('on-branch');
  const rS1User = mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, target: 'user' });
  assert.equal(rS1User.blocked, true, 'S1 attached branch must block install user');
  assert.ok(rS1User.signals.some((s) => s.startsWith('S1:')), `expected S1 signal, got ${rS1User.signals}`);
  const rS1Proj = mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, target: 'project' });
  assert.equal(rS1Proj.blocked, true, 'S1 attached branch must block install project');

  // Env override KIT_G7_MODE=shadow MUST be ignored in enforce mode.
  const rEnvBypass = mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, env: { KIT_G7_MODE: 'shadow' } });
  assert.equal(rEnvBypass.blocked, true, 'KIT_G7_MODE=shadow env override must be ignored');

  // Shadow mode records wouldBlock=true without blocking.
  const rShadow = mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, mode: 'shadow' });
  assert.equal(rShadow.wouldBlock, true, 'shadow mode still detects wouldBlock');
  assert.equal(rShadow.blocked, false, 'shadow mode does not block');

  // Detached clean clone: C2 cold unmarked with owner TTY -> allowed; I7 non-TTY or agent env -> blocked.
  const detached = mkRepo('detached');
  g(detached, 'checkout', '-q', '--detach', 'v2.3.0');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: detached, isTTY: true, env: {} }).blocked, false, 'C2 cold unmarked with owner TTY allowed');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: detached, isTTY: false, env: {} }).blocked, true, 'I7 cold unmarked without TTY blocked');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: detached, isTTY: true, env: { CLAUDECODE: '1' } }).blocked, true, 'I7 cold unmarked with agent env blocked');

  // S3 (>1 worktree), S4 (>1 branch), S5 (kit.role=source) -> all blocked even when detached with TTY.
  const multiBr = mkRepo('multi-br');
  g(multiBr, 'branch', 'feat/x');
  g(multiBr, 'checkout', '-q', '--detach', 'v2.3.0');
  const rS4 = mod.checkReleaseCopy({ ...baseOpts, kit: multiBr });
  assert.equal(rS4.blocked, true, 'S4 multi-branch blocked');
  assert.ok(rS4.signals.some((s) => s.startsWith('S4:')));

  const multiWt = mkRepo('multi-wt');
  const wt2 = path.join(tmpBase, 'multi-wt-linked');
  g(multiWt, 'worktree', 'add', '-q', '--detach', wt2, 'v2.3.0');
  g(multiWt, 'checkout', '-q', '--detach', 'v2.3.0');
  const rS3 = mod.checkReleaseCopy({ ...baseOpts, kit: multiWt });
  assert.equal(rS3.blocked, true, 'S3 multi-worktree blocked');
  assert.ok(rS3.signals.some((s) => s.startsWith('S3:')));
  const rS1Wt = mod.checkReleaseCopy({ ...baseOpts, kit: wt2 });
  assert.equal(rS1Wt.blocked, true, 'S1 linked worktree blocked');

  const roleSrc = mkRepo('role-src');
  g(roleSrc, 'checkout', '-q', '--detach', 'v2.3.0');
  g(roleSrc, 'config', 'kit.role', 'source');
  const rS5 = mod.checkReleaseCopy({ ...baseOpts, kit: roleSrc });
  assert.equal(rS5.blocked, true, 'S5 kit.role=source blocked');
  assert.ok(rS5.signals.some((s) => s.startsWith('S5:')));

  // Directional S2: same-path (C3) and repair (C7) allowed; moved unmarked (I3) blocked; moved w/ kit.role=release (C8) allowed.
  fs.writeFileSync(path.join(realClaude, 'kit-install.json'), JSON.stringify({ version: '2.3.0', kitDir: detached.replace(/\\/g, '/') }) + '\n');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: detached, isTTY: false }).blocked, false, 'C3 same-path allowed');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: detached, isTTY: false, repairing: true }).blocked, false, 'C7 repair same-path allowed');
  const movedUnmarked = mkRepo('moved-unmarked');
  g(movedUnmarked, 'checkout', '-q', '--detach', 'v2.3.0');
  const rI3 = mod.checkReleaseCopy({ ...baseOpts, kit: movedUnmarked, isTTY: true });
  assert.equal(rI3.blocked, true, 'I3 moved unmarked kitDir blocked');
  assert.ok(rI3.signals.some((s) => s.startsWith('S2:')));
  g(movedUnmarked, 'config', 'kit.role', 'release');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: movedUnmarked, isTTY: false }).blocked, false, 'C8 moved with kit.role=release allowed');

  // --from-source (C6 vs I8) and non-carved --unreleased (I9).
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, fromSource: true, isTTY: true, env: {} }).blocked, false, 'C6 --from-source with owner TTY allowed');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, fromSource: true, isTTY: false, env: {} }).blocked, true, 'I8 --from-source without TTY blocked');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: detached, unreleased: true, isTTY: false, env: {} }).blocked, true, 'I9 non-carved --unreleased without TTY blocked');

  // Carveouts: (a) tmpdir allowed; (b) strict GITHUB_ACTIONS==='true' + <home>/kit-probes + !CLAUDECODE && !AI_AGENT allowed;
  // CI alone, 2nd config ~/.claude-work, or CLAUDECODE set are NOT carved out.
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, home: tmpClaude, isTTY: false }).carvedOut, 'tmpdir', 'carveout (a) tmpdir');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, home: tmpClaude, isTTY: false }).blocked, false);
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, home: ciProbes, isTTY: false, env: { GITHUB_ACTIONS: 'true' } }).carvedOut, 'ci-probes', 'carveout (b) strict GITHUB_ACTIONS + kit-probes');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, home: ciProbes, isTTY: false, env: { CI: 'true' } }).blocked, true, 'CI alone without GITHUB_ACTIONS=true is not carved out');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, home: secondClaude, isTTY: false, env: { GITHUB_ACTIONS: 'true' } }).blocked, true, 'second config dir ~/.claude-work is not carved out');
  assert.equal(mod.checkReleaseCopy({ ...baseOpts, kit: onBranch, home: ciProbes, isTTY: false, env: { GITHUB_ACTIONS: 'true', CLAUDECODE: '1' } }).blocked, true, 'CLAUDECODE disables CI carveout');
});

// why: catches scrub flagging untracked local files ignored by .gitignore such as settings.local.json
test('EVT-0441 c01: scrub skips untracked files ignored by .gitignore', () => {
  const dir = makeTemp('scrub-c01-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.claude/settings.local.json\n');
  fs.writeFileSync(path.join(dir, 'README.md'), 'clean text\n');
  run('add', '.gitignore', 'README.md');
  run('commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), `{"dir":"${homePath}"}\n`);
  assert.deepEqual(scrub({ kit: dir }), []);
});

// why: catches scrub skipping a tracked file containing a personal path under git-aware mode
test('EVT-0441 c02: scrub flags tracked files with personal details while skipping .gitignore locals', () => {
  const dir = makeTemp('scrub-c02-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.claude/settings.local.json\n');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'tracked-leak.md'), `see ${homePath}\n`);
  run('add', '.gitignore', 'docs/tracked-leak.md');
  run('commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), `{"dir":"${homePath}"}\n`);
  assert.deepEqual(scrub({ kit: dir }), [{ file: 'docs/tracked-leak.md', line: 1, kind: 'path' }]);
});

// why: catches scrub flagging armed worktree hook files hidden only via common .git/info/exclude
test('EVT-0441 c03: scrub respects .git/info/exclude in a linked git worktree', () => {
  const root = makeTemp('scrub-c03-');
  const mainRepo = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  fs.mkdirSync(mainRepo);
  const run = (d, ...a) => {
    const r = g(d, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run(mainRepo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(mainRepo, 'README.md'), 'clean\n');
  run(mainRepo, 'add', 'README.md');
  run(mainRepo, 'commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(mainRepo, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(mainRepo, '.git', 'info', 'exclude'), '\n.agents/hooks.json\n');
  run(mainRepo, 'worktree', 'add', '-q', '-b', 'feat-c03', wt);
  fs.mkdirSync(path.join(wt, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.agents', 'hooks.json'), `{"cmd":"${homePath}/hook.cjs"}\n`);
  assert.deepEqual(scrub({ kit: wt }), []);
});

// why: catches scrub missing untracked non-ignored files when ls-files omits --others
test('EVT-0441 c04: scrub flags untracked non-ignored files while skipping ignored siblings', () => {
  const dir = makeTemp('scrub-c04-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
  run('add', '.gitignore');
  run('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, 'ignored.txt'), `see ${homePath}\n`);
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes', 'untracked-leak.md'), `see ${homePath}\n`);
  assert.deepEqual(scrub({ kit: dir }), [{ file: 'notes/untracked-leak.md', line: 1, kind: 'path' }]);
});

// why: catches an adversarial PR hiding a tracked leak by adding its path to .gitignore
test('EVT-0441 c05: scrub still scans tracked files newly added to .gitignore in a PR', () => {
  const dir = makeTemp('scrub-c05-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'secret.md'), `see ${homePath}\n`);
  run('add', 'docs/secret.md');
  run('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'docs/secret.md\nlocal-ignored.txt\n');
  fs.writeFileSync(path.join(dir, 'local-ignored.txt'), `see ${homePath}\n`);
  assert.deepEqual(scrub({ kit: dir }), [{ file: 'docs/secret.md', line: 1, kind: 'path' }]);
});

// why: catches git-aware scrub skipping force-staged or .git/info/exclude tracked files with leaks
test('EVT-0441 c06: scrub scans force-staged and info-excluded tracked files while skipping untracked excludes', () => {
  const dir = makeTemp('scrub-c06-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'forced.md\n');
  fs.writeFileSync(path.join(dir, 'tracked-excl.md'), `see ${homePath}\n`);
  run('add', '.gitignore', 'tracked-excl.md');
  run('commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '\ntracked-excl.md\nlocal-excl.md\n');
  fs.writeFileSync(path.join(dir, 'forced.md'), `see ${homePath}\n`);
  run('add', '-f', 'forced.md');
  fs.writeFileSync(path.join(dir, 'local-excl.md'), `see ${homePath}\n`);
  assert.deepEqual(
    scrub({ kit: dir }).map((h) => h.file),
    ['forced.md', 'tracked-excl.md'],
  );
});

// why: catches scrub dropping the git ls-tree HEAD union and missing unstaged HEAD blobs
test('EVT-0441 c07: scrub scans HEAD-only blobs unstaged via git rm --cached and ignored in .gitignore', () => {
  const dir = makeTemp('scrub-c07-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'head-leak.md'), `see ${homePath}\n`);
  run('add', 'head-leak.md');
  run('commit', '-q', '-m', 'init');
  run('rm', '--cached', 'head-leak.md');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'head-leak.md\nuntracked-ign.md\n');
  fs.writeFileSync(path.join(dir, 'untracked-ign.md'), `see ${homePath}\n`);
  assert.deepEqual(scrub({ kit: dir }), [{ file: 'head-leak.md', line: 1, kind: 'path' }]);
});

// why: catches scrub throwing ENOENT on tracked files deleted from disk without staging
test('EVT-0441 c08: scrub does not crash on a deleted tracked file still listed by git', () => {
  const dir = makeTemp('scrub-c08-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ign.txt\n');
  fs.writeFileSync(path.join(dir, 'gone.md'), 'clean\n');
  fs.writeFileSync(path.join(dir, 'keep.md'), `see ${homePath}\n`);
  run('add', '.gitignore', 'gone.md', 'keep.md');
  run('commit', '-q', '-m', 'init');
  fs.unlinkSync(path.join(dir, 'gone.md'));
  fs.writeFileSync(path.join(dir, 'ign.txt'), `see ${homePath}\n`);
  let found;
  assert.doesNotThrow(() => { found = scrub({ kit: dir }); });
  assert.deepEqual(found, [{ file: 'keep.md', line: 1, kind: 'path' }]);
});

// why: catches git ls-files traversing a directory junction to read out-of-tree files
test('EVT-0441 c09: scrub ignores directory junctions and symlinks pointing outside the kit root', () => {
  const dir = makeTemp('scrub-c09-');
  const outside = makeTemp('scrub-c09-out-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ign.txt\n');
  fs.writeFileSync(path.join(dir, 'in-repo.md'), `see ${homePath}\n`);
  run('add', '.gitignore', 'in-repo.md');
  run('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(outside, 'secret.txt'), `see ${homePath}\n`);
  fs.symlinkSync(outside, path.join(dir, 'linked'), 'junction');
  fs.writeFileSync(path.join(dir, 'ign.txt'), `see ${homePath}\n`);
  let found;
  assert.doesNotThrow(() => { found = scrub({ kit: dir }); });
  assert.deepEqual(found, [{ file: 'in-repo.md', line: 1, kind: 'path' }]);
});

// why: catches scrub crashing or missing non-ASCII filenames when git lacks -z NUL output
test('EVT-0441 c10: scrub handles non-ASCII filenames via -z without C-quoting crashes or misses', () => {
  const dir = makeTemp('scrub-c10-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const trackedName = 'caf\u00e9-leak.md';
  const untrackedName = 'na\u00efve-leak.md';
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ign.txt\n');
  fs.writeFileSync(path.join(dir, trackedName), `see ${homePath}\n`);
  run('add', '.gitignore', trackedName);
  run('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, untrackedName), `see ${homePath}\n`);
  fs.writeFileSync(path.join(dir, 'ign.txt'), `see ${homePath}\n`);
  let found;
  assert.doesNotThrow(() => { found = scrub({ kit: dir }); });
  assert.deepEqual(found.map((h) => h.file), [trackedName, untrackedName].sort());
});

// why: catches scrub failing open on git errors or honoring poisoned GIT_DIR or fsmonitor
test('EVT-0441 c11: scrub fails closed to walkSafe on non-git, subfolder, corrupt git, strips GIT env, and uses NO_PROGRAMS', () => {
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const runIn = (d, ...a) => {
    const r = g(d, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  // 1. Non-git dir fails closed to walkSafe.
  const nonGit = makeTemp('scrub-c11-nongit-');
  fs.writeFileSync(path.join(nonGit, 'leak.md'), `see ${homePath}\n`);
  assert.deepEqual(scrub({ kit: nonGit }), [{ file: 'leak.md', line: 1, kind: 'path' }]);

  // 2. Subfolder of a git repo (toplevel != root) fails closed to walkSafe.
  const outer = makeTemp('scrub-c11-sub-');
  runIn(outer, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(outer, '.gitignore'), 'sub/ign.md\n');
  fs.mkdirSync(path.join(outer, 'sub'));
  fs.writeFileSync(path.join(outer, 'sub', 'ign.md'), `see ${homePath}\n`);
  runIn(outer, 'add', '.gitignore');
  runIn(outer, 'commit', '-q', '-m', 'init');
  assert.deepEqual(scrub({ kit: path.join(outer, 'sub') }), [{ file: 'ign.md', line: 1, kind: 'path' }]);

  // 3. Unborn git repo (0 commits) still respects .gitignore.
  const unborn = makeTemp('scrub-c11-unborn-');
  runIn(unborn, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(unborn, '.gitignore'), 'ign.txt\n');
  fs.writeFileSync(path.join(unborn, 'ign.txt'), `see ${homePath}\n`);
  fs.writeFileSync(path.join(unborn, 'real.md'), `see ${homePath}\n`);
  assert.deepEqual(scrub({ kit: unborn }), [{ file: 'real.md', line: 1, kind: 'path' }]);

  // 4. Poisoned GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE are stripped; NO_PROGRAMS disables core.fsmonitor.
  const fake = makeTemp('scrub-c11-fake-');
  runIn(fake, 'init', '-q', '-b', 'main');
  const real = makeTemp('scrub-c11-real-');
  runIn(real, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(real, '.gitignore'), 'ign.txt\n');
  fs.writeFileSync(path.join(real, 'tracked.md'), `see ${homePath}\n`);
  runIn(real, 'add', '.gitignore', 'tracked.md');
  runIn(real, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(real, 'ign.txt'), `see ${homePath}\n`);
  const marker = path.join(makeTemp('scrub-c11-fsm-'), 'ran.txt');
  runIn(real, 'config', 'core.fsmonitor', `node -e "require('fs').writeFileSync(${JSON.stringify(marker)},'1')"`);
  const poisonedEnv = {
    ...process.env,
    GIT_DIR: path.join(fake, '.git'),
    GIT_WORK_TREE: fake,
    GIT_INDEX_FILE: path.join(fake, '.git', 'index'),
  };
  assert.deepEqual(scrub({ kit: real, env: poisonedEnv }), [{ file: 'tracked.md', line: 1, kind: 'path' }]);
  assert.equal(fs.existsSync(marker), false, 'core.fsmonitor must not execute under NO_PROGRAMS');

  // 5. Non-unborn repo with corrupt HEAD (ls-tree error) fails closed to walkSafe.
  fs.writeFileSync(path.join(real, '.git', 'HEAD'), '0'.repeat(40) + '\n');
  assert.deepEqual(
    scrub({ kit: real }).map((h) => h.file),
    ['ign.txt', 'tracked.md'],
  );
});

// why: catches a hardcoded filename skip list hiding committed settings.local.json or hooks.json leaks
test('EVT-0441 c12: scrub flags really committed settings.local.json and hooks.json with no hardcoded skip list', () => {
  const dir = makeTemp('scrub-c12-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'untracked-ign.txt\n');
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), `{"p":"${homePath}"}\n`);
  fs.writeFileSync(path.join(dir, '.agents', 'hooks.json'), `{"p":"${homePath}"}\n`);
  run('add', '-f', '.gitignore', '.claude/settings.local.json', '.agents/hooks.json');
  run('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, 'untracked-ign.txt'), `see ${homePath}\n`);
  assert.deepEqual(
    scrub({ kit: dir }).map((h) => h.file),
    ['.agents/hooks.json', '.claude/settings.local.json'],
  );
});

// why: catches broken --include-ignored debug walk, SCRUB_SKIP_DIRS drift, or invalid M3 shadow rows
test('EVT-0441 c13: scrub supports --include-ignored full walk, keeps SCRUB_SKIP_DIRS, and writes <=400B ASCII M3 shadow rows', () => {
  const dir = makeTemp('scrub-c13-');
  const homePath = ['', 'home', 'pat', 'repo'].join('/');
  const run = (...a) => {
    const r = g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a);
    assert.equal(r.status, 0, `git ${a.join(' ')} failed: ${r.stderr}`);
  };
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored-dir/\n');
  fs.mkdirSync(path.join(dir, 'vendor', 'third'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'vendor', 'third', 'README.md'), 'caf\u00e9 note\n');
  fs.writeFileSync(path.join(dir, 'ok.md'), 'clean\n');
  run('add', '.gitignore', 'vendor/third/README.md', 'ok.md');
  run('commit', '-q', '-m', 'init');

  fs.mkdirSync(path.join(dir, 'ignored-dir'), { recursive: true });
  for (let i = 0; i < 7; i++) {
    fs.writeFileSync(path.join(dir, 'ignored-dir', `very-long-ignored-file-name-number-${i}-padding.txt`), `see ${homePath}\n`);
  }
  fs.writeFileSync(path.join(dir, 'ignored-dir', 'caf\u00e9-extra.txt'), `see ${homePath}\n`);

  const shadowDir = makeTemp('scrub-c13-shadow-');
  const shadowPath = path.join(shadowDir, 'shadow-evt-0441-scrub-gitignore.jsonl');
  assert.deepEqual(scrub({ kit: dir, shadowPath }), []);

  // --include-ignored via API runs full walkSafe (flags all 8 ignored files, still skips vendor/).
  const fullHits = scrub({ kit: dir, includeIgnored: true });
  assert.equal(fullHits.length, 8, `expected 8 ignored hits, got ${fullHits.length}`);
  assert.equal(fullHits.some((h) => h.file.startsWith('vendor/')), false, 'SCRUB_SKIP_DIRS vendor stays skipped');

  // --include-ignored via CLI.
  const cliClean = spawnSync(process.execPath, [path.resolve('scripts/kit.mjs'), 'scrub'], {
    encoding: 'utf8',
    env: { ...process.env, KIT_CHECK_ROOT: dir },
    windowsHide: true,
  });
  assert.equal(cliClean.status, 0, `CLI scrub failed: ${cliClean.stdout} ${cliClean.stderr}`);
  const cliFull = spawnSync(process.execPath, [path.resolve('scripts/kit.mjs'), 'scrub', '--include-ignored'], {
    encoding: 'utf8',
    env: { ...process.env, KIT_CHECK_ROOT: dir },
    windowsHide: true,
  });
  assert.equal(cliFull.status, 1, 'CLI scrub --include-ignored must exit 1 on ignored leaks');
  assert.match(cliFull.stdout, /8 hit\(s\)/);

  // Verify M3 shadow row format contract.
  assert.equal(fs.existsSync(shadowPath), true, 'shadow JSONL row written');
  const lines1 = fs.readFileSync(shadowPath, 'utf8').trim().split('\n');
  assert.equal(lines1.length, 1);
  assert.ok(Buffer.byteLength(lines1[0], 'utf8') <= 400, `row exceeds 400B: ${Buffer.byteLength(lines1[0], 'utf8')}`);
  assert.equal(/[^\x00-\x7F]/.test(lines1[0]), false, 'shadow row must be pure ASCII');
  const row = JSON.parse(lines1[0]);
  assert.deepEqual(
    Object.keys(row).sort(),
    ['at', 'canary', 'crash', 'delta', 'deltaCount', 'fp', 'hookFault', 'rowSha256', 'secMiss'],
  );
  assert.equal('evRef' in row, false, 'shadow row must not carry evRef');
  assert.equal(row.canary, false);
  assert.equal(row.fp, 0);
  assert.equal(row.secMiss, 0);
  assert.equal(row.crash, 0);
  assert.equal(row.hookFault, 0);
  assert.equal(row.deltaCount, 8);
  assert.ok(Array.isArray(row.delta) && row.delta.length <= 5 && row.delta.length > 0, `delta capped <= 5: ${JSON.stringify(row.delta)}`);
  const { rowSha256, ...body } = row;
  assert.equal(rowSha256, crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'));

  // Canary miss check (canary:true on a clean repo records secMiss:1).
  scrub({ kit: dir, shadowPath, canary: true });
  const lines2 = fs.readFileSync(shadowPath, 'utf8').trim().split('\n');
  assert.equal(lines2.length, 2);
  const canaryRow = JSON.parse(lines2[1]);
  assert.equal(canaryRow.canary, true);
  assert.equal(canaryRow.secMiss, 1);

  // Symlinked shadow parent dir must be refused without writing through it.
  const outsideShadow = makeTemp('scrub-c13-shadow-out-');
  const linkShadowDir = path.join(shadowDir, 'linked-shadow');
  fs.symlinkSync(outsideShadow, linkShadowDir, 'junction');
  const linkedTarget = path.join(linkShadowDir, 'shadow-evt-0441-scrub-gitignore.jsonl');
  scrub({ kit: dir, shadowPath: linkedTarget });
  assert.equal(fs.existsSync(path.join(outsideShadow, 'shadow-evt-0441-scrub-gitignore.jsonl')), false, 'must refuse writing shadow row through symlinked dir');
});

// why: guards rule:security-standards (#201 / v2.7.3 U8: installing project keeps the narrow PreToolUse Skill -> single-quoted inline kit-hook.cjs skill-gate hook intact and idempotent)
test('install project (#201): keeps narrow PreToolUse Skill skill-gate hook idempotently', () => {
  const home = makeTemp('kit-201-home-');
  const proj = makeTemp('kit-201-proj-');
  const kit = path.resolve('.');
  install({ kit, home, target: 'user' });
  install({ kit, home, target: 'project', projectDir: proj });
  install({ kit, home, target: 'project', projectDir: proj });
  const installedSettings = JSON.parse(read(path.join(proj, '.claude', 'settings.json')));
  assert.deepEqual(installedSettings.hooks?.PreToolUse, [{
    matcher: 'Skill',
    hooks: [{
      type: 'command',
      command: `node '${proj.split(path.sep).join('/')}/.claude/kit-hook.cjs' skill-gate`,
      timeout: 10,
      onFailure: 'block',
    }],
  }]);
});

// why: guards rule:security-standards (v2.7.3 U8: replaces ephemeral fnm_multishells node path with stable node keeping NODE_OPTIONS= guard intact, and accepts both single-quoted inline-command and legacy args hook forms in kit.mjs and kit-launch.cjs)
test('install user (v2.7.3 U8): resolves fnm_multishells node path to stable node with NODE_OPTIONS= intact and handles inline-command and legacy args hooks', () => {
  const launch = createRequire(import.meta.url)(path.resolve('user/kit-tools/kit-launch.cjs'));
  const fnmBase = makeTemp('kit-u8-fnm-');
  const fnmDir = path.join(fnmBase, 'fnm_multishells');
  fs.mkdirSync(fnmDir, { recursive: true });
  const ephemeralShellDir = path.join(fnmDir, '9999_1700000000000');
  fs.symlinkSync(path.dirname(process.execPath), ephemeralShellDir, process.platform === 'win32' ? 'junction' : 'dir');
  const ephemeralNode = path.join(ephemeralShellDir, path.basename(process.execPath));

  assert.equal(typeof launch.isEphemeralNodePath, 'function', 'kit-launch.cjs must export isEphemeralNodePath');
  assert.equal(typeof launch.stableNodePath, 'function', 'kit-launch.cjs must export stableNodePath');
  assert.equal(launch.isEphemeralNodePath(ephemeralNode), true, 'ephemeral fnm_multishells path must be detected');
  const resolved = launch.stableNodePath(ephemeralNode);
  assert.equal(launch.isEphemeralNodePath(resolved), false, `stableNodePath must strip fnm_multishells: ${resolved}`);
  assert.equal(fs.realpathSync.native(resolved).toLowerCase(), fs.realpathSync.native(process.execPath).toLowerCase());

  const home = makeTemp('kit-u8-home-');
  const kit = path.resolve('.');
  install({ kit, home, target: 'user', nodePath: ephemeralNode });
  const stamp = JSON.parse(read(path.join(home, 'kit-install.json')));
  assert.equal(launch.isEphemeralNodePath(stamp.node), false, `kit-install.json node must not record fnm_multishells: ${stamp.node}`);

  const settings = JSON.parse(read(path.join(home, 'settings.json')));
  const preCmd = settings.hooks.PreToolUse.flatMap((g) => g.hooks).find((h) => String(h.command || '').includes('kit-launch.cjs')).command;
  const cfgCmd = settings.hooks.ConfigChange.flatMap((g) => g.hooks).find((h) => String(h.command || '').includes('kit-launch.cjs')).command;
  const ssCmd = settings.hooks.SessionStart.flatMap((g) => g.hooks).find((h) => String(h.command || '').includes('kit-launch.cjs')).command;
  for (const [label, cmd] of [['PreToolUse', preCmd], ['ConfigChange', cfgCmd], ['SessionStart', ssCmd]]) {
    assert.match(cmd, /^NODE_OPTIONS= '[^']+' /, `${label} must preserve NODE_OPTIONS= env-clearing security guard`);
    assert.doesNotMatch(cmd, /fnm_multishells/i, `${label} must not embed ephemeral fnm_multishells path: ${cmd}`);
  }
  const launcher = path.join(home, 'kit-tools', 'kit-launch.cjs');
  assert.equal(launch.launcherWired(settings, launcher, stamp.node), true, 'launcherWired must accept stable node entry');
  const lc = launch.launchCommand(launcher, ephemeralNode);
  assert.match(lc, /^NODE_OPTIONS= '[^']+' /, 'launchCommand must preserve NODE_OPTIONS= prefix');
  assert.doesNotMatch(lc, /fnm_multishells/i, 'launchCommand must resolve ephemeral fnm_multishells node path');

  // Inline single-quoted commands and legacy args are both recognized by isKitHookEntry, runsKitGuard, and settingsProblem.
  const inlineSkill = { type: 'command', command: "node '/opt/O'\\''Brien/.claude/kit-hook.cjs' skill-gate", timeout: 10, onFailure: 'block' };
  const legacySkill = { type: 'command', command: 'node', args: ['{{PROJECT_DIR}}/.claude/kit-hook.cjs', 'skill-gate'], timeout: 10, onFailure: 'block' };
  const inlineMem = { type: 'command', command: "node '{{CLAUDE_HOME}}/kit-tools/memory-adapters/claude.mjs'", timeout: 10 };
  const inlineOldGuard = { type: 'command', command: "node '/opt/O'\\''Brien/.claude/guard.cjs'" };
  assert.equal(launch.isKitHookEntry(inlineSkill), true);
  assert.equal(launch.isKitHookEntry(legacySkill), true);
  assert.equal(launch.isKitHookEntry(inlineMem), true);
  assert.deepEqual(launch.runsKitGuard(inlineOldGuard), ['guard.cjs']);
  assert.deepEqual(launch.runsKitGuard(inlineSkill), []);
  assert.equal(launch.settingsProblem(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Skill', hooks: [inlineSkill] }], PreCompact: [{ hooks: [inlineMem] }] } })), '');
  assert.notEqual(launch.settingsProblem(JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Skill', hooks: [{ ...inlineSkill, onFailure: undefined }] }] } })), '');
  assert.notEqual(launch.settingsProblem(JSON.stringify({ hooks: { PreCompact: [{ hooks: [{ ...inlineMem, onFailure: 'block' }] }] } })), '');

  // unwireGate (uninstall) cleans up single-quoted inline kit-gate.cjs entries alongside launcher entries.
  settings.hooks.UserPromptSubmit = [{ hooks: [{ type: 'command', command: `node '${home.split(path.sep).join('/')}/kit-hooks/kit-gate.cjs'`, timeout: 10 }] }];
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
  install({ kit, home, target: 'user', nodePath: ephemeralNode });
  const deduped = JSON.parse(read(path.join(home, 'settings.json')));
  assert.equal(deduped.hooks.UserPromptSubmit.length, 1, 'wireGate must not duplicate an inline-command kit-gate.cjs entry');
  uninstall({ home });
  const afterUninstall = JSON.parse(read(path.join(home, 'settings.json')));
  assert.equal(afterUninstall.hooks?.UserPromptSubmit, undefined, 'unwireGate must remove single-quoted inline kit-gate.cjs entries');
  assert.equal(afterUninstall.hooks?.PreToolUse, undefined, 'unwireGate must remove kit-launch.cjs PreToolUse entries');
});
