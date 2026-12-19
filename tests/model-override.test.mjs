// K341 (build 24, unit U8): a project may override a step's model in .kit/models.json. An override may raise or lower a
// row, except that one naming a model below the step's floor, or changing a never-drop step, is refused. Install refuses
// it (naming the step and writing nothing new), and the installed .claude/model-override.mjs is the same check a
// project's CI runs. Each test drives a fixture kit in temp folders; the kit's CLI runs as a child process with HOME,
// USERPROFILE and the Claude folder pointed at temp dirs, so no run touches this repo or the owner's home.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { copyKitCli, makeKit, makeTemp } from './kit-helpers.mjs';

kitTemp.sessionRoot();

const REAL_CONFIG = JSON.parse(fs.readFileSync(path.resolve('kit.config.json'), 'utf8'));

// A file the kit ships, copied in when this build has it. A missing one leaves the fixture without it, so only the tests
// that need it fail, on their own assertions.
const copyIfThere = (kit, rel) => {
	const src = path.resolve(rel);
	if (!fs.existsSync(src)) return;
	fs.mkdirSync(path.dirname(path.join(kit, rel)), { recursive: true });
	fs.copyFileSync(src, path.join(kit, rel));
};

// A kit with the real step table (so the floors and the never-drop row are the shipped ones), the CLI, the model table
// module the install reads, and the project override check. Unreleased: the fixture has no git history.
function tableKit() {
	const ctx = makeKit();
	fs.writeFileSync(path.join(ctx.kit, 'kit.config.json'), JSON.stringify({ ownerName: 'Pat', steps: REAL_CONFIG.steps, roles: REAL_CONFIG.roles }));
	copyKitCli(ctx.kit);
	copyIfThere(ctx.kit, 'user/kit-tools/model-table.mjs');
	copyIfThere(ctx.kit, 'project/.claude/model-override.mjs');
	const fakeHome = makeTemp('mo-home-');
	const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, CLAUDE_CONFIG_DIR: ctx.home, KIT_CLAUDE_HOME: ctx.home };
	delete env.CLAUDE_CODE_REMOTE;
	return { ...ctx, env };
}

const installProject = (ctx) =>
	spawnSync(process.execPath, [path.join(ctx.kit, 'scripts/kit.mjs'), 'install', 'project', ctx.proj, '--unreleased'], { encoding: 'utf8', env: ctx.env });

// Writes .kit/models.json in the project; a string goes in as written (for a malformed file), anything else as JSON.
const writeOverride = (proj, body) => {
	fs.mkdirSync(path.join(proj, '.kit'), { recursive: true });
	fs.writeFileSync(path.join(proj, '.kit', 'models.json'), typeof body === 'string' ? body : JSON.stringify(body));
};

const runCheck = (proj) =>
	spawnSync(process.execPath, ['.claude/model-override.mjs', 'check'], { cwd: proj, encoding: 'utf8' });

// Every entry under a folder, directories included, sorted: a refused install must leave this list as it was.
const entries = (dir) => fs.readdirSync(dir, { recursive: true }).sort();

// why: guards rule:agent-role-table (a project override lowering the checker below its opus floor installs anyway)
test('install project refuses an override that names a model below a floor, naming the step and writing nothing', () => {
	const ctx = tableKit();
	writeOverride(ctx.proj, { steps: { checker: { model: 'claude-haiku-5-5' } } });
	const before = entries(ctx.proj);
	const r = installProject(ctx);
	assert.notEqual(r.status, 0, 'a refused override exited 0');
	assert.match(r.stderr + r.stdout, /checker/, 'the refusal does not name the step');
	assert.deepEqual(entries(ctx.proj), before, 'a refused install wrote into the project');
	// An override equal to the checker floor is accepted, so a project can pin a row at its floor.
	const equal = tableKit();
	writeOverride(equal.proj, { steps: { checker: { model: 'claude-opus-5-5' } } });
	const e = installProject(equal);
	assert.equal(e.status, 0, `an equal-to-floor override was refused: ${e.stderr}`);
});

// why: guards rule:agent-role-table (an older generation of the floor's own family slips under the floor unnoticed)
test('install project refuses an override naming an older generation of the floor family', () => {
	const ctx = tableKit();
	writeOverride(ctx.proj, { steps: { checker: { model: 'claude-opus-5-4' } } });
	const before = entries(ctx.proj);
	const r = installProject(ctx);
	assert.notEqual(r.status, 0, 'an older opus under the opus-5-5 floor installed');
	assert.match(r.stderr + r.stdout, /checker/, 'the refusal does not name the step');
	assert.deepEqual(entries(ctx.proj), before, 'a refused install wrote into the project');
	// A newer generation of the floor family is accepted, so an upgrade is not blocked as a lowering.
	const newer = tableKit();
	writeOverride(newer.proj, { steps: { checker: { model: 'claude-opus-6-0' } } });
	const n = installProject(newer);
	assert.equal(n.status, 0, `a newer-generation override was refused: ${n.stderr}`);
});

