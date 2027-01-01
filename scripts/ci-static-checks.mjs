#!/usr/bin/env node
// V273-CRIT-SLATE U1: Base-copy CI static checks (esm-link-check, fixture-dep-check, workflow manifest parity).
// Zero npm deps, pure Node.js ESM, pure ASCII.
//
// Usage:
//   node scripts/ci-static-checks.mjs [<root>] [--root <dir>] [--base <ref>] [--base-manifest <file>]
//                                     [--added <csv>] [--no-mirrors] [--json]
// Exit: 0 clean, 1 finding(s), 2 usage or unreadable inputs.
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mask } from './spawn-check.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.t3', 'results', 'visuals', 'build-dashboard-spec']);
const SAFE_CWD = path.dirname(process.execPath);
const WORKFLOW_SCRIPT_RE = /\b((?:scripts|user\/kit-tools|project\/\.claude)\/[A-Za-z0-9._/-]+\.(?:mjs|cjs))\b/g;

// Read the string literal starting at src[quoteIdx] (single or double quote).
function readQuotedLiteral(src, quoteIdx) {
	const q = src[quoteIdx];
	if (q !== '\'' && q !== '"') return null;
	let out = '';
	for (let i = quoteIdx + 1; i < src.length; i += 1) {
		const c = src[i];
		if (c === '\\' && i + 1 < src.length) {
			out += src[i + 1];
			i += 1;
			continue;
		}
		if (c === q) return out;
		if (c === '\n') return null;
		out += c;
	}
	return null;
}

