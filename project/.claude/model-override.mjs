// K341 (build 24): a project may override a step's model in .kit/models.json. An override is refused when it names a
// model below the step's floor, or changes a never-drop step. The kit's install runs the same rule before it writes
// anything (scripts/kit.mjs), and this installed copy is what the project's CI runs: node .claude/model-override.mjs check
// Exit 0: clean, or no .kit/models.json. 1: a step breaks its floor or never-drop row (each named). 2: the override
// or model-floors.json cannot be read or is the wrong shape (named). The floors come from model-floors.json, which install
// writes beside this file from the kit's step table.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const MODEL_CATALOG = {
	'claude-fable-5-2': { id: 'claude-fable-5-2', family: 'anthropic', rank: 4, tier: 'tier-4', advisoryOnly: true, autoAssign: false, modalities: { vision: true, video: false } },
	'gemini-pro-orchestrator': { id: 'gemini-pro-orchestrator', family: 'google', rank: 4, tier: 'tier-4', advisoryOnly: true, autoAssign: false, modalities: { vision: true, video: true } },
	'gemini-4-carbon': { id: 'gemini-4-carbon', family: 'google', rank: 4, tier: 'tier-4', advisoryOnly: true, autoAssign: false, modalities: { vision: true, video: true } },
	'claude-opus-5-5': { id: 'claude-opus-5-5', family: 'anthropic', rank: 3, tier: 'tier-3', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'gemini-4-neon': { id: 'gemini-4-neon', family: 'google', rank: 3, tier: 'tier-3', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: true } },
	'gemini-pro-orchestrator-neon': { id: 'gemini-pro-orchestrator-neon', family: 'google', rank: 3, tier: 'tier-3', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: true } },
	'gemini-4-argon': { id: 'gemini-4-argon', family: 'google', rank: 3, tier: 'tier-3', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: true } },
	'gemini-pro-orchestrator-argon': { id: 'gemini-pro-orchestrator-argon', family: 'google', rank: 3, tier: 'tier-3', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: true } },
	'grok-4.7': { id: 'grok-4.7', family: 'xai', rank: 3, tier: 'tier-3', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'gpt-5.4': { id: 'gpt-5.4', family: 'openai', rank: 3, tier: 'tier-3', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'claude-sonnet-5-5': { id: 'claude-sonnet-5-5', family: 'anthropic', rank: 2, tier: 'tier-2', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'gemini-4-hydrogen': { id: 'gemini-4-hydrogen', family: 'google', rank: 2, tier: 'tier-2', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: true } },
	'gemini-helium': { id: 'gemini-helium', family: 'google', rank: 2, tier: 'tier-2', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: true } },
	'grok-4.6': { id: 'grok-4.6', family: 'xai', rank: 2, tier: 'tier-2', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'gpt-5.4-mini': { id: 'gpt-5.4-mini', family: 'openai', rank: 2, tier: 'tier-2', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'claude-haiku-5-5': { id: 'claude-haiku-5-5', family: 'anthropic', rank: 1, tier: 'tier-1', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'gemini-3.8-flash': { id: 'gemini-3.8-flash', family: 'google', rank: 1, tier: 'tier-1', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: true } },
	'grok-4.5': { id: 'grok-4.5', family: 'xai', rank: 1, tier: 'tier-1', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'grok-4.7-build-fast': { id: 'grok-4.7-build-fast', family: 'xai', rank: 1, tier: 'tier-1', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
	'codex-mini': { id: 'codex-mini', family: 'openai', rank: 1, tier: 'tier-1', advisoryOnly: false, autoAssign: true, modalities: { vision: true, video: false } },
};

const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

// Intake #147: central Capability-Tier Routing map (kept in exact parity with user/kit-tools/model-table.mjs).
export const CAPABILITY_TIERS = Object.freeze({
	fast: Object.freeze({
		default: 'claude-haiku-5-5',
		postAnchor: 'claude-sonnet-5-5',
		offload: Object.freeze(['gemini-helium', 'gemini-4-hydrogen']),
		recallHold: 'HOLD [A]',
		models: Object.freeze(['claude-haiku-5-5', 'claude-sonnet-5-5', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'grok-4.6', 'gpt-5.4-mini']),
	}),
	balanced: Object.freeze({
		default: 'gemini-4-neon',
		models: Object.freeze(['gemini-4-neon', 'gemini-pro-orchestrator-neon', 'claude-sonnet-5-5', 'gpt-5.4']),
	}),
	deep: Object.freeze({
		default: 'claude-opus-5-5',
		tier0: true,
		models: Object.freeze(['claude-opus-5-5', 'grok-4.7', 'gpt-5.4', 'gemini-4-argon', 'gemini-pro-orchestrator-argon']),
	}),
	breakthrough: Object.freeze({
		default: 'claude-fable-5-2',
		advisoryOnly: true,
		models: Object.freeze(['claude-fable-5-2', 'gemini-4-carbon', 'gemini-pro-orchestrator']),
	}),
});

export function resolveCapabilityTier(tier) {
	const key = String(tier ?? '').trim().toLowerCase();
	return Object.hasOwn(CAPABILITY_TIERS, key) ? CAPABILITY_TIERS[key] : null;
}

function stripProvider(model) {
	const m = String(model ?? '').trim().toLowerCase();
	const slash = m.lastIndexOf('/');
	return slash >= 0 ? m.slice(slash + 1) : m;
}

// Normalize provider effort flags and sentinel values into canonical effort levels or null.
export function normalizeEffort(effort, _model) {
	if (effort === undefined || effort === null) return null;
	const e = String(effort).trim().toLowerCase();
	if (!e || e === 'fixed' || e === '-' || e === 'none') return null;
	if (e === 'max' || e === 'ultracode') return 'high';
	return VALID_EFFORTS.has(e) ? e : null;
}

// A model id read whole: its provider prefix, a [context] suffix and a -YYYYMMDD date dropped. Only an exact catalog
// key or an older Claude id (LEGACY_CLAUDE) is known; a substring never is, so cheap-fable or gpt-opus is no model.
function normalizeId(model) {
	return canonicalModelId(model);
}
const LEGACY_CLAUDE = /^(?:claude-)?(fable|opus|sonnet|haiku)(?:-\d+(?:[.-]\d+)*)?$/;
const LEGACY_RANK = { fable: 4, opus: 3, sonnet: 2, haiku: 1 };

// Map a model id (including provider-hosted prefixes) to its underlying model family; null for an unknown id.
export function modelFamilyOf(model) {
	const id = normalizeId(model);
	if (!id || id === 'none') return null;
	if (Object.hasOwn(MODEL_CATALOG, id)) return MODEL_CATALOG[id].family;
	if (LEGACY_CLAUDE.test(id)) return 'anthropic';
	return null;
}

// Return true only when both models resolve to distinct known families.
export function isCrossFamily(a, b) {
	const fa = modelFamilyOf(a);
	const fb = modelFamilyOf(b);
	return Boolean(fa && fb && fa !== fb);
}

// Strip trailing numeric version segments so line-based floor comparisons match within a model line.
export function modelLineOf(model) {
	const m = String(model ?? '').trim().toLowerCase();
	return m.replace(/-\d+(?:[-.]\d+)*$/, '');
}

// The rank of a model at an optional effort level: 4 advisory, 3 senior, 2 step-up, 1 worker, 0 unknown. Two models
// earn their seat only at an effort: grok-4.7 is senior at xhigh and gemini-4-hydrogen a step-up from medium; with no
// effort, or one the table cannot read, each is a worker, never the higher seat.
export function rank(model, effort) {
	const id = normalizeId(model);
	if (!id || id === 'none') return 0;
	const eff = normalizeEffort(effort, id);
	if (id === 'grok-4.7') {
		if (eff === 'xhigh') return 3;
		if (eff === 'medium' || eff === 'high') return 2;
		return 1;
	}
	if (id === 'gemini-4-hydrogen') {
		if (eff === 'medium' || eff === 'high' || eff === 'xhigh') return 2;
		return 1;
	}
	if (Object.hasOwn(MODEL_CATALOG, id)) return MODEL_CATALOG[id].rank;
	const legacy = LEGACY_CLAUDE.exec(id);
	return legacy ? LEGACY_RANK[legacy[1]] : 0;
}

// The generation of a model id: the numbers after its family, e.g. claude-opus-5-4 -> [5, 4].
function generation(model) {
	const m = /-(\d+(?:[.-]\d+)*)$/.exec(normalizeId(model));
	return m ? m[1].split(/[.-]/).map(Number) : [];
}

// A model meets a floor when its family ranks higher, or it ranks equal across families, or within the same family its
// generation is at least as high, part by part. A floor that names no known family is never met. The model is ranked
// at the effort it runs at; a floor is its catalog seat.
export function meetsFloor(model, floor, effort) {
	const floorId = normalizeId(floor);
	const rf = Object.hasOwn(MODEL_CATALOG, floorId) ? MODEL_CATALOG[floorId].rank : rank(floor);
	const rm = rank(model, effort);
	if (rf === 0 || rm === 0) return false;
	if (rm !== rf) return rm > rf;
	if (isCrossFamily(model, floor)) return true;
	const a = generation(model);
	const b = generation(floor);
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		if (x !== y) return x > y;
	}
	return true;
}

// A model id with its provider prefix dropped and every trailing -YYYYMMDD and [..] tag stripped, in any order, so a
// dated or bracketed id finds its catalog row (SPOF-05 O09, SPOF-22 C08).
export function canonicalModelId(model) {
	let id = stripProvider(model);
	for (let prev = ''; prev !== id;) {
		prev = id;
		id = id.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
	}
	return id;
}

const POOL_EXCLUDED_TIER2 = new Set(['gemini-4-argon', 'gemini-pro-orchestrator-argon', 'gemini-4-carbon']);
const POOL_EXCLUDED_TIER1 = new Set(['grok-4.7-build-fast']);

// Partition active provider capabilities into auto-dispatch pools and family availability flags without mutating inputs.
// A model whose status is down is dropped; quota_exhausted drops a tier-4 model only (a tier-3 one still runs). The
// tier-3 and tier-4 live ids per family are canonical, for the senior ladder (SPOF-05) to read.
export function resolvePool(caps) {
	const providers = Array.isArray(caps) ? caps : (Array.isArray(caps?.providers) ? caps.providers : []);
	const byTier = { 'tier-4': [], 'tier-3': [], 'tier-2': [], 'tier-1': [] };
	const seenTier = { 'tier-4': new Set(), 'tier-3': new Set(), 'tier-2': new Set(), 'tier-1': new Set() };
	const families = new Set();
	const t4Families = new Set();
	const tier3ModelsByFamily = {};
	const tier4ModelsByFamily = {};
	const addTo = (map, fam, id) => {
		if (!Object.hasOwn(map, fam)) map[fam] = [];
		if (!map[fam].includes(id)) map[fam].push(id);
	};
	for (const p of providers) {
		if (!p || p.enabled === false || p.canRunChildTask === false) continue;
		const models = Array.isArray(p.models) ? p.models : [];
		for (const item of models) {
			const raw = typeof item === 'string' ? item : (item?.id ?? item?.model ?? item?.name ?? '');
			if (!raw || typeof raw !== 'string') continue;
			const status = item && typeof item === 'object' && typeof item.status === 'string' ? item.status.trim().toLowerCase() : 'up';
			if (status === 'down') continue;
			const id = canonicalModelId(raw);
			const entry = Object.hasOwn(MODEL_CATALOG, id) ? MODEL_CATALOG[id] : null;
			if (!entry) continue;
			if (entry.tier === 'tier-4' || entry.advisoryOnly) {
				if (status === 'quota_exhausted') continue;
				t4Families.add(entry.family);
				addTo(tier4ModelsByFamily, entry.family, id);
				if (!seenTier['tier-4'].has(raw)) { seenTier['tier-4'].add(raw); byTier['tier-4'].push(raw); }
				continue;
			}
			if (entry.tier === 'tier-2' && POOL_EXCLUDED_TIER2.has(id)) continue;
			if (entry.tier === 'tier-1' && POOL_EXCLUDED_TIER1.has(id)) continue;
			families.add(entry.family);
			if (entry.tier === 'tier-3') addTo(tier3ModelsByFamily, entry.family, id);
			if (!seenTier[entry.tier].has(raw)) { seenTier[entry.tier].add(raw); byTier[entry.tier].push(raw); }
		}
	}
	const activeFamilies = [...families].sort();
	const crossFamilyAvailable = activeFamilies.length >= 2;
	const singleFamilyNotice = activeFamilies.length === 1
		? `Single active model family (${activeFamilies[0]}): cross-family review and full deliberation are unavailable.`
		: null;
	const degradedDeliberation = activeFamilies.length <= 2;
	const tier4Families = [...t4Families].sort();
	return { byTier, activeFamilies, crossFamilyAvailable, singleFamilyNotice, degradedDeliberation, tier4Families, tier3ModelsByFamily, tier4ModelsByFamily };
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The steps of an override file, or a throw naming models.json when the text is not { "steps": { "<step>": { "model": "<id>" } } }.
function parseOverride(text) {
  const bad = (why) => new Error(`models.json is not usable: ${why}. Its shape is {"steps":{"<step>":{"model":"<id>"}}}.`);
  let data;
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (e) {
    throw bad(`it does not parse (${e.message})`);
  }
  if (!isObject(data) || !isObject(data.steps)) throw bad('it needs a steps object');
  for (const [name, row] of Object.entries(data.steps)) {
    if (!isObject(row) || typeof row.model !== 'string' || !row.model.trim()) throw bad(`step ${name} needs a model string`);
    // An optional effort is the level the model runs at, which sets its rank against the floor.
    if (row.effort !== undefined && typeof row.effort !== 'string') throw bad(`step ${name} effort must be a string`);
  }
  return data.steps;
}

// The floors file install wrote: { "steps": { "<step>": { model, floor?, neverDrop? } } }, read only when an override exists.
function readFloors() {
  const file = path.join(HERE, 'model-floors.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`model-floors.json cannot be read: ${e.message}. Run install project again.`);
  }
  if (!isObject(data) || !isObject(data.steps)) throw new Error('model-floors.json is not usable: it needs a steps object. Run install project again.');
  return data.steps;
}

const TIER2_OFFLOAD_EXEMPT_STEPS = new Set([
  'reviewer', 'checker', 'recall-gate', 'behaviour-gate', 'sweep-lens', 'lead', 'scorers', 'closeout', 'orchestrator',
]);

// One fault per step: a never-drop step may not change model, a Tier-2 offload model may not run on exempt steps, and a floored step may not drop below its floor.
function overrideFaults(steps, floors) {
  const faults = [];
  for (const [name, row] of Object.entries(steps)) {
    if (TIER2_OFFLOAD_EXEMPT_STEPS.has(name) && canonicalModelId(row.model) === 'gemini-helium') {
      faults.push(`step ${name} is Tier-2-offload-exempt: an override to ${row.model} is refused`);
    }
    const f = Object.hasOwn(floors, name) ? floors[name] : null;
    if (!f) continue;
    if (f.neverDrop === true && row.model !== f.model) faults.push(`step ${name} is never-drop (${f.model}): an override to ${row.model} is refused`);
    if (f.floor !== undefined && !meetsFloor(row.model, f.floor, row.effort)) faults.push(`step ${name}: model ${row.model} is below its floor ${f.floor}`);
  }
  return faults;
}

// The check: exit 0 clean or no override file, 1 with each fault on stderr, 2 when a file cannot be read or is the wrong shape.
function main(argv) {
  if (argv.length !== 1 || argv[0] !== 'check') {
    console.error('Usage: node .claude/model-override.mjs check');
    return 2;
  }
  const projectDir = path.resolve(HERE, '..');
  const file = path.join(projectDir, '.kit', 'models.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      console.log('model override: no .kit/models.json, nothing to check');
      return 0;
    }
    console.error(`models.json cannot be read: ${e.message}`);
    return 2;
  }
  let steps;
  let floors;
  try {
    steps = parseOverride(text);
    floors = readFloors();
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  const faults = overrideFaults(steps, floors);
  if (faults.length) {
    for (const f of faults) console.error(f);
    return 1;
  }
  console.log(`model override ok: ${Object.keys(steps).length} step(s) checked`);
  return 0;
}

// Run as the script, by its real path, so importing this twin module never triggers CLI output or exit codes.
function isMain() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isMain()) process.exitCode = main(process.argv.slice(2));