// why: catches EVT-0527 gemini-helium Tier-2 seat check and R2-F4 exempt-step refusal drifting in model-override.mjs twin
test('installed model-override check accepts antigravity/gemini-helium at tier-2 floor and refuses it on exempt steps', () => {
	const ctx = tableKit();
	assert.equal(installProject(ctx).status, 0, 'the clean install failed');
	writeOverride(ctx.proj, { steps: { 'sweep-breadth': { model: 'antigravity/gemini-helium' } } });
	const rOk = runCheck(ctx.proj);
	assert.equal(rOk.status, 0, `gemini-helium at sonnet tier-2 floor was refused: ${rOk.stderr}`);
	for (const exemptStep of ['checker', 'reviewer', 'orchestrator', 'recall-gate', 'behaviour-gate', 'sweep-lens', 'lead', 'scorers', 'closeout']) {
		writeOverride(ctx.proj, { steps: { [exemptStep]: { model: 'antigravity/gemini-helium' } } });
		const rBad = runCheck(ctx.proj);
		assert.equal(rBad.status, 1, `${exemptStep}: exit ${rBad.status}: ${rBad.stderr}`);
		assert.match(rBad.stderr + rBad.stdout, new RegExp(exemptStep));
		assert.match(rBad.stderr + rBad.stdout, /Tier-2-offload-exempt/i);
	}
});

// why: guards rule:agent-role-table (a sonnet floor on sweep-breadth is lowered to haiku by a project and installed)
test('install project refuses a haiku override on the sonnet-floored sweep-breadth step, naming it', () => {
	const ctx = tableKit();
	writeOverride(ctx.proj, { steps: { 'sweep-breadth': { model: 'claude-haiku-5-5' } } });
	const before = entries(ctx.proj);
	const r = installProject(ctx);
	assert.notEqual(r.status, 0, 'a haiku override under the sonnet floor installed');
	assert.match(r.stderr + r.stdout, /sweep-breadth/, 'the refusal does not name the step');
	assert.deepEqual(entries(ctx.proj), before, 'a refused install wrote into the project');
});


// why: catches a raise of the never-drop step (step6) accepted because only lowering was checked, so the row moves
test('install project refuses a raise of the never-drop step, and the installed check exits 1 naming it', () => {
	const ctx = tableKit();
	writeOverride(ctx.proj, { steps: { step6: { model: 'claude-opus-5-5' } } });
	const before = entries(ctx.proj);
	const r = installProject(ctx);
	assert.notEqual(r.status, 0, 'a raise of the never-drop step installed');
	assert.match(r.stderr + r.stdout, /step6/, 'the refusal does not name the step');
	assert.deepEqual(entries(ctx.proj), before, 'a refused install wrote into the project');
	// The check is the same rule: a clean install, then the override put back, must fail the check naming the step.
	fs.rmSync(path.join(ctx.proj, '.kit', 'models.json'));
	assert.equal(installProject(ctx).status, 0, 'the clean install failed');
	writeOverride(ctx.proj, { steps: { step6: { model: 'claude-opus-5-5' } } });
	const c = runCheck(ctx.proj);
	assert.equal(c.status, 1, `exit ${c.status}: ${c.stderr}`);
	assert.match(c.stderr + c.stdout, /step6/, 'the check does not name the step');
});

// why: catches a raise of a floor row refused as a lowering, so a project cannot raise a row it was meant to keep
test('install project accepts a raise above a floor and installs the project copy of the check', () => {
	const ctx = tableKit();
	writeOverride(ctx.proj, { steps: { 'sweep-breadth': { model: 'claude-opus-5-5' } } });
	const r = installProject(ctx);
	assert.equal(r.status, 0, `a raise was refused: ${r.stderr}`);
	assert.ok(fs.existsSync(path.join(ctx.proj, '.claude', 'model-override.mjs')), 'the project has no .claude/model-override.mjs');
});

