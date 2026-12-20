// E36 and K341 (build 24): one model table per step. kit.config.json names the model and effort of each step; the role
// files, script constants and frontmatter a step runs on must agree with it, and a never-drop step must stay on or above
// its floor. Model lines were set by hand per file, and nothing checked that. Usage: node model-table.mjs check [kitDir]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STEP_KEYS = new Set(['model', 'effort', 'enforcer', 'floor', 'stepUp', 'neverDrop']);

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

// Intake #147: central Capability-Tier Routing map. One map resolves fast/balanced/deep/breakthrough without scattering
// model versions across callers. Recall seats stay HOLD [A] for Sonnet/Haiku/Helium.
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

// Effort Default = Medium (NG #127): the full effort ladder for a ceiling check. normalizeEffort folds max and ultracode
// into high for a rank (H21); a ceiling check needs them apart, or an inflated effort would hide as high.
export const LADDER = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

// One effort read onto LADDER: case and spaces dropped, ultracode is max, anything else null.
export function canonEffort(effort) {
	if (effort === undefined || effort === null) return null;
	const e = String(effort).trim().toLowerCase();
	if (e === 'ultracode') return 'max';
	return LADDER.includes(e) ? e : null;
}

/**
 * The faults of each role (and each step a role runs) whose effort is outside its effortPolicy class's allowed list.
 * The exempt steps (recall-gate, behaviour-gate, step6) are never read.
 *
 * Args:
 *     config: the parsed kit.config.json
 *
 * Returns:
 *     A list of fault strings, each naming its role or step; [] with no effortPolicy
 */
export function effortFaults(config) {
	const policy = config?.effortPolicy;
	if (!policy || typeof policy !== 'object' || !policy.roleClass || !policy.classes) return [];
	const exempt = new Set(Array.isArray(policy.classes.exempt?.steps) ? policy.classes.exempt.steps : []);
	const faults = [];
	const check = (where, role, effort) => {
		const cls = Object.hasOwn(policy.roleClass, role) ? policy.roleClass[role] : null;
		if (!cls) return;
		const allowed = policy.classes[cls]?.allowed;
		if (!Array.isArray(allowed)) {
			faults.push(`${where}: class ${cls} has no allowed list`);
			return;
		}
		const e = canonEffort(effort);
		if (!e || !allowed.includes(e)) faults.push(`${where}: effort ${effort} is outside the ${cls} class (${allowed.join(', ')})`);
	};
	const roles = config.roles && typeof config.roles === 'object' ? config.roles : {};
	for (const [role, r] of Object.entries(roles)) if (r && typeof r === 'object') check(`role ${role}`, role, r.effort);
	const steps = config.steps && typeof config.steps === 'object' ? config.steps : {};
	for (const [name, s] of Object.entries(steps)) {
		if (exempt.has(name) || !s || typeof s.enforcer !== 'string' || !s.enforcer.startsWith('role:')) continue;
		check(`step ${name} (role ${s.enforcer.slice(5)})`, s.enforcer.slice(5), s.effort);
	}
	return faults;
}

// Proportional thinking (#53): the effort of a task follows its tier. T2 and T3 tasks always run at high. T0 and T1 run
// at medium, and drop to low only in stage2 with a measured (RULER) approval.
export const THINKING_TIERS = Object.freeze({
	T0: Object.freeze({ effort: 'medium', stage2: 'low', tasks: Object.freeze([]) }),
	T1: Object.freeze({ effort: 'medium', stage2: 'low', tasks: Object.freeze([]) }),
	T2: Object.freeze({ effort: 'high', tasks: Object.freeze(['arch-design', 'api-contract', 'migration', 'concurrency', 'perf-plan']) }),
	T3: Object.freeze({ effort: 'high', tasks: Object.freeze(['security-audit', 'adversarial-review', 'gate-lock', 'root-cause']) }),
});

/**
 * The effort a task runs at, and whether the model may run it there.
 *
 * Args:
 *     opts: { tier, task?, model, floor?, stage?, rulerApproved? }
 *
 * Returns:
 *     { allowed, effort, tier, requiresRuler, reason }; an unknown tier or model is not allowed
 */