// Extract top-level property keys from an object literal starting at masked[openBrace] === '{'.
function extractObjectLiteralKeys(masked, openBrace) {
	const keys = new Set();
	if (masked[openBrace] !== '{') return keys;
	let depth = 0;
	let expectKey = true;
	let i = openBrace;
	while (i < masked.length) {
		const c = masked[i];
		if (c === '{' || c === '[' || c === '(') {
			depth += 1;
			if (depth === 1) expectKey = true;
			i += 1;
			continue;
		}
		if (c === '}' || c === ']' || c === ')') {
			depth -= 1;
			if (depth === 0) break;
			i += 1;
			continue;
		}
		if (depth === 1) {
			if (c === ',') {
				expectKey = true;
				i += 1;
				continue;
			}
			if (expectKey && !/\s/.test(c)) {
				const tail = masked.slice(i);
				const kw = /^(?:async\s+|get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*(?:[:,(}]|$)/.exec(tail);
				if (kw) {
					keys.add(kw[1]);
					i += kw[0].length - 1;
					expectKey = false;
					continue;
				}
				expectKey = false;
			}
		}
		i += 1;
	}
	return keys;
}

/**
 * Parse ESM named exports and CJS exports from a JS/MJS/CJS source string.
 */
export function parseExportsOfModule(src) {
	const masked = mask(String(src || ''));
	const names = new Set();

	// ESM named exports: export [async] const|let|var|function|class NAME
	for (const m of masked.matchAll(/\bexport\s+(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/g)) {
		names.add(m[1]);
	}

	// ESM destructured exports: export const { a, b: c } = ...
	for (const m of masked.matchAll(/\bexport\s+(?:const|let|var)\s*\{([^}]+)\}\s*=/g)) {
		for (const part of m[1].split(',')) {
			const cleaned = part.trim();
			if (!cleaned) continue;
			const colonParts = cleaned.split(':');
			const rhs = (colonParts.length > 1 ? colonParts[1] : colonParts[0]).split('=')[0].trim();
			if (/^[A-Za-z_$][\w$]*$/.test(rhs)) names.add(rhs);
		}
	}

	// ESM export { a, b as c } [from './...']
	for (const m of masked.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
		for (const part of m[1].split(',')) {
			const cleaned = part.trim();
			if (!cleaned) continue;
			const asM = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
			const sym = asM ? asM[1] : cleaned.split(/\s+/)[0];
			if (/^[A-Za-z_$][\w$]*$/.test(sym)) names.add(sym);
		}
	}

	// CJS exports.NAME = ... or module.exports.NAME = ...
	for (const m of masked.matchAll(/\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) {
		names.add(m[1]);
	}

	// CJS module.exports = [Object.freeze(]{ ... }
	for (const m of masked.matchAll(/\bmodule\.exports\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/g)) {
		const openBrace = m.index + m[0].length - 1;
		for (const k of extractObjectLiteralKeys(masked, openBrace)) names.add(k);
	}

	// CJS module.exports = IDENT where IDENT is a local object literal declaration
	for (const m of masked.matchAll(/\bmodule\.exports\s*=\s*(?:Object\.freeze\s*\(\s*)?([A-Za-z_$][\w$]*)\s*[);\n]/g)) {
		const ident = m[1];
		if (ident === 'Object') continue;
		const declRe = new RegExp(`\\b(?:const|let|var)\\s+${ident}\\s*=\\s*(?:Object\\.freeze\\s*\\(\\s*)?\\{`, 'g');
		for (const dm of masked.matchAll(declRe)) {
			const openBrace = dm.index + dm[0].length - 1;
			for (const k of extractObjectLiteralKeys(masked, openBrace)) names.add(k);
		}
	}

	return names;
}

function parseTopLevelDecls(masked) {
	const decls = new Set();
	for (const m of masked.matchAll(/^(?:export\s+)?(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/gm)) {
		decls.add(m[1]);
	}
	for (const m of masked.matchAll(/^(?:export\s+)?(?:const|let|var)\s*\{([^}]+)\}\s*=/gm)) {
		for (const part of m[1].split(',')) {
			const cleaned = part.trim();
			if (!cleaned) continue;
			const colonParts = cleaned.split(':');
			const rhs = (colonParts.length > 1 ? colonParts[1] : colonParts[0]).split('=')[0].trim();
			if (/^[A-Za-z_$][\w$]*$/.test(rhs)) decls.add(rhs);
		}
	}
	return decls;
}

function resolveCjsTarget(map, dir, spec) {
	const base = path.posix.normalize(path.posix.join(dir, spec));
	if (Object.hasOwn(map, base)) return base;
	for (const ext of ['.cjs', '.js', '.mjs']) {
		if (Object.hasOwn(map, `${base}${ext}`)) return `${base}${ext}`;
	}
	return base;
}

/**
 * Static ESM named-import, *-core unexported constant leak, and CJS require() destructure check.
 * Scans scripts/, user/, project/.claude/, and (when scanMirrors is true) project/.agents/.
 */
export function runEsmCjsLinkCheck(fileMap, { scanMirrors = true } = {}) {
	const findings = [];
	let dynamicImportSites = 0;
	let cjsInteropSites = 0;
	const map = fileMap && typeof fileMap === 'object' ? fileMap : {};

	const maskedCache = new Map();
	const exportsCache = new Map();
	const nonExportedConstCache = new Map();

	const getMasked = (rel) => {
		if (!maskedCache.has(rel)) maskedCache.set(rel, mask(String(map[rel] || '')));
		return maskedCache.get(rel);
	};

	const getExports = (rel, seen = new Set()) => {
		if (exportsCache.has(rel)) return exportsCache.get(rel);
		if (seen.has(rel)) return new Set();
		seen.add(rel);
		const src = map[rel] || '';
		const masked = getMasked(rel);
		const ex = parseExportsOfModule(src);
		const dir = path.posix.dirname(rel);
		for (const m of masked.matchAll(/\bexport\s*\*\s*from\s*(['"])/g)) {
			const quoteIdx = m.index + m[0].length - 1;
			const spec = readQuotedLiteral(src, quoteIdx);
			if (!spec || !spec.startsWith('.')) continue;
			const target = path.posix.normalize(path.posix.join(dir, spec));
			if (Object.hasOwn(map, target)) {
				for (const sym of getExports(target, seen)) ex.add(sym);
			}
		}
		exportsCache.set(rel, ex);
		return ex;
	};

	const getNonExportedConsts = (rel) => {
		if (!nonExportedConstCache.has(rel)) {
			const ex = getExports(rel);
			const decls = parseTopLevelDecls(getMasked(rel));
			const priv = new Set();
			for (const d of decls) {
				if (!ex.has(d) && /^[A-Z][A-Z0-9_]{4,}$/.test(d)) priv.add(d);
			}
			nonExportedConstCache.set(rel, priv);
		}
		return nonExportedConstCache.get(rel);
	};

	for (const rel of Object.keys(map).sort()) {
		if (rel.startsWith('tests/')) continue;
		if (!scanMirrors && rel.startsWith('project/.agents/')) continue;
		const src = String(map[rel] || '');
		const masked = getMasked(rel);
		const dir = path.posix.dirname(rel);

		// Document dynamic import(...) sites without false-failing
		for (const m of masked.matchAll(/\bimport\s*\(\s*([^)]+)\)/g)) {
			const argText = src.slice(m.index + m[0].indexOf('(') + 1, m.index + m[0].length - 1).trim();
			if (!/^['"]\.[^'"]+['"]$/.test(argText)) dynamicImportSites += 1;
		}

		// 1. Static ESM named imports: import [default,] { a, b as c } from './rel'
		for (const m of masked.matchAll(/\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]+)\}\s*from\s*(['"])/g)) {
			const quoteIdx = m.index + m[0].length - 1;
			const spec = readQuotedLiteral(src, quoteIdx);
			if (!spec || !spec.startsWith('.')) continue;
			const target = path.posix.normalize(path.posix.join(dir, spec));
			if (!Object.hasOwn(map, target)) {
				findings.push({ kind: 'MISSING_MODULE', file: rel, target });
				continue;
			}
			const targetExports = getExports(target);
			for (const part of m[1].split(',')) {
				const cleaned = part.trim();
				if (!cleaned) continue;
				const importedName = cleaned.split(/\s+as\s+/)[0].trim();
				if (importedName && importedName !== 'default' && !targetExports.has(importedName)) {
					findings.push({ kind: 'MISSING_ESM_EXPORT', file: rel, target, symbol: importedName });
				}
			}

			// 2. Extracted *-core unexported constant leak check
			if (/-core\.(?:mjs|cjs)$/.test(target)) {
				const privConsts = getNonExportedConsts(target);
				const localDecls = parseTopLevelDecls(masked);
				const importedNames = new Set(
					m[1]
						.split(',')
						.map((p) => p.trim().split(/\s+as\s+/).pop().trim())
						.filter(Boolean),
				);
				for (const sym of privConsts) {
					if (localDecls.has(sym) || importedNames.has(sym)) continue;
					if (new RegExp(`(?<![\\w$.])${sym}\\b`).test(masked)) {
						findings.push({ kind: 'UNEXPORTED_EXTRACTED_SYMBOL', file: rel, target, symbol: sym });
					}
				}
			}
		}

		// 3. Static ESM default/namespace/side-effect module existence: import foo from './rel' | import * as foo from './rel'
		for (const m of masked.matchAll(/\bimport\s+(?:\*\s+as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)\s+from\s*(['"])/g)) {
			const quoteIdx = m.index + m[0].length - 1;
			const spec = readQuotedLiteral(src, quoteIdx);
			if (!spec || !spec.startsWith('.')) continue;
			const target = path.posix.normalize(path.posix.join(dir, spec));
			if (!Object.hasOwn(map, target)) {
				findings.push({ kind: 'MISSING_MODULE', file: rel, target });
			}
		}

		// 4. CJS require() / req() destructures
		for (const m of masked.matchAll(/\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:require|req)\s*\(\s*(['"])/g)) {
			const quoteIdx = m.index + m[0].length - 1;
			const spec = readQuotedLiteral(src, quoteIdx);
			if (!spec || !spec.startsWith('.')) continue;
			cjsInteropSites += 1;
			const target = resolveCjsTarget(map, dir, spec);
			if (!Object.hasOwn(map, target)) {
				findings.push({ kind: 'MISSING_CJS_MODULE', file: rel, target });
				continue;
			}
			const targetExports = getExports(target);
			for (const part of m[1].split(',')) {
				const cleaned = part.trim();
				if (!cleaned) continue;
				const prop = cleaned.split(':')[0].split('=')[0].trim();
				if (prop && !targetExports.has(prop)) {
					findings.push({ kind: 'MISSING_CJS_EXPORT', file: rel, target, symbol: prop });
				}
			}
		}
	}

	return {
		findings,
		dynamicImportSites,
		cjsInteropSites,
		ok: findings.length === 0,
	};
}

/**
 * Build static import/require dependency map from non-test, non-project modules to newly added modules
 * (including transitive closure over newly added modules).
 */
export function buildParentToNewDeps(fileMap, addedModules) {
	const map = fileMap && typeof fileMap === 'object' ? fileMap : {};
	const addedSet = new Set(Array.isArray(addedModules) ? addedModules : []);
	const direct = new Map();
	if (addedSet.size === 0) return direct;

	for (const rel of Object.keys(map).sort()) {
		if (rel.startsWith('tests/') || rel.startsWith('project/')) continue;
		const src = String(map[rel] || '');
		const masked = mask(src);
		const dir = path.posix.dirname(rel);
		const deps = new Set();
		const re = /(?:(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?|(?:require|req)\s*\(\s*)(['"])/g;
		for (const m of masked.matchAll(re)) {
			const quoteIdx = m.index + m[0].length - 1;
			const spec = readQuotedLiteral(src, quoteIdx);
			if (!spec || !spec.startsWith('.')) continue;
			const target = path.posix.normalize(path.posix.join(dir, spec));
			if (addedSet.has(target) && target !== rel) deps.add(target);
		}
		if (deps.size) direct.set(rel, [...deps].sort());
	}

	// Transitive closure over newly added modules
	for (const [parent, deps] of direct) {
		const out = new Set(deps);
		for (const d of out) {
			for (const d2 of direct.get(d) || []) out.add(d2);
		}
		direct.set(parent, [...out].sort());
	}
	return direct;
}

/**
 * Name-mention closure across test staging helpers with deliberate-stub & existsSync allow-markers.
 * Catches fixture setup blocks that copy a parent module without its newly extracted helper modules.
 */
export function runFixtureDepCheck(fileMap, addedModules, { mode = 'name_mention_closure' } = {}) {
	const map = fileMap && typeof fileMap === 'object' ? fileMap : {};
	if (mode === 'none' || !Array.isArray(addedModules) || addedModules.length === 0) {
		return { flaggedFiles: [], stubAllowMarkersHit: 0, existsSyncAllowHit: 0, ok: true };
	}

	const directNewDeps = buildParentToNewDeps(map, addedModules);
	const parentBasenames = new Map();
	for (const [p] of directNewDeps) parentBasenames.set(path.posix.basename(p), p);

	const flaggedFiles = [];
	let stubAllowMarkersHit = 0;
	let existsSyncAllowHit = 0;

	for (const rel of Object.keys(map).sort()) {
		if (!rel.startsWith('tests/')) continue;
		const src = String(map[rel] || '');
		const lines = src.split(/\r?\n/);

		const varToParent = new Map();
		const arrayToParents = new Map();
		for (const line of lines) {
			const vm = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*(?:path\.(?:resolve|join)|['"])[^;\n]*['"]([^'"]+\.(?:mjs|cjs))['"]/.exec(line);
			if (vm) {
				const base = path.posix.basename(vm[2]);
				if (parentBasenames.has(base)) varToParent.set(vm[1], parentBasenames.get(base));
			}
		}
		for (let i = 0; i < lines.length; i += 1) {
			const am = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*\[/.exec(lines[i]);
			if (!am) continue;
			const block = lines.slice(i, Math.min(lines.length, i + 18)).join(' ');
			const found = [];
			for (const [base, parent] of parentBasenames) {
				if (block.includes(`'${base}'`) || block.includes(`"${base}"`) || block.includes(`/${base}'`) || block.includes(`/${base}"`)) {
					found.push(parent);
				}
			}
			if (found.length) arrayToParents.set(am[1], found);
		}

		const stagedEntries = [];
		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i];
			if (/^\s*\/\//.test(line)) continue;

			// Explicit deliberate-stub / fixture-dep-allow marker check
			if (/fixture-dep-allow:|\/\/\s*stub\b/i.test(line)) {
				stubAllowMarkersHit += 1;
				continue;
			}
			// Deliberate inline stub write: writeFileSync(..., 'literal') without readFileSync
			if (/\b(?:writeFileSync|write|put)\s*\([^,]+,\s*(?:[^,]+,\s*)?['"`]/.test(line) && !/\b(?:readFileSync|read\s*\()/.test(line)) {
				for (const [base] of parentBasenames) {
					if (line.includes(base)) {
						stubAllowMarkersHit += 1;
						break;
					}
				}
				continue;
			}
			// existsSync / assert-only line without copy -> allow-marker skip
			if (/\b(?:existsSync|assert\.)\b/.test(line) && !/\b(?:copyFileSync|cpSync|readFileSync|toolsInto)\b/.test(line)) {
				for (const [base] of parentBasenames) {
					if (line.includes(base)) {
						existsSyncAllowHit += 1;
						break;
					}
				}
				continue;
			}

			// 1. Named array constant used in a copy loop
			for (const [arrName, parents] of arrayToParents) {
				const win = lines.slice(i, i + 5).join(' ');
				if (
					new RegExp(`\\b${arrName}\\b`).test(line)
					&& /\b(?:copyFileSync|readFileSync|cpSync|write\s*\(|put\s*\(|copy\s*\(|toolsInto|for\s*\(\s*const\s+\w+\s+of)\b/.test(win)
					&& !/\b(?:assert\.|existsSync)\b/.test(lines.slice(i, i + 4).join(' '))
					&& !/^\s*(?:const|let)\s+/.test(line)
				) {
					for (const p of parents) stagedEntries.push({ parent: p, lineIdx: i });
				}
			}

			// 2. Direct copy/read-to-write staging line
			const isCopyFile = /\b(?:copyFileSync|cpSync|toolsInto)\s*\(/.test(line);
			const isReadToWrite =
				(/\b(?:writeFileSync|write|put|copy)\s*\(/.test(line) && /\b(?:readFileSync|read\s*\()/.test(line))
				|| /^\s*copy\s*\(\s*['"][^'"]+['"]\s*,\s*['"][^'"]+['"]\s*\)/.test(line)
				|| /['"][^'"]+\.(?:mjs|cjs)['"]\s*:\s*fs\.readFileSync\s*\(/.test(line);

			// 3. Inline loop staging array
			let inlineLoopBlock = null;
			if (/\bfor\s*\(\s*const\s+\w+\s+of\s*\[/.test(line) || /\btoolsInto\s*\([^[]*\[/.test(line)) {
				const look = lines.slice(i, Math.min(lines.length, i + 8)).join(' ');
				const hasCopy =
					/\b(?:copyFileSync|cpSync|toolsInto)\b/.test(look)
					|| (/\b(?:writeFileSync|write|put|copy)\s*\(/.test(look) && /\b(?:readFileSync|read\s*\()/.test(look));
				const isOnlyAssert = /\b(?:assert\.|existsSync)\b/.test(look) && !/\b(?:copyFileSync|cpSync|toolsInto|readFileSync)\b/.test(look);
				if (hasCopy && !isOnlyAssert) inlineLoopBlock = look;
			}

			if (!isCopyFile && !isReadToWrite && !inlineLoopBlock) continue;
			const scope = inlineLoopBlock || line;
			for (const [base, parent] of parentBasenames) {
				if (scope.includes(base)) stagedEntries.push({ parent, lineIdx: i });
			}
			for (const [vName, parent] of varToParent) {
				if (new RegExp(`\\b${vName}\\b`).test(scope)) stagedEntries.push({ parent, lineIdx: i });
			}
		}

		const hits = [];
		const hasFullReaddir = /readdirSync/.test(src) && /\.(?:\((?:\?:)?)?(?:cjs\|mjs|mjs\|cjs)/.test(src);
		for (const { parent, lineIdx } of stagedEntries) {
			const localWindow = lines.slice(Math.max(0, lineIdx - 25), Math.min(lines.length, lineIdx + 25)).join('\n');
			for (const d of directNewDeps.get(parent) || []) {
				const dBase = path.posix.basename(d);
				if (!localWindow.includes(dBase) && !hasFullReaddir) {
					hits.push(`${path.posix.basename(parent)}->${dBase}`);
				}
			}
		}
		const hasReaddirMissingMjs = !hasFullReaddir && lines.some(
			(l) => !/fixture-dep-allow:/i.test(l)
				&& /readdirSync[^\n]*kit-(?:tools|hooks)/.test(l)
				&& /\.(?:\((?:\?:)?)?(?:cjs\|sh|cjs\|json)/.test(l),
		);
		if (hasReaddirMissingMjs) {
			hits.push('readdirSync-missing-mjs');
		}
		if (hits.length) flaggedFiles.push({ file: rel, hits: [...new Set(hits)] });
	}

	return {
		flaggedFiles,
		stubAllowMarkersHit,
		existsSyncAllowHit,
		ok: flaggedFiles.length === 0,
	};
}

function stripYamlComments(text) {
	return String(text || '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.filter((l) => !/^\s*#/.test(l))
		.join('\n');
}

function extractWorkflowScriptRefs(yamlText) {
	const cleaned = stripYamlComments(yamlText);
	const refs = new Map();
	for (const line of cleaned.split('\n')) {
		for (const m of line.matchAll(WORKFLOW_SCRIPT_RE)) {
			const script = m[1];
			const cur = refs.get(script) || { usesBaseCopy: false };
			if (
				line.includes(`$RUNNER_TEMP/base/${script}`)
				|| line.includes(`\${RUNNER_TEMP}/base/${script}`)
				|| (line.includes('git show') && line.includes(`:${script}`))
				|| (line.includes('"$G/') && line.includes(script))
				|| (line.includes('"$S/') && line.includes(script))
			) {
				cur.usesBaseCopy = true;
			}
			refs.set(script, cur);
		}
	}
	return refs;
}

/**
 * ADV6 base-copy workflow manifest parity check: ensures every check script registered in the
 * base commit's .github/workflows/ci.yml remains present in the PR's ci.yml and retains its
 * $RUNNER_TEMP/base (or git show) base-copy loading when the base manifest required it.
 */
export function checkWorkflowManifestParity(baseManifestText, headManifestText) {
	const baseRefs = extractWorkflowScriptRefs(baseManifestText);
	const headRefs = extractWorkflowScriptRefs(headManifestText);
	const findings = [];
	for (const [script, baseMeta] of [...baseRefs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		if (!headRefs.has(script)) {
			findings.push({ kind: 'MANIFEST_CHECK_REMOVED', script });
			continue;
		}
		if (baseMeta.usesBaseCopy && !headRefs.get(script).usesBaseCopy) {
			findings.push({ kind: 'MANIFEST_BASE_COPY_DROPPED', script });
		}
	}
	return {
		ok: findings.length === 0,
		baseScriptsChecked: baseRefs.size,
		findings,
	};
}

/**
 * Walk a repository directory and load all non-symlink .mjs/.cjs files into a posix-keyed map.
 */
export function loadRepoJsFileMap(repoDir) {
	const absRepo = path.resolve(repoDir);
	const fileMap = {};
	if (!fs.existsSync(absRepo)) return fileMap;

	const walk = (dir) => {
		let entries = [];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of entries) {
			if (SKIP_DIRS.has(ent.name)) continue;
			const full = path.join(dir, ent.name);
			if (ent.isSymbolicLink()) continue;
			if (ent.isDirectory()) {
				walk(full);
			} else if (ent.isFile() && /\.(?:mjs|cjs)$/.test(ent.name)) {
				const rel = path.relative(absRepo, full).replace(/\\/g, '/');
				try {
					fileMap[rel] = fs.readFileSync(full, 'utf8');
				} catch {
					// ignore unreadable file
				}
			}
		}
	};
	walk(absRepo);
	return fileMap;
}

/**
 * Detect newly added non-test .mjs/.cjs modules between baseRef and HEAD using safe git invocation.
 */
export function detectAddedModules(repoDir, baseRef = 'origin/main') {
	const absRepo = path.resolve(repoDir);
	if (!fs.existsSync(absRepo) || !baseRef || String(baseRef).startsWith('-')) return [];
	const runDiff = (rangeArgs) => cp.spawnSync(
		'git',
		['--no-replace-objects', '-C', absRepo, '-c', 'core.fsmonitor=false', 'diff', '--name-only', '--diff-filter=A', ...rangeArgs],
		{ cwd: SAFE_CWD, encoding: 'utf8', windowsHide: true, timeout: 15000 },
	);
	let res = runDiff([`${baseRef}...HEAD`]);
	if (res.status !== 0) res = runDiff([baseRef, 'HEAD']);
	if (res.status !== 0) return [];
	return String(res.stdout || '')
		.split(/\r?\n/)
		.map((f) => f.trim().replace(/\\/g, '/'))
		.filter((f) => /\.(?:mjs|cjs)$/.test(f) && !f.startsWith('tests/'))
		.sort();
}

/**
 * Run all CI static checks (esm-link-check, fixture-dep-check, and optional workflow manifest parity).
 */
export function runStaticChecks({
	root = process.cwd(),
	baseRef = null,
	baseManifestPath = null,
	fileMap = null,
	addedModules = null,
	scanMirrors = true,
} = {}) {
	const absRoot = path.resolve(root);
	const map = fileMap && typeof fileMap === 'object' ? fileMap : loadRepoJsFileMap(absRoot);
	const effectiveBase = baseRef || process.env.BASE_SHA || 'origin/main';
	const added = Array.isArray(addedModules)
		? addedModules.map((f) => String(f || '').trim().replace(/\\/g, '/')).filter(Boolean).sort()
		: detectAddedModules(absRoot, effectiveBase);

	const esmLink = runEsmCjsLinkCheck(map, { scanMirrors });
	const fixtureDep = runFixtureDepCheck(map, added, { mode: 'name_mention_closure' });

	let manifestParity = { ok: true, skipped: true, baseScriptsChecked: 0, findings: [] };
	if (baseManifestPath) {
		const absBaseManifest = path.resolve(baseManifestPath);
		const headManifestPath = path.join(absRoot, '.github', 'workflows', 'ci.yml');
		if (!fs.existsSync(absBaseManifest)) {
			manifestParity = {
				ok: false,
				skipped: false,
				baseScriptsChecked: 0,
				findings: [{ kind: 'MISSING_BASE_MANIFEST', script: absBaseManifest }],
			};
		} else if (!fs.existsSync(headManifestPath)) {
			manifestParity = {
				ok: false,
				skipped: false,
				baseScriptsChecked: 0,
				findings: [{ kind: 'MISSING_HEAD_MANIFEST', script: '.github/workflows/ci.yml' }],
			};
		} else {
			const res = checkWorkflowManifestParity(
				fs.readFileSync(absBaseManifest, 'utf8'),
				fs.readFileSync(headManifestPath, 'utf8'),
			);
			manifestParity = { ...res, skipped: false };
		}
	}

	const findings = [];
	const advisories = [];

	for (const f of esmLink.findings) {
		const suffix = f.symbol ? `:${f.symbol}` : '';
		findings.push(`ESM_LINK:${f.kind}:${f.file}:${f.target}${suffix}`);
	}
	for (const item of fixtureDep.flaggedFiles) {
		for (const hit of item.hits) {
			findings.push(`FIXTURE_DEP:${item.file}:${hit}`);
		}
	}
	for (const mf of manifestParity.findings) {
		findings.push(`MANIFEST_PARITY:${mf.kind}:${mf.script}`);
	}
	if (esmLink.dynamicImportSites > 0) {
		advisories.push(`DYNAMIC_IMPORT_DOCUMENTED:${esmLink.dynamicImportSites} site(s)`);
	}

	return {
		ok: findings.length === 0,
		root: absRoot,
		filesScanned: Object.keys(map).length,
		addedModules: added,
		esmLink,
		fixtureDep,
		manifestParity,
		findings,
		advisories,
	};
}

function parseCliArgs(argv) {
	const opts = {
		root: process.cwd(),
		baseRef: null,
		baseManifestPath: null,
		addedModules: null,
		scanMirrors: true,
		json: false,
	};
	let rootSet = false;
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--json') {
			opts.json = true;
		} else if (a === '--no-mirrors') {
			opts.scanMirrors = false;
		} else if (a === '--root') {
			const v = argv[++i];
			if (!v || v.startsWith('--')) throw new Error('--root requires a directory path');
			opts.root = v;
			rootSet = true;
		} else if (a === '--base') {
			const v = argv[++i];
			if (!v || v.startsWith('--')) throw new Error('--base requires a git ref or SHA');
			opts.baseRef = v;
		} else if (a === '--base-manifest') {
			const v = argv[++i];
			if (!v || v.startsWith('--')) throw new Error('--base-manifest requires a file path');
			opts.baseManifestPath = v;
		} else if (a === '--added') {
			const v = argv[++i];
			if (v === undefined || v.startsWith('--')) throw new Error('--added requires a comma-separated list');
			opts.addedModules = v.split(',').map((s) => s.trim()).filter(Boolean);
		} else if (!a.startsWith('-') && !rootSet) {
			opts.root = a;
			rootSet = true;
		} else {
			throw new Error(`unknown option: ${a}`);
		}
	}
	const resolved = path.resolve(opts.root);
	let st = null;
	try { st = fs.statSync(resolved); } catch { /* handled below */ }
	if (!st || !st.isDirectory()) throw new Error(`root is not a directory: ${resolved}`);
	opts.root = resolved;
	return opts;
}

/**
 * CLI entry point. Returns 0 on pass, 1 on static findings, 2 on usage/input error.
 */
export function main(argv = process.argv.slice(2)) {
	let opts;
	try {
		opts = parseCliArgs(argv);
	} catch (e) {
		process.stderr.write(`ci-static-checks: ${e.message}\n`);
		return 2;
	}
	const res = runStaticChecks(opts);
	if (opts.json) {
		process.stdout.write(`${JSON.stringify(res)}\n`);
	} else if (res.ok) {
		const manifestNote = res.manifestParity.skipped ? '' : `, manifest=${res.manifestParity.baseScriptsChecked}`;
		process.stdout.write(`ci-static-checks: PASS (files=${res.filesScanned}, cjs=${res.esmLink.cjsInteropSites}, dynamicImports=${res.esmLink.dynamicImportSites}, added=${res.addedModules.length}${manifestNote})\n`);
	} else {
		process.stdout.write(`ci-static-checks: FAIL (${res.findings.length} finding(s))\n`);
		for (const f of res.findings) process.stdout.write(`  - ${f}\n`);
	}
	return res.ok ? 0 : 1;
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
	process.exitCode = main(process.argv.slice(2));
}