// why: guards rule:agent-role-table (an override on a step with no floor is refused, so a project cannot change a row freely)
test('install project accepts a change to a step with no floor, and the installed check passes it', () => {
	const ctx = tableKit();
	writeOverride(ctx.proj, { steps: { writer: { model: 'claude-opus-5-5' } } });
	const r = installProject(ctx);
	assert.equal(r.status, 0, `a change to a floorless step was refused: ${r.stderr}`);
	const c = runCheck(ctx.proj);
	assert.equal(c.status, 0, `exit ${c.status}: ${c.stderr}`);
	assert.ok(c.stdout.trim().length > 0, 'the check printed nothing');
});

// why: catches a malformed override read as no override, so every row silently takes its default model
test('install project refuses a malformed .kit/models.json, naming the file', () => {
	const ctx = tableKit();
	writeOverride(ctx.proj, '{ "steps": { "checker": ');
	const before = entries(ctx.proj);
	const r = installProject(ctx);
	assert.notEqual(r.status, 0, 'a malformed models.json installed');
	assert.match(r.stderr + r.stdout, /models\.json/, 'the refusal does not name the file');
	assert.deepEqual(entries(ctx.proj), before, 'a refused install wrote into the project');
	// A project with no override file installs normally, or every project install would break.
	const clean = tableKit();
	const c = installProject(clean);
	assert.equal(c.status, 0, c.stderr);
});

// why: catches a wrong-shaped override (array steps, a bare string row, a non-string model, null) read as clean
test('install project and the installed check refuse each wrong-shaped models.json, naming the file', () => {
	const shapes = [{ steps: [] }, { steps: { writer: 'x' } }, { steps: { writer: { model: 5 } } }, null];
	for (const shape of shapes) {
		const ctx = tableKit();
		writeOverride(ctx.proj, shape);
		const before = entries(ctx.proj);
		const r = installProject(ctx);
		const label = JSON.stringify(shape);
		assert.notEqual(r.status, 0, `install accepted ${label}`);
		assert.match(r.stderr + r.stdout, /models\.json/, `install did not name the file for ${label}`);
		assert.deepEqual(entries(ctx.proj), before, `a refused install wrote into the project for ${label}`);
		// The check needs an installed copy: a clean install first, then the bad override.
		const clean = tableKit();
		assert.equal(installProject(clean).status, 0, 'the clean install failed');
		writeOverride(clean.proj, shape);
		const c = runCheck(clean.proj);
		assert.equal(c.status, 2, `check exit ${c.status} for ${label}: ${c.stderr}`);
	}
});

// why: guards rule:ci-gate (a project with no override file fails its CI on the check step it was given)
test('the installed override check exits 0 when the project has no .kit/models.json', () => {
	const ctx = tableKit();
	assert.equal(installProject(ctx).status, 0, 'the clean install failed');
	const r = runCheck(ctx.proj);
	assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
});

// why: guards rule:ci-gate (a good override that CI's check refuses turns every green project red)
test('the installed override check exits 0 for a good override', () => {
	const ctx = tableKit();
	assert.equal(installProject(ctx).status, 0, 'the clean install failed');
	writeOverride(ctx.proj, { steps: { 'sweep-breadth': { model: 'claude-opus-5-5' }, writer: { model: 'claude-opus-5-5' } } });
	const r = runCheck(ctx.proj);
	assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
});

// why: guards rule:ci-gate (a floor-lowering override added after install passes CI because the check reads it as clean)
test('the installed override check exits 1 naming the step when an override lowers a floor', () => {
	const ctx = tableKit();
	assert.equal(installProject(ctx).status, 0, 'the clean install failed');
	writeOverride(ctx.proj, { steps: { checker: { model: 'claude-haiku-5-5' } } });
	const r = runCheck(ctx.proj);
	assert.equal(r.status, 1, `exit ${r.status}: ${r.stderr}`);
	assert.match(r.stderr + r.stdout, /checker/, 'the check does not name the step');
});

// why: catches an unreadable override file that CI reads as a clean project, passing a broken check
test('the installed override check exits 2 when .kit/models.json cannot be read', () => {
	const ctx = tableKit();
	assert.equal(installProject(ctx).status, 0, 'the clean install failed');
	writeOverride(ctx.proj, '{ "steps": ');
	const r = runCheck(ctx.proj);
	assert.equal(r.status, 2, `exit ${r.status}: ${r.stderr}`);
});

// why: guards rule:ci-gate (the node CI template never runs the override check, so a refused override merges unseen)
test('the node CI template runs the override check as a live step', () => {
	const text = fs.readFileSync(path.resolve('project/_Templates/ci-node.yml'), 'utf8');
	assert.match(text, /^\s*(?:- )?run:\s*node \.claude\/model-override\.mjs check\s*$/m, 'no live step runs node .claude/model-override.mjs check');
});