export function routeThinkingTier({ tier, task, model, floor, stage, rulerApproved } = {}) {
	if (!Object.hasOwn(THINKING_TIERS, tier)) {
		return { allowed: false, effort: 'high', tier, requiresRuler: false, reason: `tier ${tier} is not one of ${Object.keys(THINKING_TIERS).join(', ')}` };
	}
	// A T2 or T3 task named under a lower tier keeps its own tier.
	const owner = Object.keys(THINKING_TIERS).find((t) => THINKING_TIERS[t].tasks.includes(task));
	const used = owner && owner > tier ? owner : tier;
	const row = THINKING_TIERS[used];
	const drop = stage === 'stage2' && row.stage2 !== undefined;
	const effort = drop && rulerApproved === true ? row.stage2 : row.effort;
	if (used === 'T3' && canonicalModelId(model) === 'gemini-helium') {
		return {
			allowed: false,
			effort,
			tier: used,
			requiresRuler: drop && rulerApproved !== true,
			reason: `model ${model} is a Tier-2 offload model and is disallowed on T3 tasks`,
		};
	}
	const allowed = floor === undefined ? rank(model, effort) > 0 : meetsFloor(model, floor, effort);
	return {
		allowed,
		effort,
		tier: used,
		requiresRuler: drop && rulerApproved !== true,
		reason: allowed ? '' : `model ${model} at ${effort} is below the floor ${floor ?? '(a known model)'}`,
	};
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

// The text of a file under the kit folder, or null when it cannot be read.
function readText(dir, rel) {
	try {
		return fs.readFileSync(path.join(dir, rel), 'utf8');
	} catch {
		return null;
	}
}

// The frontmatter of a file: its unindented `key: value` lines between the first two --- lines, and each key that
// appears twice at top level. An indented line is another key's value, never a field.
function frontmatter(text) {
	const lines = text.split(/\r?\n/);
	const fields = {};
	const dups = [];
	if (lines[0].trim() !== '---') return { fields, dups };
	const end = lines.indexOf('---', 1);
	for (const line of end < 0 ? [] : lines.slice(1, end)) {
		const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
		if (!m) continue;
		if (Object.hasOwn(fields, m[1])) dups.push(m[1]);
		fields[m[1]] = m[2].trim();
	}
	return { fields, dups };
}

// The code of a JS file with its comments and multiline/interpolated template spans blanked to spaces (line breaks and
// outer backtick markers kept), so a line inside them never reads as a top-level definition while single-line static
// backtick entries in const-list arrays stay intact.
function codeOnly(text) {
	const blank = (s) => s.replace(/[^\n]/g, ' ');
	let out = '';
	let i = 0;
	while (i < text.length) {
		const c = text[i];
		const d = text[i + 1];
		let end = i + 1;
		if (c === '/' && d === '/') {
			const e = text.indexOf('\n', i);
			end = e < 0 ? text.length : e;
			out += blank(text.slice(i, end));
		} else if (c === '/' && d === '*') {
			const e = text.indexOf('*/', i + 2);
			end = e < 0 ? text.length : e + 2;
			out += blank(text.slice(i, end));
		} else if (c === '`' || c === '"' || c === "'") {
			let j = i + 1;
			while (j < text.length && text[j] !== c && (c === '`' || text[j] !== '\n')) j += text[j] === '\\' ? 2 : 1;
			end = Math.min(j + 1, text.length);
			const slice = text.slice(i, end);
			if (c === '`' && (slice.includes('\n') || slice.includes('${'))) {
				const closed = slice.length > 1 && slice.endsWith('`');
				const inner = slice.slice(1, closed ? -1 : slice.length);
				out += '`' + blank(inner) + (closed ? '`' : '');
			} else {
				out += slice;
			}
		} else {
			out += c;
		}
		i = end;
	}
	return out;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Extract the static string entries of a `const <name> = [...]` declaration in codeOnly output, or return { fault }.
function parseConstList(codeStr, constName) {
	const lines = codeStr.split(/\r?\n/);
	const defRe = new RegExp(`^(export )?const ${esc(constName)}(?![\\w$])`);
	let lineIdx = -1;
	let defCount = 0;
	for (let k = 0; k < lines.length; k++) {
		if (defRe.test(lines[k])) {
			if (lineIdx < 0) lineIdx = k;
			defCount++;
		}
	}
	if (defCount === 0) return { fault: `has no const ${constName}` };
	if (defCount > 1) return { fault: `defines const ${constName} ${defCount} times` };
	const tail = lines.slice(lineIdx).join('\n');
	const head = new RegExp(`^(?:export )?const ${esc(constName)}\\s*=\\s*\\[`).exec(tail);
	if (!head) return { fault: `const ${constName} is not a static array literal` };
	let i = head[0].length;
	let depth = 1;
	let quote = '';
	while (i < tail.length && depth > 0) {
		const ch = tail[i];
		if (quote) {
			if (ch === '\\') i++;
			else if (ch === quote) quote = '';
		} else if (ch === "'" || ch === '"' || ch === '`') {
			quote = ch;
		} else if (ch === '[') {
			depth++;
		} else if (ch === ']') {
			depth--;
			if (depth === 0) break;
		}
		i++;
	}
	if (depth !== 0) return { fault: `const ${constName} array literal does not close` };
	const after = tail.slice(i + 1).split('\n')[0].trim();
	if (after && !after.startsWith(';')) return { fault: `const ${constName} has trailing tokens after ]` };
	const inside = tail.slice(head[0].length, i);
	if (!inside.trim()) return { fault: `const ${constName} is empty` };
	const rawItems = [];
	let cur = '';
	let nest = 0;
	quote = '';
	for (let k = 0; k < inside.length; k++) {
		const ch = inside[k];
		if (quote) {
			cur += ch;
			if (ch === '\\' && k + 1 < inside.length) { cur += inside[++k]; continue; }
			if (ch === quote) quote = '';
		} else if (ch === "'" || ch === '"' || ch === '`') {
			quote = ch;
			cur += ch;
		} else if (ch === '(' || ch === '[' || ch === '{') {
			nest++;
			cur += ch;
		} else if (ch === ')' || ch === ']' || ch === '}') {
			nest--;
			cur += ch;
		} else if (ch === ',' && nest === 0) {
			rawItems.push(cur.trim());
			cur = '';
		} else {
			cur += ch;
		}
	}
	const last = cur.trim();
	if (last !== '') rawItems.push(last);
	if (!rawItems.length) return { fault: `const ${constName} is empty` };
	const items = [];
	for (const raw of rawItems) {
		const sm = /^(['"`])((?:\\.|(?!\1)[^\\\n])*)\1$/.exec(raw);
		if (!sm || raw.includes('${') || !sm[2].trim()) {
			return { fault: `const ${constName} contains non-static or unreadable entry ${raw || '(empty)'}` };
		}
		items.push(sm[2]);
	}
	return { items };
}

// The faults of a kit's table: one string per fault, each naming its step, role, file or constant. Never throws on a
// missing file; a missing file is a fault.
export function tableFaults(config, dir) {
	const steps = config?.steps && typeof config.steps === 'object' ? config.steps : null;
	const roles = config?.roles && typeof config.roles === 'object' ? config.roles : {};
	if (!steps) return ['kit.config.json has no steps object'];
	const faults = [];
	const used = new Set();
	// The models a step or role runs on are measured and none is retiring (kit.config.json "models"). A kit with no
	// models object says nothing, as session start does. A measured list that is no list of model ids is a fault.
	const models = config.models && typeof config.models === 'object' && !Array.isArray(config.models) ? config.models : null;
	const measured = models && Array.isArray(models.measured) ? models.measured : null;
	const retiring = models && Array.isArray(models.retiring) ? models.retiring : [];
	if (models && !measured) faults.push('models.measured is not a list of model ids');
	if (measured) {
		for (const m of measured) if (typeof m !== 'string' || rank(m) === 0) faults.push(`models.measured names ${JSON.stringify(m)}, which is no known model family`);
	}
	if (models && Object.hasOwn(models, 'offload')) {
		if (!Array.isArray(models.offload)) {
			faults.push('models.offload is not a list of model ids');
		} else {
			const retiringCanon = new Set(retiring.filter((x) => typeof x === 'string').map((x) => canonicalModelId(x)));
			for (const m of models.offload) {
				const id = typeof m === 'string' ? canonicalModelId(m) : '';
				const entry = id && Object.hasOwn(MODEL_CATALOG, id) ? MODEL_CATALOG[id] : null;
				if (!entry || entry.rank !== 2) faults.push(`models.offload names ${JSON.stringify(m)}, which is not a known rank-2 model id`);
				else if (retiring.includes(m) || retiringCanon.has(id)) faults.push(`models.offload names ${JSON.stringify(m)}, which is retiring in models.retiring`);
			}
		}
	}
	if (Object.hasOwn(config, 'capabilityTiers')) {
		const ct = config.capabilityTiers;
		if (!ct || typeof ct !== 'object' || Array.isArray(ct)) {
			faults.push('capabilityTiers is not an object');
		} else {
			if (!ct.fast || ct.fast.recallHold !== 'HOLD [A]') {
				faults.push('capabilityTiers.fast.recallHold must be HOLD [A]');
			}
			for (const tierName of ['deep', 'breakthrough']) {
				const t = ct[tierName];
				if (t && (canonicalModelId(t.default) === 'gemini-helium' || (Array.isArray(t.models) && t.models.some((m) => canonicalModelId(m) === 'gemini-helium')))) {
					faults.push(`capabilityTiers.${tierName} must not include gemini-helium`);
				}
			}
			if (canonJson(ct) !== canonJson(CAPABILITY_TIERS)) {
				faults.push('capabilityTiers differs from model-table.mjs CAPABILITY_TIERS');
			}
		}
	}
	const modelFault = (where, model) => {
		if (!measured) return;
		if (retiring.includes(model)) faults.push(where(`model ${model} is retiring in models.retiring`));
		else if (!measured.includes(model)) faults.push(where(`model ${model} is not in models.measured`));
	};

	// A role file (or a file step): its model and effort, its duplicate keys, and the role's access lists when given.
	const checkFile = (where, rel, s, access, role) => {
		const text = readText(dir, rel);
		if (text === null) {
			faults.push(where(`file ${rel} is missing`));
			return;
		}
		const { fields, dups } = frontmatter(text);
		for (const k of dups) faults.push(where(`${rel} has two top-level ${k} lines`));
		if (fields.model !== s.model) faults.push(where(`${rel} model ${fields.model} differs from ${s.model}`));
		if (fields.effort !== s.effort) faults.push(where(`${rel} effort ${fields.effort} differs from ${s.effort}`));
		if (!access) return;
		if (Array.isArray(access.tools) && fields.tools !== access.tools.join(', ')) {
			faults.push(where(`${rel} tools ${fields.tools ?? 'none'} differs from roles.${role}.tools`));
		}
		if (Array.isArray(access.denied)) {
			if (access.denied.length && fields.disallowedTools !== access.denied.join(', ')) {
				faults.push(where(`${rel} disallowedTools ${fields.disallowedTools ?? 'none'} differs from roles.${role}.denied`));
			}
			if (!access.denied.length && fields.disallowedTools !== undefined) {
				faults.push(where(`${rel} has a disallowedTools line but roles.${role}.denied is empty`));
			}
		}
		if (Array.isArray(access.rules)) {
			const want = access.rules.length ? `${role}-rules` : undefined;
			if (fields.skills !== want) faults.push(where(`${rel} skills ${fields.skills ?? 'none'} differs from roles.${role}.rules`));
		}
	};

	for (const [name, s] of Object.entries(steps)) {
		const where = (msg) => `step ${name}: ${msg}`;
		if (!s || typeof s !== 'object' || Array.isArray(s)) {
			faults.push(where('the step is not an object'));
			continue;
		}
		for (const k of Object.keys(s)) {
			if (!STEP_KEYS.has(k)) faults.push(where(`key ${k} is not one of ${[...STEP_KEYS].join(', ')}`));
		}
		if (!nonEmpty(s.model)) faults.push(where('model key missing'));
		if (!nonEmpty(s.effort)) faults.push(where('effort key missing'));
		const isScript = typeof s.enforcer === 'string' && s.enforcer.startsWith('script:');
		// A script step's "none" names no model; every other model a step names must be measured.
		if (nonEmpty(s.model) && !(isScript && s.model === 'none')) modelFault(where, s.model);
		if (!nonEmpty(s.enforcer)) {
			faults.push(where('enforcer key missing'));
		} else {
			const colon = s.enforcer.indexOf(':');
			const kind = colon < 0 ? s.enforcer : s.enforcer.slice(0, colon);
			const arg = colon < 0 ? '' : s.enforcer.slice(colon + 1);
			if (kind === 'role') {
				used.add(arg);
				const r = Object.hasOwn(roles, arg) ? roles[arg] : null;
				if (!r || typeof r !== 'object') {
					faults.push(where(`role "${arg}" is not in roles`));
				} else {
					if (r.model !== s.model) faults.push(where(`model ${s.model} differs from roles.${arg}.model ${r.model}`));
					if (r.effort !== s.effort) faults.push(where(`effort ${s.effort} differs from roles.${arg}.effort ${r.effort}`));
					for (const key of ['tools', 'denied', 'rules']) {
						if (!Array.isArray(r[key])) faults.push(where(`roles.${arg} has no ${key} list`));
					}
				}
				checkFile(where, `user/agents/${arg}.md`, s, r && typeof r === 'object' ? r : null, arg);
			} else if (kind === 'file') {
				checkFile(where, arg, s, null, '');
			} else if (kind === 'const' || kind === 'const-list') {
				const hash = arg.indexOf('#');
				const rel = hash < 0 ? arg : arg.slice(0, hash);
				const constName = hash < 0 ? '' : arg.slice(hash + 1);
				const text = readText(dir, rel);
				if (text === null) {
					faults.push(where(`file ${rel} is missing`));
				} else if (!constName) {
					faults.push(where(`enforcer "${s.enforcer}" names no constant after #`));
				} else if (kind === 'const') {
					// Real top-level lines only: comments and multiline/interpolated template spans are blanked first.
					const code = codeOnly(text).split(/\r?\n/);
					const defs = code.filter((l) => new RegExp(`^(export )?const ${esc(constName)}(?![\\w$])`).test(l));
					const ok = [`const ${constName} = '${s.model}';`, `export const ${constName} = '${s.model}';`];
					if (defs.length > 1) faults.push(where(`${rel} defines const ${constName} ${defs.length} times`));
					else if (!code.some((l) => ok.includes(l))) faults.push(where(`${rel} has no const ${constName} = '${s.model}'`));
				} else {
					const parsed = parseConstList(codeOnly(text), constName);
					if (parsed.fault) {
						faults.push(where(`${rel} ${parsed.fault}`));
					} else {
						for (const m of parsed.items) {
							if (measured && retiring.includes(m)) faults.push(where(`${rel} ${constName} lists retiring model ${m}`));
							else if (measured && !measured.includes(m)) faults.push(where(`${rel} ${constName} lists unmeasured model ${m}`));
							if (rank(m) === 0) faults.push(where(`${rel} ${constName} lists unknown model ${m}`));
							else if (s.floor !== undefined && !meetsFloor(m, s.floor)) faults.push(where(`${rel} ${constName} lists ${m}, below never-drop floor ${s.floor}`));
						}
					}
				}
			} else if (kind === 'script') {
				if (readText(dir, arg) === null) faults.push(where(`script ${arg} is missing`));
			} else if (kind === 'lead' || kind === 'settings') {
				if (colon >= 0) faults.push(where(`enforcer "${s.enforcer}": ${kind} takes no argument`));
			} else {
				faults.push(where(`enforcer "${s.enforcer}" is not a known form`));
			}
		}

		if (s.floor !== undefined) {
			if (isScript) faults.push(where('never-drop floor on a script step the check cannot read'));
			else if (!meetsFloor(s.model, s.floor, s.effort)) faults.push(where(`never-drop floor ${s.floor} is not met by model ${s.model}`));
		}
		if (s.neverDrop !== undefined && s.neverDrop !== true) {
			faults.push(where(`never-drop flag must be true or absent, not ${JSON.stringify(s.neverDrop)}`));
		} else if (s.neverDrop === true && s.floor === undefined && !isScript) {
			faults.push(where('never-drop flag on a model step needs a floor'));
		}
		if (s.stepUp !== undefined && rank(s.stepUp) !== rank(s.model) + 1) {
			faults.push(where(`stepUp ${s.stepUp} is not one rank above model ${s.model}`));
		}
	}

	for (const role of Object.keys(roles)) {
		if (!used.has(role)) faults.push(`role ${role}: no step runs it`);
		if (roles[role] && typeof roles[role] === 'object') modelFault((msg) => `role ${role}: ${msg}`, roles[role].model);
	}
	// A role file the config does not describe widens access with no row to check it against. A kit with no agents
	// folder has no role files to check.
	let agentFiles = [];
	try {
		agentFiles = fs.readdirSync(path.join(dir, 'user/agents')).filter((f) => f.endsWith('.md'));
	} catch {
		agentFiles = [];
	}
	for (const f of agentFiles) {
		if (!Object.hasOwn(roles, f.slice(0, -3))) faults.push(`user/agents/${f} has no roles entry in kit.config.json`);
	}
	return faults;
}

// The rules skill of each role that names rules: the role file's skills line names user/skills/<role>-rules, so that
// folder's SKILL.md must exist. The check command runs this beside tableFaults, since a table alone does not name the
// skills folder.
export function skillFaults(config, dir) {
	const roles = config?.roles && typeof config.roles === 'object' ? config.roles : {};
	const faults = [];
	for (const [role, r] of Object.entries(roles)) {
		if (!r || !Array.isArray(r.rules) || r.rules.length === 0) continue;
		const rel = `user/skills/${role}-rules/SKILL.md`;
		if (readText(dir, rel) === null) faults.push(`role ${role}: the rules skill file ${rel} is missing`);
	}
	return faults;
}

function canonJson(v) {
	if (v === null || typeof v !== 'object') return JSON.stringify(v);
	if (Array.isArray(v)) return `[${v.map(canonJson).join(',')}]`;
	return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
}

function nonEmpty(v) {
	return typeof v === 'string' && v.trim() !== '';
}

// The check command: exit 0 for a sound table, 1 with each fault on stderr, 2 when the config cannot be read.
function main(argv) {
	const [cmd, dirArg] = argv;
	if (cmd !== 'check') {
		console.error('Usage: node model-table.mjs check [kitDir]');
		return 2;
	}
	const dir = path.resolve(dirArg ?? '.');
	const file = path.join(dir, 'kit.config.json');
	let config;
	try {
		config = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (e) {
		console.error(`Cannot read ${file}: ${e.message}`);
		return 2;
	}
	if (!config || typeof config !== 'object') {
		console.error(`Cannot read ${file}: not a JSON object`);
		return 2;
	}
	const faults = [...tableFaults(config, dir), ...effortFaults(config), ...skillFaults(config, dir)];
	if (faults.length) {
		for (const f of faults) console.error(f);
		return 1;
	}
	console.log(`model table ok: ${Object.keys(config.steps ?? {}).length} steps, ${Object.keys(config.roles ?? {}).length} roles`);
	return 0;
}

// Run as the script, by its real path: a junction or symlink to this file still runs the check.
function isMain() {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}
if (isMain()) process.exitCode = main(process.argv.slice(2));