// why: guards rule:ci-gate (the python CI template never runs the override check, so a refused override merges unseen)
test('the python CI template runs the override check as a live step', () => {
	const text = fs.readFileSync(path.resolve('project/_Templates/ci-python.yml'), 'utf8');
	assert.match(text, /^\s*(?:- )?run:\s*node \.claude\/model-override\.mjs check\s*$/m, 'no live step runs node .claude/model-override.mjs check');
});

// why: guards rule:agent-role-table (Effort Default = Medium and SPOF-05/SPOF-22 additive model-table.mjs and model-override.mjs exports)
test('U3 model-table.mjs and model-override.mjs: canonEffort, effortFaults, canonicalModelId, and resolvePool', async (t) => {
	assert.match(fs.readFileSync(path.resolve('user/kit-tools/model-table.mjs'), 'utf8'), /export function canonEffort/);
const U3_TABLE = path.resolve('user/kit-tools/model-table.mjs');
const U3_OVERRIDE = path.resolve('project/.claude/model-override.mjs');
const u3Load = async (file) => {
	assert.ok(fs.existsSync(file), `${file} is there`);
	const { pathToFileURL } = await import('node:url');
	return import(pathToFileURL(file).href);
};

// why: catches max or ultracode folded into high for a ceiling check (so an inflated effort hides as high), a ladder out of order, or the H21 normalizeEffort and rank pins moved by the new export (Effort Default = Medium G3, NG #127)
await t.test('U3 model-table.mjs canonEffort keeps the low..max ladder with max distinct, while normalizeEffort and rank stay as H21 pins them', async () => {
	const mt = await u3Load(U3_TABLE);
	assert.equal(typeof mt.canonEffort, 'function', 'model-table.mjs exports canonEffort');
	assert.deepEqual([...mt.LADDER], ['low', 'medium', 'high', 'xhigh', 'max'], 'LADDER runs low, medium, high, xhigh, max');
	for (const [raw, want] of [['low', 'low'], ['MEDIUM', 'medium'], [' high ', 'high'], ['xhigh', 'xhigh'], ['max', 'max'], ['ultracode', 'max'], ['bogus', null], ['', null], [undefined, null], ['none', null]]) {
		assert.equal(mt.canonEffort(raw), want, `canonEffort(${JSON.stringify(raw)})`);
	}
	assert.equal(mt.normalizeEffort('max'), 'high', 'normalizeEffort still reads max as high (H21)');
	assert.equal(mt.normalizeEffort('ultracode'), 'high', 'normalizeEffort still reads ultracode as high (H21)');
	assert.equal(mt.rank('grok-4.7', 'xhigh'), 3);
	assert.equal(mt.rank('grok-4.7', 'max'), 2, 'rank still folds max to high for grok-4.7 (H21)');
	assert.equal(mt.rank('grok-4.7'), 1);
});

// why: catches a role or step effort outside its class's allowed list (an orchestrator back on high, a scanner on high, a reviewer under high or on max) passing model-table.mjs check, or the exempt recall-gate, behaviour-gate and step6 steps flagged (Effort Default = Medium G1, G3)
await t.test('U3 model-table.mjs effortFaults holds each role effort to its effortPolicy class, keeps the exempt steps out, and finds no fault in the shipped kit.config.json', async () => {
	const mt = await u3Load(U3_TABLE);
	assert.equal(typeof mt.effortFaults, 'function', 'model-table.mjs exports effortFaults');
	assert.deepEqual(mt.effortFaults(REAL_CONFIG), [], 'the shipped kit.config.json has no effort fault');
	const policy = REAL_CONFIG.effortPolicy;
	assert.ok(policy && policy.roleClass, 'kit.config.json carries effortPolicy.roleClass');
	const withRole = (role, effort) => ({ ...REAL_CONFIG, roles: { ...REAL_CONFIG.roles, [role]: { ...REAL_CONFIG.roles[role], effort } } });
	const roleOf = (cls) => Object.keys(policy.roleClass).find((r) => policy.roleClass[r] === cls && REAL_CONFIG.roles[r]);
	const routine = roleOf('routine');
	const security = roleOf('security');
	const mechanical = roleOf('mechanical');
	for (const [role, effort] of [[routine, 'high'], [routine, 'xhigh'], [security, 'medium'], [security, 'max'], [security, 'ultracode'], [mechanical, 'high']]) {
		const faults = mt.effortFaults(withRole(role, effort));
		assert.ok(Array.isArray(faults) && faults.length >= 1, `${role} at ${effort} is a fault`);
		assert.ok(faults.some((f) => String(f).includes(role)), `the fault names ${role}: ${JSON.stringify(faults)}`);
	}
	for (const [role, effort] of [[routine, 'medium'], [security, 'high'], [security, 'xhigh'], [mechanical, 'low']]) {
		assert.deepEqual(mt.effortFaults(withRole(role, effort)), [], `${role} at ${effort} is allowed`);
	}
	for (const step of policy.classes.exempt.steps) {
		if (!REAL_CONFIG.steps || !REAL_CONFIG.steps[step]) continue;
		const cfg = { ...REAL_CONFIG, steps: { ...REAL_CONFIG.steps, [step]: { ...REAL_CONFIG.steps[step], effort: 'xhigh' } } };
		assert.deepEqual(mt.effortFaults(cfg), [], `the exempt step ${step} is never flagged`);
	}
});

// why: catches a dated, bracketed or provider-prefixed model id missing the catalog, so a live senior model drops out of the pool or a down one stays in it (SPOF-05 O09, PF6; SPOF-22 C08)
await t.test('U3 canonicalModelId strips the provider prefix and any order of -YYYYMMDD and [..] tags, and resolvePool in both model-table.mjs and model-override.mjs normalizes ids and drops down and quota-exhausted models', async () => {
	const mt = await u3Load(U3_TABLE);
	assert.equal(typeof mt.canonicalModelId, 'function', 'model-table.mjs exports canonicalModelId');
	for (const [raw, want] of [
		['claude-opus-5-5', 'claude-opus-5-5'],
		['anthropic/claude-opus-5-5[1m]-20261201', 'claude-opus-5-5'],
		['claude-opus-5-5-20261201[1m]', 'claude-opus-5-5'],
		['Claude-Opus-5-5[1m][beta]-20261201-20261202', 'claude-opus-5-5'],
		['models/gemini-4-carbon-20261130', 'gemini-4-carbon'],
	]) assert.equal(mt.canonicalModelId(raw), want, `canonicalModelId(${raw})`);
	const ov = await u3Load(U3_OVERRIDE);
	const caps = { providers: [
		{ models: ['anthropic/claude-opus-5-5[1m]-20261201', { id: 'claude-fable-5-2', status: 'quota_exhausted' }] },
		{ models: [{ id: 'gemini-4-carbon-20261201' }, { id: 'gemini-4-neon', status: 'down' }] },
		{ models: [{ id: 'gpt-5.4', status: 'down' }] },
	] };
	for (const [name, m] of [['model-table.mjs', mt], ['model-override.mjs', ov]]) {
		const pool = m.resolvePool(structuredClone(caps));
		const canon = (list) => list.map((id) => mt.canonicalModelId(id));
		assert.ok(canon(pool.byTier['tier-3']).includes('claude-opus-5-5'), `${name}: a dated, bracketed opus id lands in tier-3`);
		assert.ok(!canon(pool.byTier['tier-3']).includes('gemini-4-neon'), `${name}: a down model is dropped`);
		assert.ok(!canon(pool.byTier['tier-3']).includes('gpt-5.4'), `${name}: a down model is dropped`);
		assert.ok(canon(pool.byTier['tier-4']).includes('gemini-4-carbon'), `${name}: a dated tier-4 id lands in tier-4`);
		assert.ok(!canon(pool.byTier['tier-4']).includes('claude-fable-5-2'), `${name}: a quota-exhausted tier-4 model is dropped`);
		assert.deepEqual([...pool.activeFamilies].sort(), ['anthropic'], `${name}: openai is down, so it is not active`);
		assert.deepEqual([...pool.tier4Families].sort(), ['google'], `${name}: quota_exhausted is read against the tier-4 families only`);
		assert.deepEqual(pool.tier3ModelsByFamily, { anthropic: ['claude-opus-5-5'] }, `${name}: tier3ModelsByFamily holds canonical live ids`);
		assert.deepEqual(pool.tier4ModelsByFamily, { google: ['gemini-4-carbon'] }, `${name}: tier4ModelsByFamily holds canonical live ids`);
	}
	const quotaT3 = { providers: [{ models: [{ id: 'claude-opus-5-5', status: 'quota_exhausted' }, 'claude-fable-5-2'] }] };
	for (const [name, m] of [['model-table.mjs', mt], ['model-override.mjs', ov]]) {
		const pool = m.resolvePool(quotaT3);
		assert.ok(pool.byTier['tier-3'].map((id) => mt.canonicalModelId(id)).includes('claude-opus-5-5'), `${name}: quota_exhausted is a tier-4-only check, so a tier-3 model stays`);
		assert.deepEqual([...pool.tier4Families], ['anthropic'], `${name}: a live tier-4 model keeps its family`);
	}
});
});
