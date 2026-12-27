#!/usr/bin/env node
// The build record (T15 D5, the owner's lock 2026-11-12: "Full JSON record"): one file per release,
// docs/builds/<version>.json, that the CHANGELOG entry and the PR body's Summary, Design decisions, Verification and
// Review are written from, so the three never tell different stories. The release notes skill reads it too. It never
// publishes anything: a release stays the owner's tap.
//   node scripts/build-record.mjs check [<record>]       the record is whole, ASCII, and matches VERSION and CHANGELOG
//   node scripts/build-record.mjs changelog [<record>]   prints the CHANGELOG entry
//   node scripts/build-record.mjs pr [<record>]          prints the Standard PR body
//   node scripts/build-record.mjs notes [<record>]       prints the release notes
//   node scripts/build-record.mjs release [<record>] [<file>]  writes the notes to a file (default reports/) and
//                                                        prints the one publish line, its title from the record
//   node scripts/build-record.mjs --from-plan <plan.md> --records <folder>  prints each unit's tests as file::name keys
//                                                        (JSON, no file written); a RECORD test the plan lacks is named
//   node scripts/build-record.mjs --parity [--body <file> [--title <t>] [--number <n>]]  the pull request's CI checks run
//                                                        from the base's own copy: origin/main's scripts, project, tests and
//                                                        user are read out of git as raw bytes and its build-record check runs
//                                                        with PR_BASE=origin/main; the record's A7 and E-4 test checks run from
//                                                        git blobs (one cat-file --batch); a body file always adds the
//                                                        base's body audit, and adds its build-record body check only when
//                                                        VERSION changed against origin/main
//   node scripts/build-record.mjs --parity-static [--base <trusted>] [--offline]  the static A5, A7 and E-4 checks alone, from git,
//                                                        against origin/main or its verified SHA (no tar copy; --offline asks no remote)
//   node scripts/build-record.mjs --sync-tests [<record>] [--base <trusted>] [--offline] [--write]  names new tests in the record's
//                                                        fix rows and items; a test added after the sweep is only reported
//   node scripts/build-record.mjs --draft-counts          prints the test() counts at merge-base(PR_BASE, PR_HEAD) and at
//                                                        PR_HEAD as JSON (defaults origin/main and HEAD)
// From 2.2.0 check also holds the record to the release notes audit, to those two counts (CI needs PR_BASE and PR_HEAD),
// and to kit.config.json buildRecordParity, which alone lets an item or a fix row say "none: metadata-only".
// With no record named, the one for the version in VERSION is read.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BESPOKE_FROM, bespokeVisualFaults, checkSection, locateAll, visualUniquenessFaults } from '../user/kit-tools/audits/visuals.mjs';
import { SECRET_VALUE } from '../project/.claude/secret-patterns.mjs';
import { check } from '../user/kit-tools/handoff.mjs';
import { planUnits, testLines, testOf } from '../user/kit-tools/plan-check.mjs';
import { filesOf } from '../user/kit-tools/test-budget.mjs';
import { findingsOf } from '../user/kit-tools/closeout.mjs';
import { readRedRunKey, shaIsAncestor, verifyProofRow } from '../user/kit-tools/contracts.mjs';
import safeSpawn from '../user/kit-tools/safe-spawn.cjs';
import kitTemp from '../user/kit-tools/kit-temp.cjs';
import whyRule from '../user/kit-hooks/why-rule.cjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOSEOUT = path.join(ROOT, 'user', 'kit-tools', 'closeout.mjs');
export const KINDS = { added: 'Added', changed: 'Changed', fixed: 'Fixed', security: 'Security', removed: 'Removed' };
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
export const SIX_DIMENSIONS = ['Privacy', 'Supply chain', 'Legal', 'Code security', 'Gaps, scaling, test value', 'Alignment'];
// The release's title, written as data with its notes (build 20: five of eleven titles were typed as a bare tag).
// EVT-0335: a titled build's release is "<Brand>: <Title> (v<ver>)", as its notes' H1, with the brand resolveBrand reads;
// a record with no buildTitle (or no brand to read) keeps the old title.
export function releaseTitle(rec, opts = {}) {
	if (rec && typeof rec.buildTitle === 'string' && rec.buildTitle.trim()) {
		try { return `${resolveBrand(rec, opts)}: ${rec.buildTitle.trim()} (v${rec.version})`; } catch { /* no brand: the old title */ }
	}
	return `Methodology Kit v${rec.version}`;
}
// H5: a published release carries one of two brands, in its title and in the heading of its notes, until the title flips to the new brand.
export const RELEASE_BRANDS = ['Methodology Kit', 'Bedrock'];
export const releaseTitles = (version) => RELEASE_BRANDS.map((b) => `${b} v${version}`);
// The H5 titles, or a titled build's "<Brand>: <Title> (v<ver>)" with a plain brand and a title buildTitleFaults passes.
export function releaseTitleAccepted(name, version) {
	const n = String(name ?? '');
	if (releaseTitles(version).includes(n)) return true;
	const ver = String(version ?? '');
	if (!/^\d+\.\d+\.\d+$/.test(ver)) return false;
	const suffix = ` (v${ver})`;
	if (!n.endsWith(suffix)) return false;
	const m = /^([^:#\n]+): ([^\n]+)$/.exec(n.slice(0, -suffix.length));
	return Boolean(m) && brandOk(m[1]) && m[1] === m[1].trim() && buildTitleFaults(m[2]).length === 0;
}
// EVT-0335 (title-first builds): a build carries a plain title, 2 to 4 ASCII words within 32 characters, never a build
// number. Required from 2.1.0; an older record may carry one. Its slug names branches and folders.
export const buildSlug = (title) => String(title ?? '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
export function buildTitleFaults(title) {
	const t = typeof title === 'string' ? title : '';
	const out = [];
	if (!t.trim()) return ['buildTitle is missing (2 to 4 plain words, such as "Quota Freedom")'];
	if (!/^[\x20-\x7e]+$/.test(t)) out.push('buildTitle holds a character outside printable ASCII');
	if (t !== t.trim() || /\s{2,}/.test(t)) out.push('buildTitle has a leading, trailing or double space');
	const words = t.trim().split(/\s+/);
	if (words.length < 2 || words.length > 4) out.push(`buildTitle has ${words.length} word(s), not 2 to 4`);
	if (t.length > 32) out.push(`buildTitle is ${t.length} characters, over 32`);
	if (/(^|[\s-])(?:B\d+|Build[\s-]*\d+)\b/i.test(t)) out.push('buildTitle names a build number (B<N> or Build <N>); name what the build does');
	if (!/^[a-z][a-z0-9-]{1,31}$/.test(buildSlug(t))) out.push(`buildTitle slug "${buildSlug(t)}" is not a letter then 1 to 31 letters, digits or hyphens`);
	return out;
}
// A plain, single-link regular file read through O_NOFOLLOW and compared with its lstat. Throws (code ENOENT when absent,
// EUNSAFE for a link, a multi-link file, a non-file or one over the cap) so each caller can fail closed.
const READ_PLAIN_MAX_VERSION = 64;
const READ_PLAIN_MAX_CONFIG = 65536;
function readPlainText(file, maxBytes) {
	const unsafe = (msg) => Object.assign(new Error(msg), { code: 'EUNSAFE' });
	const pre = fs.lstatSync(file, { bigint: true });
	if (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n) throw unsafe('not a plain single-link file');
	if (pre.size > BigInt(maxBytes)) throw unsafe('file is over the size cap');
	let fd = null;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n || fst.size > BigInt(maxBytes) || fst.dev !== pre.dev || fst.ino !== pre.ino) throw unsafe('file changed or is not plain');
		const size = Number(fst.size);
		const buf = Buffer.alloc(size);
		let off = 0;
		while (off < size) {
			const n = fs.readSync(fd, buf, off, size - off, off);
			if (n <= 0) break;
			off += n;
		}
		return buf.subarray(0, off).toString('utf8');
	} finally {
		if (fd !== null) fs.closeSync(fd);
	}
}
// Brand Rule 4r: the brand is read from the record (release.brand, then brand), then kit.config.json, then the kit's own
// repos; never guessed from a PR title. None found is a refusal, so no release goes out under a guessed name.
export const KIT_BRAND = 'Bedrock';
const KIT_REPOS = ['goudymt/bedrock', 'goudymt/working-methodology'];
const brandOk = (b) => typeof b === 'string' && /^[A-Za-z0-9][\x20-\x7e]{0,39}$/.test(b.trim()) && !/[:#\n]/.test(b);
export function resolveBrand(rec, { root, repo } = {}) {
	for (const b of [rec && rec.release && rec.release.brand, rec && rec.brand]) if (typeof b === 'string' && b.trim()) return b.trim();
	if (root) {
		try {
			const cfg = JSON.parse(readPlainText(path.join(root, 'kit.config.json'), READ_PLAIN_MAX_CONFIG));
			if (cfg && typeof cfg.brand === 'string' && cfg.brand.trim()) return cfg.brand.trim();
		} catch { /* no config brand */ }
	}
	if (typeof repo === 'string' && KIT_REPOS.includes(repo.trim().toLowerCase())) return KIT_BRAND;
	throw new Error('no brand: set release.brand or brand in the build record, or brand in kit.config.json (a brand is never read from the PR title)');
}
// The dual-audience card (PR Body v4) is the default from 2.1.0; cardFormat "value" rolls a record back to the Value Card.
// BASE_COMPAT (two-step cutover on 2.0.x -> 2.1.0): origin/main's CI runs its base copy of build-record.mjs check, body
// and pr-body-audit.mjs, which require the Value Card PR body and untitled "## <ver> - <date>" CHANGELOG H2. Keeping
// cardFormat "value" in kit.config.json while 2.1.0 lands the v4/v2 readers satisfies both copies; flipping cardFormat to
// "dual" once 2.1.0 is on main turns PR Body v4 and titled CHANGELOG H2 on together.
function readConfigCardFormat(root) {
	if (!root) return { format: undefined, fault: null };
	const cfgPath = path.join(root, 'kit.config.json');
	let raw;
	try {
		raw = readPlainText(cfgPath, READ_PLAIN_MAX_CONFIG);
	} catch (e) {
		if (e && e.code === 'ENOENT') return { format: undefined, fault: null };
		return { format: undefined, fault: `hookFault: cannot read kit.config.json (${e.code || e.message})` };
	}
	try {
		const cfg = JSON.parse(raw);
		if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { format: undefined, fault: 'hookFault: kit.config.json is not a JSON object' };
		return { format: cfg.cardFormat, fault: null };
	} catch {
		return { format: undefined, fault: 'hookFault: kit.config.json is corrupt JSON' };
	}
}
function configCardFormat(root) {
	return readConfigCardFormat(root).format;
}
const isPlainNonEmptyObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0);
const cardFormatOf = (rec, { root } = {}) => {
	const cfgFmt = configCardFormat(root);
	if (semverAtLeast(rec && rec.version, [2, 3, 4])) return cfgFmt === 'value' ? 'value' : 'dual';
	if (rec && rec.cardFormat !== undefined) return rec.cardFormat;
	return isPlainNonEmptyObject(rec && rec.card) ? cfgFmt : 'value';
};
const dualOn = (rec, opts = {}) => cardFormatOf(rec, opts) !== 'value' && isPlainNonEmptyObject(rec.card) && atLeast(rec, 2, 1);
export const DUAL_PROSE_MAX = 600;
// PR Body v4 gates (from 2.3.0): code-constant shadow/observe mode until soak graduation; no env bypass.
export const PR_BODY_V4_GATE_MODE = 'shadow';
// L1.6 Flowers First / Dirt & Grass Below (from 2.4.1; 2.4.0 and earlier grandfathered): warn-only shadow soak
// (n >= 10, no agent-writable rollback latch, no env bypass; owner rollback via git revert or cardFormat "value").
export const FLOWERS_FIRST_GATE_MODE = 'shadow';
export const FLOWERS_SOAK = Object.freeze({ id: 'shadow-intake-168-pr-visuals-bespoke', minRuns: 10, rollbackLatchPath: null });
const PLUMBING_RE = /\b(?:tests?|test count|coverage|shadow allowlist|allowlist rows?|day caps?|files? changed|lines? changed|lint(?:ing)?|refactor(?:s|ed|ing)?|renamed?|dependenc(?:y|ies)|version bumps?|ci|internal)\b/i;

function wordStems(s) {
	return new Set((String(s || '').toLowerCase().match(/[a-z]{4,}/g) || []).map((w) => w.slice(0, 5)));
}
/**
 * Whether a build's headline is legitimately about plumbing, either via explicit plumbingIsHeadline: true
 * or via stem/keyword overlap with buildTitle.
 */
export function plumbingIsHeadline(rec, label = '') {
	if (!rec || typeof rec !== 'object') return false;
	if (rec.plumbingIsHeadline === true || (rec.card && rec.card.plumbingIsHeadline === true)) return true;
	const title = String(rec.buildTitle || '');
	if (!title.trim()) return false;
	const titleStems = wordStems(title);
	if ([...wordStems(label)].some((w) => titleStems.has(w))) return true;
	const titleHit = title.toLowerCase().match(PLUMBING_RE);
	const labelHit = String(label || '').toLowerCase().match(PLUMBING_RE);
	return Boolean(titleHit && labelHit && titleHit[0].slice(0, 3) === labelHit[0].slice(0, 3));
}
function isPlumbingLabel(label, rec) {
	return PLUMBING_RE.test(String(label || '')) && !plumbingIsHeadline(rec, label);
}
/**
 * L1.6 Flowers First / Dirt & Grass Below checks for >= 2.4.1 builds (<= 2.4.0 grandfathered).
 * Checks card.metrics (plumbing-only, 2-metric slot-0, and trailing plumbing) and release.items / visualCaption.
 */
export function flowersFirstProblems(rec, opts = {}) {
	if (!rec || typeof rec !== 'object') return [];
	if (!semverAtLeast(rec.version, BESPOKE_FROM)) return [];
	const cfgRead = readConfigCardFormat(opts.root);
	if (cfgRead.format === 'value') return [];
	const out = [];
	const text = (v) => typeof v === 'string' && v.trim().length > 0;
	const card = isPlainNonEmptyObject(rec.card) ? rec.card : null;
	if (card) {
		const shown = (Array.isArray(card.metrics) ? card.metrics : []).filter((m) => m && typeof m === 'object' && !isFlatMetric(m));
		if (shown.length > 0) {
			if (shown.every((m) => isPlumbingLabel(m.name, rec))) {
				out.push('L1.6 Flowers First: card.metrics holds only plumbing counters; lead with a user-facing outcome and move supporting counters to card.supportingMetrics');
			} else {
				if (isPlumbingLabel(shown[0].name, rec)) {
					out.push(`L1.6 Flowers First: card.metrics[0] ("${shown[0].name}") is plumbing; lead slot 0 with a user-facing outcome and move plumbing to card.supportingMetrics`);
				}
				for (let i = 1; i < shown.length; i++) {
					if (isPlumbingLabel(shown[i].name, rec)) {
						out.push(`L1.6 Dirt & Grass Below: card.metrics[${i}] ("${shown[i].name}") is plumbing; move it to card.supportingMetrics below the headline metrics`);
					}
				}
			}
		}
	}
	if (rec.release && typeof rec.release === 'object') {
		const r = rec.release;
		const items = Array.isArray(r.items) ? r.items.filter(text) : [];
		if (items.length > 0 && isPlumbingLabel(items[0], rec)) {
			out.push('L1.6 Flowers First: release.items[0] is plumbing; lead with what a person gets and move supporting items to release.supportingItems');
		}
		for (let i = 1; i < items.length; i++) {
			if (isPlumbingLabel(items[i], rec)) {
				out.push(`L1.6 Dirt & Grass Below: release.items[${i}] is plumbing; move it to release.supportingItems`);
			}
		}
		if (text(r.visualCaption) && isPlumbingLabel(r.visualCaption, rec)) {
			out.push('L1.6 Flowers First: release.visualCaption is plumbing; describe what a person gets');
		}
	}
	return out;
}
const V4_ROLLBACK_FILE = 'evt-0422-pr-body-v4-rollback.json';
const V4_ROLLBACK_MAX_BYTES = 4096;
const UNTAGGED_ALLOWLIST_MAX_BYTES = 8192;
const INTERNAL_ID_PATTERNS = [
	/\bEVT-\d+\b/i,
	/\bRETRO-G\d+\b/i,
	/\bIntake\s+#\d+/i,
	/\bWeekly\s+#\d+/i,
	/\bSPOF-\d+\b/i,
	/\bNG\s+#\d+/i,
	/\bK\d{2,4}\b/,
	/\bU[1-9]\b/,
];
const SCRIPT_PATH_RE = /(?:scripts|project\/\.claude|user\/kit-tools|user\/kit-hooks|user\/skills)\/[\w./-]+\.(?:mjs|cjs|js)\b|\b[\w-]+\.(?:mjs|cjs)\b/i;
const HOLLOW_WHY_RE = /^(?:because\s+(?:it\s+is\s+)?(?:needed|required|better)|per\s+spec|see\s+above|fixes?\s+(?:the\s+)?issue|improves?\s+things?|tbd|todo)\.?$/i;

function semverParts(ver) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(ver ?? ''));
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function semverAtLeast(ver, floor) {
	const p = semverParts(ver);
	if (!p) return false;
	return p[0] > floor[0] || (p[0] === floor[0] && (p[1] > floor[1] || (p[1] === floor[1] && p[2] >= floor[2])));
}
function isPatchSemver(ver) {
	const p = semverParts(ver);
	return Boolean(p && p[2] > 0);
}
function breakingCommit(commits) {
	return commits.some((c) => {
		const raw = String(c);
		const glued = raw.replace(/\u001e/g, '');
		const spaced = raw.replace(/\u001e/g, ' ');
		return /!:/.test(glued) || /BREAKING[ \t-]+CHANGE\b/i.test(spaced);
	});
}
/** Whether a >= 2.3.2 patch of only fixed/changed items may skip GitHub release notes. Fail-closed otherwise. */
export function patchNotesSkip(rec, { commits = [], optIn = false, hookFault = false } = {}) {
	const no = (skipReason) => ({ skip: false, skipReason, verdict: 'require' });
	if (hookFault) return no('hookFault');
	if (!rec || typeof rec !== 'object') return no('bad-record');
	if (!semverParts(rec.version)) return no('bad-semver');
	if (!semverAtLeast(rec.version, [2, 3, 2])) return no('grandfather');
	if (!isPatchSemver(rec.version)) return no('zero-patch');
	if (rec.level !== 'patch') return no('level');
	if (optIn || rec.releaseNotes === true) return no('opt-in');
	if (rec.majorImpact || rec.breaking) return no('breaking');
	if (!Array.isArray(rec.items) || rec.items.length === 0) return no('empty-items');
	for (const it of rec.items) if (!it || (it.kind !== 'fixed' && it.kind !== 'changed')) return no('kind');
	if (breakingCommit(commits)) return no('breaking-commit');
	return { skip: true, skipReason: 'minor-patch-policy', verdict: 'skip' };
}
function ensurePlainShadowDir(dir) {
	const abs = path.resolve(dir);
	const parsed = path.parse(abs);
	const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
	let cur = parsed.root;
	for (const part of parts) {
		cur = path.join(cur, part);
		if (process.platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isDirectory()) return false;
		} else {
			try { fs.mkdirSync(cur, { mode: 0o700 }); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
			const post = fs.lstatSync(cur);
			if (post.isSymbolicLink() || !post.isDirectory()) return false;
		}
	}
	return true;
}
function writeShadowFile(file, fields) {
	let fd = null;
	try {
		if (!ensurePlainShadowDir(path.dirname(file))) { process.stderr.write('hookFault\n'); return; }
		const pre = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
		if (pre && (pre.isSymbolicLink() || !pre.isFile() || pre.nlink !== 1n)) { process.stderr.write('hookFault\n'); return; }
		const clean = {};
		for (const k of Object.keys(fields).sort()) clean[k] = fields[k];
		const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex');
		const line = JSON.stringify({ ...fields, rowSha256 });
		if (Buffer.byteLength(line) > 400 || /[^\x20-\x7e]/.test(line)) { process.stderr.write('hookFault\n'); return; }
		const nof = fs.constants.O_NOFOLLOW || 0;
		const flags = pre
			? (fs.constants.O_APPEND | fs.constants.O_WRONLY | nof)
			: (fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND | fs.constants.O_WRONLY | nof);
		fd = fs.openSync(file, flags, 0o600);
		const fst = fs.fstatSync(fd, { bigint: true });
		if (!fst.isFile() || fst.nlink !== 1n) { process.stderr.write('hookFault\n'); return; }
		if (pre && (fst.dev !== pre.dev || fst.ino !== pre.ino)) { process.stderr.write('hookFault\n'); return; }
		if (!pre) {
			const post = fs.lstatSync(file, { bigint: true });
			if (post.isSymbolicLink() || post.dev !== fst.dev || post.ino !== fst.ino) { process.stderr.write('hookFault\n'); return; }
		}
		fs.writeSync(fd, `${line}\n`, undefined, 'utf8');
		if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ } }
	} catch { process.stderr.write('hookFault\n'); } finally {
		if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
	}
}
function emitShadowRow(env, fileName, envKey, fields, root = process.cwd()) {
	try {
		const override = env[envKey] || '';
		if (env.NODE_TEST_CONTEXT && !override) return;
		if (!override && env.KIT_SHADOW_OPT_IN !== '1' && (env.CI || env.GITHUB_ACTIONS)) return;
		let file = override;
		if (!file) {
			const common = safeSpawn.gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
			if (!common || common.status !== 0 || common.error || !String(common.stdout || '').trim()) { process.stderr.write('hookFault\n'); return; }
			file = path.join(path.resolve(root, common.stdout.trim()), 'shadow', fileName);
		}
		writeShadowFile(file, fields);
	} catch { process.stderr.write('hookFault\n'); }
}
function decodeEntities(text) {
	const map = { nbsp: ' ', lt: '<', gt: '>', amp: '&', quot: '"' };
	return String(text || '').replace(/&(?:#(\d+);?|#x([\da-f]+);?|([a-z]+);)/gi, (m, dec, hex, name) => {
		if (name) return map[name.toLowerCase()] ?? m;
		const code = dec ? Number(dec) : parseInt(hex, 16);
		return Number.isFinite(code) && code <= 0x10FFFF ? String.fromCodePoint(code) : ' ';
	});
}
function findInternalId(text) {
	const raw = String(text || '');
	const dec = decodeEntities(raw);
	return INTERNAL_ID_PATTERNS.find((re) => re.test(raw) || re.test(dec)) || null;
}
// One lockedItems id: non-empty printable ASCII, no backtick (the Covers line quotes ids) and no comma (the audit reader splits on it).
function validLockedId(id) {
	return typeof id === 'string' && !!id.trim() && /^[\x20-\x7e]+$/.test(id) && !id.includes('`') && !id.includes(',');
}
// Distinct valid ids, the same set v4GateProblems checks, so padding or duplicates cannot raise the caps.
function validLockedCount(rec) {
	return new Set(rec.lockedItems.filter(validLockedId)).size;
}
function dualProseMax(rec) {
	if (semverAtLeast(rec && rec.version, [2, 3, 0]) && !isPatchSemver(rec && rec.version) && Array.isArray(rec && rec.lockedItems)) {
		return Math.min(850, 600 + Math.max(0, validLockedCount(rec) - 6) * 20);
	}
	return DUAL_PROSE_MAX;
}
function dualMaxAreas(rec) {
	if (semverAtLeast(rec && rec.version, [2, 3, 0]) && !isPatchSemver(rec && rec.version) && Array.isArray(rec && rec.lockedItems) && validLockedCount(rec) > 0) {
		return Math.min(8, Math.max(5, Math.ceil(validLockedCount(rec) / 2)));
	}
	return 5;
}
function v4RollbackState(root, env = process.env) {
	// CI ignores local rollback latches; CI rollback is kit.config.json cardFormat:"value" ONLY.
	if (env.CI === '1' || env.CI === 'true' || env.GITHUB_ACTIONS === 'true') return { rolled: false, fault: null };
	if (!root) return { rolled: false, fault: null };
	const common = safeSpawn.gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	if (common.status !== 0) return { rolled: false, fault: null };
	const at = path.join(path.resolve(root, common.stdout.trim()), V4_ROLLBACK_FILE);
	const bad = { rolled: false, fault: `${V4_ROLLBACK_FILE} in the git common folder is not a plain ASCII file of ${V4_ROLLBACK_MAX_BYTES} bytes or less holding {"rollback": true or false}` };
	try {
		if (!fs.lstatSync(at).isFile()) return bad;
	} catch (e) {
		return e.code === 'ENOENT' ? { rolled: false, fault: null } : bad;
	}
	let fd = null;
	try {
		fd = fs.openSync(at, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size > V4_ROLLBACK_MAX_BYTES) return bad;
		const buf = Buffer.alloc(st.size);
		fs.readSync(fd, buf, 0, st.size, 0);
		const text = buf.toString('utf8');
		if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)) return bad;
		const parsed = JSON.parse(text);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return bad;
		const flag = typeof parsed.rollback === 'boolean' ? parsed.rollback : typeof parsed.active === 'boolean' ? parsed.active : null;
		return flag === null ? bad : { rolled: flag, fault: null };
	} catch {
		return bad;
	} finally {
		if (fd !== null) fs.closeSync(fd);
	}
}

/**
 * PR Body v4 Option B L1.1..L1.4 checks for >= 2.3.0 releases.
 * Returns plain fault lines; empty when valid, < 2.3.0, or rolled back.
 */
export function v4GateProblems(rec, opts = {}) {
	const { root = null, base = undefined, env = process.env } = opts;
	if (!rec || typeof rec !== 'object') return [];
	if (!semverParts(rec.version)) return ['hookFault: invalid semver version in build record'];
	if (!semverAtLeast(rec.version, [2, 3, 0])) return [];
	const cfgRead = readConfigCardFormat(root);
	if (cfgRead.fault) return [cfgRead.fault];
	if (cfgRead.format !== undefined && !['value', 'dual'].includes(cfgRead.format)) return [`hookFault: invalid kit.config.json cardFormat "${cfgRead.format}"`];
	if (cfgRead.format === 'value') return [];
	const latch = v4RollbackState(root, env);
	if (latch.fault) return [latch.fault];
	if (latch.rolled) return [];

	const out = [];
	const text = (v) => typeof v === 'string' && v.trim().length > 0;
	const patch = isPatchSemver(rec.version);
	const from234 = semverAtLeast(rec.version, [2, 3, 4]);
	const hasCard = isPlainNonEmptyObject(rec.card);

	// L1.4 release notes internal-ID ban & plain outcomes (internal-ID ban covers patches too).
	if (rec.release && typeof rec.release === 'object') {
		const r = rec.release;
		for (const [label, val] of [['release.headline', r.headline], ['release.visualCaption', r.visualCaption], ['release.safety', r.safety]]) {
			if (!text(val)) continue;
			const idHit = findInternalId(val);
			if (idHit) out.push(`L1.4 ${label} contains internal ID (${idHit})`);
		}
		for (const [i, item] of (Array.isArray(r.items) ? r.items : []).entries()) {
			if (!text(item)) continue;
			const idHit = findInternalId(item);
			if (idHit) out.push(`L1.4 release.items[${i}] contains internal ID (${idHit})`);
			const trimmed = item.trim();
			const wc = trimmed.split(/\s+/).filter(Boolean).length;
			if (trimmed.length < 20 || wc < 4) out.push(`L1.4 release.items[${i}] must be a plain outcome (>= 20 chars and >= 4 words)`);
			if (!patch && SCRIPT_PATH_RE.test(trimmed)) out.push(`L1.4 release.items[${i}] names an internal script path in non-patch release notes`);
		}
		for (const [i, item] of (Array.isArray(r.supportingItems) ? r.supportingItems : []).entries()) {
			if (!text(item)) continue;
			const idHit = findInternalId(item);
			if (idHit) out.push(`L1.4 release.supportingItems[${i}] contains internal ID (${idHit})`);
			const trimmed = item.trim();
			const wc = trimmed.split(/\s+/).filter(Boolean).length;
			if (trimmed.length < 20 || wc < 4) out.push(`L1.4 release.supportingItems[${i}] must be a plain line (>= 20 chars and >= 4 words)`);
			if (!patch && SCRIPT_PATH_RE.test(trimmed)) out.push(`L1.4 release.supportingItems[${i}] names an internal script path in non-patch release notes`);
		}
	}

	// Patch semver <= 2.3.3 without card is grandfathered; >= 2.3.4 requires a non-empty plain-object card.
	if (patch && !hasCard && !from234) return out;

	if (!hasCard) {
		out.push(from234
			? 'L1.2 release >= 2.3.4 requires a non-empty card object (or kit.config.json cardFormat "value")'
			: 'L1.2 non-patch release >= 2.3.0 requires card (or kit.config.json cardFormat "value")');
		return out;
	}
	const card = rec.card;

	// L1.1 Visual uniqueness (readme-* ban, v<ver>{-,/}*.{svg,png}, prior path + SHA-256, base..HEAD diff).
	const visUrls = (Array.isArray(card.visuals) ? card.visuals : []).map((v) => v && v.src).filter(text);
	out.push(...visualUniquenessFaults({ visualPaths: visUrls, version: rec.version, root, base, env }));

	// L1.4 Public readability above **End Human Review** (card prose + safety/limits).
	const publicFields = [
		['card.brief', card.brief],
		['card.allNonMetricJustification', card.allNonMetricJustification],
		['limits', rec.limits],
		['upgrading', rec.upgrading],
	];
	for (const [i, a] of (Array.isArray(card.areas) ? card.areas : []).entries()) {
		if (!a || typeof a !== 'object') continue;
		for (const k of ['title', 'what', 'why', 'before', 'after', 'impact']) publicFields.push([`card.areas[${i}].${k}`, a[k]]);
	}
	for (const [i, v] of (Array.isArray(card.visuals) ? card.visuals : []).entries()) {
		if (!v || typeof v !== 'object') continue;
		publicFields.push([`card.visuals[${i}].alt`, v.alt], [`card.visuals[${i}].look`, v.look]);
	}
	for (const [i, m] of (Array.isArray(card.metrics) ? card.metrics : []).entries()) {
		if (!m || typeof m !== 'object') continue;
		publicFields.push([`card.metrics[${i}].name`, m.name], [`card.metrics[${i}].source`, m.source]);
	}
	for (const [i, m] of (Array.isArray(card.supportingMetrics) ? card.supportingMetrics : []).entries()) {
		if (!m || typeof m !== 'object') continue;
		publicFields.push([`card.supportingMetrics[${i}].name`, m.name], [`card.supportingMetrics[${i}].source`, m.source]);
	}
	for (const [where, val] of publicFields) {
		if (!text(val)) continue;
		const idHit = findInternalId(val);
		if (idHit) out.push(`L1.4 ${where} contains internal ID (${idHit}) above End Human Review`);
	}

	// Patch with card keeps older checks & <= 600w cap; only non-patch requires lockedItems[] & L1.2/L1.3 full coverage.
	if (patch) return out;

	// L1.2 lockedItems[], flexible card.areas, 100% areas[].itemIds[] coverage.
	const locked = rec.lockedItems;
	const itemCount = Array.isArray(rec.items) ? rec.items.length : 0;
	let lockedSet = new Set();
	if (!Array.isArray(locked) || locked.length === 0) {
		out.push('L1.2 non-patch release >= 2.3.0 requires non-empty lockedItems[]');
	} else {
		if (locked.length < itemCount) out.push(`L1.2 lockedItems has ${locked.length} entries, fewer than items (${itemCount})`);
		const seen = new Set();
		for (const [i, id] of locked.entries()) {
			if (!validLockedId(id)) {
				out.push(`L1.2 lockedItems[${i}] must be non-empty printable ASCII with no backticks or commas`);
				continue;
			}
			if (seen.has(id)) out.push(`L1.2 lockedItems has duplicate entry "${id}"`);
			seen.add(id);
		}
		lockedSet = seen;
	}

	const maxAreas = lockedSet.size > 0 ? Math.min(8, Math.max(5, Math.ceil(lockedSet.size / 2))) : 5;
	const areas = Array.isArray(card.areas) ? card.areas : [];
	if (areas.length < 1 || areas.length > maxAreas) {
		out.push(`L1.2 card.areas has ${areas.length} section(s), outside 1..${maxAreas}`);
	}
	const coveredByAreas = new Set();
	for (const [i, a] of areas.entries()) {
		if (!a || typeof a !== 'object') continue;
		if (text(a.title) && SCRIPT_PATH_RE.test(a.title)) out.push(`L1.4 card.areas[${i}].title names an internal script path`);
		if (!text(a.why) || a.why.trim().length < 20 || a.why.trim().split(/\s+/).filter(Boolean).length < 4 || HOLLOW_WHY_RE.test(a.why.trim())) {
			out.push(`L1.4 card.areas[${i}].why must be >= 20 chars, >= 4 words, and non-hollow`);
		}
		if (!text(a.impact) || a.impact.trim().length < 12 || a.impact.trim().split(/\s+/).filter(Boolean).length < 3) {
			out.push(`L1.4 card.areas[${i}].impact must be >= 12 chars and >= 3 words`);
		}
		if (!Array.isArray(a.itemIds) || a.itemIds.length === 0) {
			out.push(`L1.2 card.areas[${i}] requires non-empty itemIds[]`);
		} else {
			for (const id of a.itemIds) {
				if (lockedSet.size > 0 && !lockedSet.has(id)) out.push(`L1.2 card.areas[${i}].itemIds names unknown item "${id}"`);
				else coveredByAreas.add(id);
			}
		}
	}
	if (lockedSet.size > 0) {
		const uncovered = [...lockedSet].filter((id) => !coveredByAreas.has(id));
		if (uncovered.length) out.push(`L1.2 card.areas[].itemIds leaves lockedItems uncovered: ${uncovered.join(', ')}`);
	}

	// L1.3 Gains / noMetricItems[] / allNonMetricJustification.
	const metricCovered = new Set();
	for (const m of [...(Array.isArray(card.metrics) ? card.metrics : []), ...(Array.isArray(card.supportingMetrics) ? card.supportingMetrics : [])]) {
		if (!m || typeof m !== 'object') continue;
		if (!['measured', 'modeled'].includes(m.basis) || !text(m.source)) continue;
		if (Array.isArray(m.itemIds)) {
			for (const id of m.itemIds) {
				if (lockedSet.size > 0 && !lockedSet.has(id)) out.push(`L1.3 card.metrics "${m.name}" itemIds names unknown item "${id}"`);
				else metricCovered.add(id);
			}
		}
	}
	const VALID_NO_METRIC_CATS = new Set(['process', 'guard', 'refactor', 'docs-only']);
	const noMetricCovered = new Set();
	if (card.noMetricItems !== undefined && !Array.isArray(card.noMetricItems)) {
		out.push('L1.3 card.noMetricItems must be a list');
	} else {
		for (const [i, nm] of (Array.isArray(card.noMetricItems) ? card.noMetricItems : []).entries()) {
			if (!nm || typeof nm !== 'object') { out.push(`L1.3 card.noMetricItems[${i}] must be an object`); continue; }
			if (!text(nm.id) || (lockedSet.size > 0 && !lockedSet.has(nm.id))) out.push(`L1.3 card.noMetricItems[${i}].id is missing or not in lockedItems`);
			else if (noMetricCovered.has(nm.id)) out.push(`L1.3 card.noMetricItems has duplicate id "${nm.id}"`);
			else noMetricCovered.add(nm.id);
			if (!VALID_NO_METRIC_CATS.has(nm.category)) out.push(`L1.3 card.noMetricItems[${i}].category must be process, guard, refactor or docs-only`);
			if (!text(nm.reason) || nm.reason.trim().length < 12 || nm.reason.trim().split(/\s+/).filter(Boolean).length < 3) {
				out.push(`L1.3 card.noMetricItems[${i}].reason must be >= 12 chars and >= 3 words`);
			}
		}
	}
	if (lockedSet.size > 0) {
		const uncoveredGains = [...lockedSet].filter((id) => !metricCovered.has(id) && !noMetricCovered.has(id));
		if (uncoveredGains.length) out.push(`L1.3 lockedItems missing from metrics[].itemIds[] or noMetricItems[]: ${uncoveredGains.join(', ')}`);
		const nonMetricOnly = [...lockedSet].filter((id) => noMetricCovered.has(id) && !metricCovered.has(id)).length;
		if (nonMetricOnly > lockedSet.size / 2) {
			const just = typeof card.allNonMetricJustification === 'string' ? card.allNonMetricJustification.trim() : '';
			if (just.length < 20 || just.split(/\s+/).filter(Boolean).length < 5) {
				out.push('L1.3 >50% non-metric items require card.allNonMetricJustification (>= 20 chars and >= 5 words)');
			}
		}
	}
	return out;
}
function visibleBodyText(s) {
	let out = s;
	while (out.includes('<details>')) {
		const a = out.indexOf('<details>');
		const b = out.indexOf('</details>', a);
		if (b < 0) break;
		const summary = out.slice(a, b).match(/<summary>.*<\/summary>/)?.[0] ?? '';
		out = out.slice(0, a) + summary + out.slice(b + '</details>'.length);
	}
	return out;
}
function dualProseWords(body) {
	const flat = String(body).replace(/\r\n/g, '\n');
	const one = locateAll(flat)[0];
	const counted = one ? flat.slice(0, one.start) + flat.slice(one.end) : flat;
	const text = visibleBodyText(counted.replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?^ {0,3}\1[^\n]*$/gm, ''))
		.split('\n')
		.filter((l) => !/^\s*(?:\||#{1,6} |<\/?(?:details|summary)\b|retest: |\*\*(?:End Human|Start Agent) Review\*\*\s*$|---\s*$)/.test(l))
		.map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''))
		.join('\n');
	return text.split(/\s+/).filter(Boolean).length;
}
// Measured finite numbers carry a signed delta and direction (up or down) without ASCII bars.
const barMetric = (m) => Boolean(m) && m.basis === 'measured' && typeof m.before === 'number' && typeof m.after === 'number' && Number.isFinite(m.before) && Number.isFinite(m.after);
const isFlatMetric = (m) => {
	if (!m || m.before === undefined || m.after === undefined) return false;
	if (typeof m.before === 'number' && typeof m.after === 'number') return Number.isFinite(m.before) && Number.isFinite(m.after) && m.before === m.after;
	if (typeof m.before === 'string' && typeof m.after === 'string') return m.before.trim().toLowerCase() === m.after.trim().toLowerCase();
	return false;
};
const isRecallScoreMetric = (m) => {
	if (!m || typeof m !== 'object') return false;
	const name = String(m.name || '');
	if (/\b(?:wording|behaviou?r)\s+recall\b/i.test(name)) return true;
	if (!/\brecall\b/i.test(name)) return false;
	if (/\b(?:latency|duration|time|seconds?|minutes?|ms|cost|tokens?|calls?|runs?)\b/i.test(`${name} ${m.unit ?? ''}`)) return false;
	const ctx = `${name} ${m.unit ?? ''} ${m.before ?? ''} ${m.after ?? ''} ${m.source ?? ''}`;
	return /\bof\s+\d+\b/i.test(ctx) || /recall-scores\.md/i.test(ctx) || /\b(?:pass(?:es|ed)?|scores?)\b/i.test(ctx);
};
export const NO_TEST = 'no test: no real input';
export const TEST_KEY = /^tests\/[^:\s]+\.test\.mjs::\S/;
// An item's test or tests entry: a string, exact, with no space around it and no glob, regex or group character in its
// path. The fix rows keep TEST_KEY; this pattern is the stricter one, since CI's test check looks each key up by its text.
const EXACT_KEY = /^tests\/[^\s:*?[\]()]+\.test\.mjs::\S(?:.*\S)?$/;
const itemKey = (v) => typeof v === 'string' && EXACT_KEY.test(v);
// A hand-typed claim that every fix or finding has its test (PR 49's line 1), which no check read.
// The quantifier names the fixes or findings themselves, so a line about the auto-fix push is not one (the build 14 sweep).
const FIX_CLAIM = /\b(each|every|all)\s+(of\s+the\s+)?(sweep\s+|high\s+|other\s+)?(findings?|fix(es)?)\b[^.]*\btests?\b/i;
// A fix row's line in the PR body: its text, its commit and whether it names a test. The key itself stays in the record:
// test names hold words the body audit reads as prose (the build 14 sweep).
export const fixLine = (f) => `${String(f.text).trim().replace(/\.$/, '')}. Fixed in ${f.commit}, ${f.test === NO_TEST || f.test === META_ONLY ? f.test : 'with a named test'}.`;
// RETRO-G1 (2.2.0): what an item or a fix row may say instead of a test, when buildRecordParity is on enforce and every
// file it covers is release metadata. Agent instruction files and eval records are never metadata, wherever they sit.
const META_ONLY = 'none: metadata-only';
const META_ONLY_ALLOW = [/^README\.md$/, /^CHANGELOG\.md$/, /^VERSION$/, /^docs\/(?!evals\/)(?:[\w.-]+\/)*[\w.-]+\.(?:md|json|svg|png)$/i];
const metaOnlyAllowed = (file) => typeof file === 'string' && !file.split('/').some((s) => s === '.' || s === '..' || /^(evals|agents(?:\.local)?\.md|claude(?:\.local)?\.md)$/i.test(s)) && META_ONLY_ALLOW.some((re) => re.test(file));
const claimsMetaOnly = (rec) => ({
	items: (Array.isArray(rec.items) ? rec.items : []).filter((it) => it && (it.test === META_ONLY || it.tests === META_ONLY)),
	fixes: (rec.sweep && Array.isArray(rec.sweep.fixes) ? rec.sweep.fixes : []).filter((f) => f && f.test === META_ONLY),
});
// File-like paths named inside an item's evidence string, so boilerplate VERSION/CHANGELOG.md in files cannot hide code.
function evidencePaths(evidence) {
	const out = new Set();
	for (const raw of String(evidence || '').split(/[\s,;()[\]{}"'`]+/)) {
		const tok = raw.replace(/\\/g, '/').replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, '').replace(/(?<=[A-Za-z0-9_-])[.:]+$/, '');
		if (!tok) continue;
		if (tok.includes('/') || /^(?:Makefile|Dockerfile|Jenkinsfile|Vagrantfile|Procfile)$/.test(tok) || /^[\w.-]+\.[A-Za-z][A-Za-z0-9]*$/.test(tok)) out.add(tok);
	}
	return [...out];
}

const ROLLBACK_FILE = 'build-record-parity-rollback.json';
const ROLLBACK_MAX_BYTES = 4096;

// The buildRecordParity of a kit.config.json text, or null unless it is whole.
function parityOf(raw) {
	try {
		const p = JSON.parse(raw)?.buildRecordParity;
		return p && ['shadow', 'enforce'].includes(p.mode) && typeof p.rollback === 'boolean' ? p : null;
	} catch { return null; }
}

// The local rollback switch in the git common folder. It is opened without following a link and read only when it is a
// small plain file; anything else there is a fault, never read as "not rolled back".
function rollbackState(root) {
	const common = safeSpawn.gitRead(root, ['rev-parse', '--git-common-dir'], { encoding: 'utf8' });
	if (common.status !== 0) return { rolled: true };
	const at = path.join(path.resolve(root, common.stdout.trim()), ROLLBACK_FILE);
	const bad = { rolled: true, fault: `${ROLLBACK_FILE} in the git common folder is not a plain file of ${ROLLBACK_MAX_BYTES} bytes or less holding {"rollback": true or false}` };
	try {
		if (!fs.lstatSync(at).isFile()) return bad;
	} catch (e) {
		return e.code === 'ENOENT' ? { rolled: false } : bad;
	}
	let fd = null;
	try {
		fd = fs.openSync(at, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size > ROLLBACK_MAX_BYTES) return bad;
		const buf = Buffer.alloc(st.size);
		fs.readSync(fd, buf, 0, st.size, 0);
		const rolled = JSON.parse(buf.toString('utf8'))?.rollback;
		return typeof rolled === 'boolean' ? { rolled } : bad;
	} catch {
		return bad;
	} finally {
		if (fd !== null) fs.closeSync(fd);
	}
}

// Whether "none: metadata-only" is open, and what is wrong with the settings that decide it. With a base, the base's own
// kit.config.json must say enforce too, so a pull request cannot switch the mode on for itself.
function parityState(root, base, { requireBase = false } = {}) {
	const faults = [];
	let head = null;
	try { head = parityOf(readPlainText(path.join(root, 'kit.config.json'), READ_PLAIN_MAX_CONFIG)); } catch { /* named below */ }
	if (!head) faults.push('kit.config.json has no whole buildRecordParity (mode shadow or enforce, rollback true or false)');
	let trusted = head;
	if (base) {
		// gitRead drops GIT_NO_REPLACE_OBJECTS, so the flag keeps a replace ref from passing as the base's file.
		const shown = safeSpawn.gitRead(root, ['--no-replace-objects', 'show', '--end-of-options', `${base}:kit.config.json`], { encoding: 'utf8' });
		trusted = shown.status === 0 ? parityOf(shown.stdout) : null;
		if (!trusted) {
			if (requireBase) faults.push(`the kit.config.json at ${base} has no whole buildRecordParity`);
			else trusted = { mode: 'shadow', rollback: false };
		}
	}
	const local = rollbackState(root);
	if (local.fault) faults.push(local.fault);
	const enforce = !faults.length && !local.rolled && Boolean(head && trusted) && [head, trusted].every((p) => p.mode === 'enforce' && !p.rollback);
	return { faults, enforce };
}

// Each "none: metadata-only" in a record: open at all, and each item's files and evidence paths in the allow list.
function metaOnlyProblems(rec, { root, base } = {}) {
	const { items, fixes } = claimsMetaOnly(rec);
	const out = [];
	if (!items.length && !fixes.length) return out;
	if (!(atLeast(rec, 2, 2) && root && parityState(root, base, { requireBase: true }).enforce)) out.push(`"${META_ONLY}" is accepted only from 2.2.0 with buildRecordParity.mode enforce and rollback false; shadow mode or a rollback refuses it`);
	for (const it of items) {
		const files = Array.isArray(it.files) ? it.files : [];
		if (!files.length) out.push(`item ${it.id} says ${META_ONLY} but names no files`);
		for (const f of files) if (!metaOnlyAllowed(f)) out.push(`item ${it.id} says ${META_ONLY}, but ${String(f).slice(0, 120)} is not in META_ONLY_ALLOW`);
		for (const p of evidencePaths(it.evidence)) if (!metaOnlyAllowed(p)) out.push(`item ${it.id} says ${META_ONLY}, but its evidence names ${p.slice(0, 120)}, which is not in META_ONLY_ALLOW`);
	}
	return out;
}
// The files whose fix owes a test whatever its severity: the guards, the hooks, the owner's yes and the gates.
export const GUARDED = /^(project\/\.claude\/[^/]+\.cjs$|project\/\.githooks\/|user\/kit-hooks\/|user\/kit-tools\/(owner-yes\.cjs|contracts\.mjs|event-log\.mjs|horizon-trigger\.mjs|merge-gate\.mjs|kit-launch\.cjs|kit-start\.cjs|kit-approve\.cjs|owner-grant\.cjs|grant\.mjs|plugin-launch\.cjs|worker\.mjs|ci-measure\.(cjs|mjs)|agy-adapter\.cjs)$|scripts\/kit-agy-install\.mjs$|user\/skills\/pre-pr-sweep\/approve\.mjs$|\.github\/)/;

// K125, Intake #24: the optional receipt socket. A record that names none of the four fields is whole without them, and
// the renderers write the same text with or without them. A fault names where, never the value found there.
export const RECEIPT_ARTIFACTS = Object.freeze(['repro_trace', 'diff_summary', 'test_proof', 'ledger_anchor', 'blueprint_pins', 'sbom_digest', 'approval_refs', 'release_summary']);
export const RECEIPT_EXTENSIONS = Object.freeze(['roadmap', 'governor', 'role_relay', 'ledger', 'immune', 'blueprint', 'antibody', 'notary']);
const RECEIPT_CAPS = { artifact: 2048, artifacts: 8192, extensions: 4096, depth: 4, list: 32 };
const CONTROL = /[\u0000-\u001f\u007f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]/;
const HOME_PATH = /(^|[^\w.-])[A-Za-z]:[\\/]|(^|[^\w.-])\/(home|Users|root|tmp|var|private|etc|opt|mnt)\/|(^|[^\w.-])\\\\[^\\]+\\[^\\]+/i;
const VENDOR = /\b(anthropic|claude|openai|chatgpt|gpt-\d|gemini|grok|codex)\b/i;
const PROTO_KEYS = ['__proto__', 'constructor', 'prototype'];

/** The faults of a record's receipt fields, as plain lines; none when it has none of them or they hold. */
export function receiptSocketProblems(rec) {
	const fields = ['schema_version', 'requested_artifacts', 'artifacts', 'extensions'];
	if (!rec || typeof rec !== 'object' || !fields.some((f) => rec[f] !== undefined)) return [];
	const out = [];
	const need = (cond, what) => { if (!cond) out.push(`receipt: ${what}`); };
	const plain = (v) => Boolean(v) && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));
	const bytes = (v) => { const s = JSON.stringify(v); return s === undefined ? 0 : Buffer.byteLength(s); };
	const textFaults = (value, where) => {
		need(!CONTROL.test(value), `${where} holds a control character`);
		need(!SECRET_VALUE.some(([, re]) => re.test(value)), `${where} holds a secret shape`);
		need(!HOME_PATH.test(value), `${where} holds a host path`);
		need(!VENDOR.test(value.replace(/\.claude(?=[\\/])/g, '')), `${where} names a vendor`);
	};
	// The walk stops past the depth cap, so a deep value cannot run the stack out.
	const walk = (value, where, depth) => {
		if (typeof value === 'string') return textFaults(value, where);
		if (!value || typeof value !== 'object') return undefined;
		if (depth > RECEIPT_CAPS.depth) return need(false, `${where} nests past ${RECEIPT_CAPS.depth} levels`);
		if (Array.isArray(value)) {
			need(value.length <= RECEIPT_CAPS.list, `${where} holds a list over ${RECEIPT_CAPS.list} entries`);
			return value.slice(0, RECEIPT_CAPS.list).forEach((v) => walk(v, where, depth + 1));
		}
		for (const [key, v] of Object.entries(value)) {
			need(!PROTO_KEYS.includes(key), `${where} holds a prototype key`);
			textFaults(key, `a key of ${where}`);
			walk(v, where, depth + 1);
		}
		return undefined;
	};
	need(typeof rec.schema_version === 'string' && /^2\.\d+$/.test(rec.schema_version), 'schema_version is not 2.x');
	const asked = rec.requested_artifacts ?? [];
	need(Array.isArray(asked) && asked.length <= RECEIPT_ARTIFACTS.length && new Set(asked).size === asked.length && asked.every((a) => RECEIPT_ARTIFACTS.includes(a)), 'requested_artifacts is not a list of known artifact names, each once');
	if (rec.artifacts !== undefined) {
		need(plain(rec.artifacts), 'artifacts is not an object');
		if (plain(rec.artifacts)) {
			for (const [name, value] of Object.entries(rec.artifacts)) {
				const known = RECEIPT_ARTIFACTS.includes(name) && Array.isArray(asked) && asked.includes(name);
				need(known, 'artifacts holds a name that was not requested');
				const where = known ? `artifacts.${name}` : 'artifacts';
				walk(value, where, 1);
				need(bytes(value) <= RECEIPT_CAPS.artifact, `${where} is over ${RECEIPT_CAPS.artifact} bytes`);
			}
			need(bytes(rec.artifacts) <= RECEIPT_CAPS.artifacts, `artifacts is over ${RECEIPT_CAPS.artifacts} bytes`);
		}
	}
	if (rec.extensions !== undefined) {
		need(plain(rec.extensions), 'extensions is not an object');
		if (plain(rec.extensions)) {
			const names = Object.keys(rec.extensions);
			need(names.length <= RECEIPT_EXTENSIONS.length, `extensions holds over ${RECEIPT_EXTENSIONS.length} namespaces`);
			need(names.every((n) => /^[a-z][a-z0-9_]{1,31}$/.test(n)), 'extensions holds a bad namespace name');
			for (const [ns, value] of Object.entries(rec.extensions)) {
				need(!PROTO_KEYS.includes(ns), 'extensions holds a prototype key');
				textFaults(ns, 'a key of extensions');
				walk(value, /^[a-z][a-z0-9_]{1,31}$/.test(ns) ? `extensions.${ns}` : 'extensions', 1);
			}
			need(bytes(rec.extensions) <= RECEIPT_CAPS.extensions, `extensions is over ${RECEIPT_CAPS.extensions} bytes`);
		}
	}
	return out;
}

/** The problems with a record, as plain lines; none when it is whole. */
export function problems(rec, opts = {}) {
	const out = [];
	const need = (cond, what) => { if (!cond) out.push(what); };
	const text = (v) => typeof v === 'string' && v.trim().length > 0;
	need(rec && typeof rec === 'object', 'the record is not a JSON object');
	if (!rec || typeof rec !== 'object') return out;
	need(/^\d+\.\d+\.\d+$/.test(rec.version || ''), 'version is not plain x.y.z');
	need(/^\d{4}-\d{2}-\d{2}$/.test(rec.date || ''), 'date is not YYYY-MM-DD');
	need(['major', 'minor', 'patch'].includes(rec.level), 'level is not major, minor or patch');
	for (const k of ['area', 'title', 'headline']) need(text(rec[k]), `${k} is missing`);
	need(/^[a-z]+: \S/.test(rec.title || '') && (rec.title || '').length <= 72, 'title is not "type: subject" within 72 characters');
	need(Array.isArray(rec.items) && rec.items.length > 0, 'items is empty');
	const [maj, min] = String(rec.version || '').split('.').map(Number);
	const from141 = maj > 1 || (maj === 1 && min >= 41);
	// K139 (PR 53): the Summary table is written from the items that name a where; with none it is a header and no rows.
	if (maj > 1 || (maj === 1 && min >= 44)) need((rec.items || []).some((it) => it && text(it.where)), 'no item names a where: the Summary table needs at least one row saying what a person meets now');
	(rec.items || []).forEach((it, i) => {
		need(text(it.id), `item ${i + 1} has no id`);
		need(Object.hasOwn(KINDS, it.kind), `item ${i + 1} kind "${it.kind}" is not one of ${Object.keys(KINDS).join(', ')}`);
		for (const k of ['text', 'evidence']) need(text(it[k]), `item ${i + 1} (${it.id}) has no ${k}`);
		need(!it.where || (text(it.before) && text(it.after)), `item ${i + 1} (${it.id}) names a where without its before and after`);
		// An item names one test in test, or many in tests, each an exact key; the message names the item, never the entry.
		const label = `item ${i + 1} (${typeof it.id === 'string' ? it.id : '?'})`;
		need(it.test === undefined || it.test === META_ONLY || itemKey(it.test), `${label} test is not an exact test key`);
		need(it.tests === undefined || it.tests === META_ONLY || (Array.isArray(it.tests) && it.tests.every(itemKey)), `${label} tests is not a list of exact test keys`);
		// 1.58.0 (Intake #50 choice B): optional marks, written up as the Ops ledger on the PR and the Operations check in the notes.
		for (const flag of ['rollback', 'humanCheck']) need(it[flag] === undefined || typeof it[flag] === 'boolean', `${label} ${flag} is not true or false`);
		// K109: a missing reach read as projects and filed a kit-only item under projects; from 1.41.0 each item says it.
		if (it.reach === undefined && from141) out.push(`item ${i + 1} (${it.id}) names no reach: projects or kit`);
		else need(it.reach === undefined || ['projects', 'kit'].includes(it.reach), `item ${i + 1} (${it.id}) reach "${it.reach}" is not projects or kit`);
	});
	need(Array.isArray(rec.verification) && rec.verification.length > 0, 'verification is empty');
	// The Standard body's four sections are all required, Design decisions among them (K15).
	need(Array.isArray(rec.decisions) && rec.decisions.length > 0 && rec.decisions.every((d) => d && text(d.decision) && text(d.why)), 'decisions is empty, or one has no decision and why');
	const s = rec.sweep;
	need(s && text(s.tier) && text(s.commit), 'sweep has no tier or commit');
	// The tier the PR body audit reads at the start of the review line (the build 13 sweep: a record could write a body
	// the audit then failed).
	need(!s || !text(s.tier) || /^(Feature|Fix|Triage|First push|Launch gate)(?: \([^)\n]*\))?$/.test(s.tier), `sweep tier "${s && s.tier}" is not Feature, Fix, Triage, First push or Launch gate, with modifiers in a parenthesis`);
	if (s) {
		need(Array.isArray(s.dimensions) && s.dimensions.length > 0, 'sweep names no dimension');
		for (const sev of SEVERITIES) need(Number.isInteger((s.findings || {})[sev]), `sweep findings has no ${sev} count`);
		// K105: the fix ledger, one row per fix. A high, critical, security or owner-rule fix names the test that fails
		// first on the code before it; a low or medium may say no real input shows the problem. CI's test check states
		// the verdict of each named test; the body's fix line is written from these rows.
		need(Array.isArray(s.fixes), 'sweep has no fixes list (one row per fix: id, severity, text, commit, test)');
		(Array.isArray(s.fixes) ? s.fixes : []).forEach((f, i) => {
			const id = (f && f.id) || `row ${i + 1}`;
			need(f && text(f.id) && SEVERITIES.includes(f.severity) && text(f.text) && text(f.commit), `fix ${id} needs an id, a severity (${SEVERITIES.join(', ')}), a text and a commit`);
			if (!f) return;
			const key = TEST_KEY.test(f.test || '');
			need(key || f.test === NO_TEST || f.test === META_ONLY, `fix ${id} test "${f.test}" is not a test key or "${NO_TEST}"`);
			for (const flag of ['security', 'owner']) need(f[flag] === undefined || typeof f[flag] === 'boolean', `fix ${id} ${flag} is not true or false`);
			need(!text(f.text) || !text(f.commit) || fixLine(f).length <= 240, `fix ${id} writes a body line over 240 characters`);
			const owed = ['critical', 'high'].includes(f.severity) || f.security === true || f.owner === true;
			const why = [f.severity, f.security === true && 'security', f.owner === true && 'owner rule'].filter(Boolean).join(', ');
			need(!owed || key, `fix ${id} (${why}) names no test: a high, critical, security or owner-rule fix keeps a test that fails first`);
		});
		const hcRows = (Array.isArray(s.fixes) ? s.fixes : []).filter((f) => f && ['critical', 'high'].includes(f.severity)).length;
		const hcFound = ((s.findings || {}).critical || 0) + ((s.findings || {}).high || 0);
		// Only an accepted line that names a high or critical stands in for its fix row (the build 14 sweep).
		const hcAccepted = (s.accepted || []).filter((a) => /^(high|critical)\b/i.test(String(a))).length;
		need(!Array.isArray(s.fixes) || hcRows + hcAccepted >= hcFound,`sweep has ${hcFound} high or critical finding(s) but ${hcRows} high or critical fix row(s)`);
		// S5: one fix row per finding of each severity, the margin 0: a row past the findings of its severity is a fault.
		for (const sev of ['critical', 'high']) {
			const rows = (Array.isArray(s.fixes) ? s.fixes : []).filter((f) => f && f.severity === sev).length;
			const got = (s.findings || {})[sev] || 0;
			if (rows > got) out.push(`sweep has ${got} ${sev} finding(s) but ${rows} ${sev} fix row(s): one fix row per finding`);
		}
	}
	need(!(rec.verification || []).some((v) => FIX_CLAIM.test(String(v))), 'a verification line states the fix-test claim: it is written from sweep.fixes, never typed');
	need(rec.tests && Number.isInteger(rec.tests.before) && Number.isInteger(rec.tests.after), 'tests has no before and after count');
	// E1 (build 21): the kit reports a release closes; a project's kit-report.mjs status reads them to hear back.
	need(rec.reports === undefined || (Array.isArray(rec.reports) && rec.reports.every((id) => /^R-\d{8}-[0-9a-f]{8}$/.test(String(id)))), 'reports is not a list of kit report ids (R-<date>-<hex>)');
	out.push(...receiptSocketProblems(rec));
	// The record is the source of outward text: plain ASCII, as the PR body and changelog must be.
	const nonAscii = [...JSON.stringify(rec)].find((ch) => ch.charCodeAt(0) > 126);
	need(!nonAscii, `the record holds a non-ASCII character (code ${nonAscii ? nonAscii.charCodeAt(0) : ''})`);
	// What the PR body audit would fail in the text the body is written from, named here (K15): the same words, the
	// same dash rule, the same bullet size; the body adds one Tests bullet to at most 3 verification lines.
	const prose = [rec.headline, rec.alignment, ...(rec.items || []).flatMap((it) => [it.text, it.before, it.after]),
		...(rec.decisions || []).flatMap((d) => [d.decision, d.why]), ...(rec.verification || []), rec.upgrading, rec.limits, ...((s && [(s.fixes || []).map((f) => f && text(f.text) && fixLine(f)), s.deferred, s.accepted].flat()) || [])].filter(text);
	for (const p of prose) {
		const plain = p.replace(/`[^`]*`/g, '');
		const word = BANNED.find((re) => re.test(plain));
		need(!word, `"${p.slice(0, 40)}..." has a mechanism or AI word (${word})`);
		need(!/ - |--/.test(plain), `"${p.slice(0, 40)}..." has a spaced dash`);
		// The headline and the alignment line are paragraphs; every other line becomes a bullet.
		need([rec.headline, rec.alignment, rec.upgrading, rec.limits].includes(p) || p.length <= 240, `"${p.slice(0, 40)}..." is over 240 characters`);
	}
	need(!Array.isArray(rec.verification) || rec.verification.length <= 3, 'verification has more than 3 lines (the body adds the tests line; the audit shows 4)');
	need(!s || (s.dimensions || []).some((d) => /^code security$/i.test(d.name || '')), 'sweep has no Code security dimension');
	// Build 20 (the 1.45.0 record named four, so PR 58's review lost Supply chain and Legal): a Feature, First push or
	// Launch gate review names all six dimensions (rule:pre-pr-deep-sweep).
	const deep = s && text(s.tier) && /^(Feature|First push|Launch gate)\b/.exec(s.tier);
	if (deep && Array.isArray(s.dimensions)) {
		const lack = SIX_DIMENSIONS.filter((n) => !s.dimensions.some((d) => d && String(d.name || '').toLowerCase().startsWith(n.split(',')[0].toLowerCase())));
		need(!lack.length, `a ${deep[1]} review names all six dimensions: missing ${lack.join(', ')}`);
	}
	// K125: the Visuals section the script wrote, checked as the PR and release audits check it.
	const v = rec.visuals;
	if (v !== undefined) {
		need(v && text(v.body) && typeof v.fold === 'boolean', 'visuals needs a body (the section visuals.mjs writes, with or without its heading) and fold true or false');
		// One line, no markup: a line break or a tag in the summary would hide the fold from every check (the Visuals sweep).
		need(!v || !v.fold || /^Visuals: [^\n<>]+$/.test(v.summary || ''), 'visuals summary is one line starting "Visuals: ", with no < or >');
		// The record binds each Screenshot to an item (alt text "<id>: ..."); the itemIds line below names an unknown id once.
		if (v && text(v.body)) out.push(...checkSection(visualsBlock(rec, 'pr'), '###', { require: true, record: rec }).filter((f) => !/^Visuals: the record's visuals\.itemIds names/.test(f)));
		// Intake #50: a visual names the items it shows, so no picture claims a change the record does not hold.
		if (v && v.itemIds !== undefined) {
			const ids = new Set((rec.items || []).map((it) => it && it.id));
			const unknown = Array.isArray(v.itemIds) ? v.itemIds.filter((id) => !ids.has(id)) : [String(v.itemIds)];
			need(!unknown.length, `visuals itemIds names ${unknown.join(', ')}, which is no item of the record`);
		}
	}
	if (rec.valueCard !== undefined) need(typeof rec.valueCard === 'boolean', 'valueCard is not true or false');
	if (rec.foldDetails !== undefined) need(typeof rec.foldDetails === 'boolean', 'foldDetails is not true or false');
	if (cardOn(rec)) {
		if (s && text(s.tier) && text(s.commit) && rec.tests && Number.isInteger(rec.tests.before) && Number.isInteger(rec.tests.after)) {
			need(valueCardProof(rec).length <= 110, 'valueCard Proof line is over 110 characters');
		}
		if (Array.isArray(rec.verification)) {
			const bullets = rec.verification.flatMap((line) => `- ${String(line)}`.split('\n')).filter((l) => l.startsWith('- ')).length + 1;
			need(bullets >= 1 && bullets <= 4, 'valueCard verification must render 1 to 4 bullets');
		}
		// 1.58.0: the card is read in one glance, so it shows at most 3 Before and After rows.
		const shownRows = (rec.items || []).filter((it) => it && it.where).length;
		need(!atLeast(rec, 1, 58) || shownRows <= 3, `valueCard shows ${shownRows} Before and After rows, over 3`);
	}
	out.push(...metaOnlyProblems(rec, opts));
	out.push(...cardProblems(rec, opts));
	return out;
}

// EVT-0335, Brand Rule 4r, PR Body v4 and Release Notes v2: the title, the brand, the card and the release fields.
function cardProblems(rec, opts = {}) {
	const { root, repo } = opts;
	const out = [];
	const need = (cond, what) => { if (!cond) out.push(what); };
	const text = (v) => typeof v === 'string' && v.trim().length > 0;
	const from21 = atLeast(rec, 2, 1);
	const from23 = atLeast(rec, 2, 3);
	if (rec.buildTitle !== undefined || from21) out.push(...buildTitleFaults(rec.buildTitle));
	need(rec.cardFormat === undefined || ['value', 'dual'].includes(rec.cardFormat), `cardFormat "${rec.cardFormat}" is not value or dual`);
	const cfgRead = readConfigCardFormat(root);
	if (cfgRead.fault) out.push(cfgRead.fault);
	const cfgFormat = cfgRead.format;
	need(cfgFormat === undefined || ['value', 'dual'].includes(cfgFormat), `kit.config.json cardFormat "${cfgFormat}" is not value or dual`);
	const format = cardFormatOf(rec, { root });
	for (const [where, b] of [['release.brand', rec.release && rec.release.brand], ['brand', rec.brand]]) need(b === undefined || brandOk(b), `${where} is not a plain brand name (ASCII, up to 40 characters, no colon)`);
	if (from21) {
		try { resolveBrand(rec, { root, repo }); } catch { out.push('brand is missing: set release.brand or brand (or kit.config.json brand); it is never read from the PR title'); }
	}
	const card = rec.card;
	const from234 = semverAtLeast(rec.version, [2, 3, 4]);
	if (rec.plumbingIsHeadline !== undefined) need(typeof rec.plumbingIsHeadline === 'boolean', 'plumbingIsHeadline is not true or false');
	if (card !== undefined || (from234 && cfgFormat !== 'value') || (from21 && format !== 'value')) {
		need(isPlainNonEmptyObject(card), 'card is missing: brief, areas, metrics and visuals (or cardFormat "value")');
		if (isPlainNonEmptyObject(card)) {
			if (card.plumbingIsHeadline !== undefined) need(typeof card.plumbingIsHeadline === 'boolean', 'card plumbingIsHeadline is not true or false');
			need(text(card.brief) && card.brief.length <= 240 && (card.brief.match(/[.!?](\s|$)/g) || []).length === 2, 'card brief is not two plain sentences within 240 characters');
			need(!/why it matters:/i.test(String(card.brief || '')), 'card brief carries a "Why it matters:" label');
			const maxAreas = dualMaxAreas(rec);
			need(Array.isArray(card.areas) && card.areas.length >= 1 && card.areas.length <= maxAreas, `card areas is not a list of 1 to ${maxAreas} sections`);
			(Array.isArray(card.areas) ? card.areas : []).forEach((a, i) => {
				need(a && ['title', 'what', 'why', 'before', 'after'].every((k) => text(a[k])), `card area ${i + 1} needs a title, what, why, before and after`);
				for (const [k, lead] of [['what', '- What: '], ['why', '- Why: '], ['before', '- Before: '], ['after', '- After: '], ['impact', '- Impact: ']]) {
					need(!a || !text(a[k]) || (lead + a[k].trim()).length <= 240, `card area ${i + 1} ${k} is over 240 characters`);
				}
				need(!a || !text(a.title) || (a.title.length <= 60 && !/[#\n]/.test(a.title)), `card area ${i + 1} title is not one plain line within 60 characters`);
			});
			const checkMetricEntry = (m, i, kindLabel) => {
				need(m && typeof m === 'object' && text(m.name) && ['measured', 'modeled', 'code'].includes(m.basis) && text(m.source), `${kindLabel} ${i + 1} needs a name, a basis (measured, modeled or code) and a source`);
				need(m && typeof m === 'object' && m.before !== undefined && m.after !== undefined, `${kindLabel} ${i + 1} needs a before and an after`);
				// A measured metric carries finite numbers and a source naming the receipt they came from.
				if (m && m.basis === 'measured') need([m.before, m.after].every((v) => typeof v === 'number' && Number.isFinite(v)) && text(m.source), `${kindLabel} ${i + 1} is measured: its before and after are finite numbers and its source names the receipt`);
				if (from23) {
					need(!isFlatMetric(m), `${kindLabel} ${i + 1} is flat (before equals after): omit unchanged metrics`);
					need(!isRecallScoreMetric(m), `${kindLabel} ${i + 1} is a recall pass score: keep recall scores in Safety/Verification only`);
				}
				need(!m || m.unit === undefined || (typeof m.unit === 'string' && !/[\n|]/.test(m.unit)), `${kindLabel} ${i + 1} unit is not one plain word`);
				need(!m || !text(m.name) || (m.name.length <= 60 && !/[\n|#]/.test(m.name)), `${kindLabel} ${i + 1} name is not one plain line within 60 characters`);
			};
			need(card.metrics === undefined || Array.isArray(card.metrics), 'card metrics is not a list');
			(Array.isArray(card.metrics) ? card.metrics : []).forEach((m, i) => checkMetricEntry(m, i, 'card metric'));
			need(card.supportingMetrics === undefined || Array.isArray(card.supportingMetrics), 'card supportingMetrics is not a list');
			(Array.isArray(card.supportingMetrics) ? card.supportingMetrics : []).forEach((m, i) => checkMetricEntry(m, i, 'card supportingMetric'));
			need(Array.isArray(card.visuals) && card.visuals.length >= 1, 'card visuals is not a list of at least one visual');
			(Array.isArray(card.visuals) ? card.visuals : []).forEach((v, i) => {
				need(v && /^(Chart|Screenshot|Before|After): [^\]\n]+$/.test(String(v.alt || '')) && text(v.look), `card visual ${i + 1} needs alt text starting Chart:, Screenshot:, Before: or After:, and a look line`);
				// The audits pin a chart as .png or .svg and a screenshot (Screenshot, Before, After) as .png only; the record
				// holds the same rule, so it never writes a picture the audit refuses.
				const ext = /^Chart: /.test(String((v && v.alt) || '')) ? '(?:png|svg)' : 'png';
				need(v && new RegExp(`^https:\\/\\/github\\.com\\/[\\w.-]+\\/[\\w.-]+\\/raw\\/[0-9a-f]{40}\\/docs\\/visuals\\/(?:[\\w-][\\w.-]*\\/)*[\\w-][\\w.-]*\\.${ext}$`).test(String(v.src || '')), `card visual ${i + 1} src is not an image pinned to a full commit under docs/visuals/ (.png, or .svg for a Chart)`);
			});
			// L1.5 bespoke visuals (from 2.4.1; 2.4.0 and earlier grandfathered; no agent-writable rollback latch).
			if (semverAtLeast(rec.version, BESPOKE_FROM) && format !== 'value') {
				const visUrls = (Array.isArray(card.visuals) ? card.visuals : []).map((v) => v && v.src).filter(text);
				out.push(...bespokeVisualFaults({ visualPaths: visUrls, version: rec.version, root, svgs: opts.svgs, priorSvgs: opts.priorSvgs }));
			}
			const prose = [card.brief, card.allNonMetricJustification, ...(Array.isArray(card.areas) ? card.areas : []).flatMap((a) => (a ? [a.title, a.what, a.why, a.before, a.after, a.impact] : [])),
				...(Array.isArray(card.visuals) ? card.visuals : []).map((v) => v && v.look),
				...(Array.isArray(card.metrics) ? card.metrics : []).flatMap((m) => (m ? [m.name, m.source] : [])),
				...(Array.isArray(card.supportingMetrics) ? card.supportingMetrics : []).flatMap((m) => (m ? [m.name, m.source] : []))].filter(text);
			for (const p of prose) {
				const plain = p.replace(/`[^`]*`/g, '');
				const word = BANNED.find((re) => re.test(plain));
				need(!word, `card: "${p.slice(0, 40)}..." has a mechanism or AI word (${word})`);
				need(!/ - |--/.test(plain), `card: "${p.slice(0, 40)}..." has a spaced dash`);
			}
			if (text(card.brief) && Array.isArray(card.areas) && card.areas.every((a) => a && ['title', 'what', 'why', 'before', 'after'].every((k) => text(a[k])))
				&& Array.isArray(card.visuals) && card.visuals.every((v) => v && text(v.alt) && text(v.src) && text(v.look))) {
				const sampleSweep = rec.sweep && rec.sweep.findings && text(rec.sweep.tier)
					? rec.sweep
					: { tier: 'Feature', findings: { critical: 0, high: 0, medium: 0, low: 0 }, fixes: [] };
				const sampleTests = rec.tests && Number.isInteger(rec.tests.before) && Number.isInteger(rec.tests.after)
					? rec.tests
					: { before: 0, after: 0 };
				const renderLines = (ls) => ls.map((l) => (l.startsWith('|') || l.startsWith('![') ? l : l.split('\n').map((x) => wrap(x)).join('\n'))).join('\n');
				const sample = dualBody({ ...rec, buildTitle: text(rec.buildTitle) ? rec.buildTitle.trim() : 'Sample Build', sweep: sampleSweep, tests: sampleTests }, renderLines, ['### Summary']);
				const proseWords = dualProseWords(sample);
				const cap = dualProseMax(rec);
				need(proseWords <= cap, `card writes ${proseWords} words of prose above the folds, over ${cap}`);
			}
		}
	}
	const r = rec.release;
	if (r !== undefined || from21) {
		need(r && typeof r === 'object', 'release is missing: brand, headline, visualCaption, items and safety');
		if (r && typeof r === 'object') {
			for (const k of ['headline', 'safety']) need(text(r[k]), `release ${k} is missing`);
			need(r.visualCaption === undefined || text(r.visualCaption), 'release visualCaption is empty');
			need(Array.isArray(r.items) && r.items.length >= 1 && r.items.length <= 8 && r.items.every(text), 'release items is not a list of 1 to 8 plain lines');
			need(r.supportingItems === undefined || (Array.isArray(r.supportingItems) && r.supportingItems.length <= 8 && r.supportingItems.every(text)), 'release supportingItems is not a list of up to 8 plain lines');
			// The notes show the caption before the card's pictures; pictures with no caption would leave the section out.
			const pictures = rec.card && Array.isArray(rec.card.visuals) ? rec.card.visuals.length : 0;
			need(!from21 || !pictures || text(r.visualCaption), 'release visualCaption is missing: the notes caption the card visuals before showing them');
			for (const k of ['headline', 'visualCaption', 'safety']) need(r[k] === undefined || typeof r[k] === 'string', `release ${k} is not text`);
			const all = [r.headline, r.visualCaption, r.safety, ...(Array.isArray(r.items) ? r.items : []), ...(Array.isArray(r.supportingItems) ? r.supportingItems : [])].filter(text);
			for (const p of all) {
				const plain = p.replace(/`[^`]*`/g, '');
				need(!/--/.test(plain), `release: "${p.slice(0, 40)}..." has a double hyphen`);
				need(!/\n/.test(p), `release: "${p.slice(0, 40)}..." is more than one line`);
				const word = BANNED.find((re) => re.test(plain));
				need(!word, `release: "${p.slice(0, 40)}..." has a mechanism or AI word (${word})`);
			}
			for (const it of [...(Array.isArray(r.items) ? r.items : []), ...(Array.isArray(r.supportingItems) ? r.supportingItems : [])].filter(text)) need(it.length <= 240, `release: "${it.slice(0, 40)}..." is over 240 characters`);
		}
	}
	const v4Mode = opts.v4Mode || PR_BODY_V4_GATE_MODE;
	const v4Hits = v4GateProblems(rec, opts);
	if (v4Hits.length) {
		if (v4Mode === 'enforce') out.push(...v4Hits);
		else {
			const latchHits = v4Hits.filter((h) => h.includes(V4_ROLLBACK_FILE));
			if (latchHits.length) out.push(...latchHits);
			if (typeof opts.onV4Shadow === 'function') opts.onV4Shadow(v4Hits);
		}
	}
	const flowersMode = opts.flowersMode || FLOWERS_FIRST_GATE_MODE;
	const flowersHits = flowersFirstProblems(rec, opts);
	if (flowersHits.length) {
		if (flowersMode === 'enforce') out.push(...flowersHits);
		else if (typeof opts.onFlowersShadow === 'function') opts.onFlowersShadow(flowersHits);
		else if (typeof opts.onV4Shadow === 'function') opts.onV4Shadow(flowersHits);
	}
	return out;
}

// 1.58.0 (Intake #50 choice C, NG #64): the single-source Value Card is the default from this version: a Proof line, at most
// 3 Before and After rows, the lead Visuals under Summary, and Design decisions, Verification and Review in folds, unless
// the record says valueCard false or foldDetails false. A record of an earlier version renders as it always has.
const atLeast = (rec, major, minor) => { const [a, b] = String(rec && rec.version).split('.').map(Number); return a > major || (a === major && b >= minor); };
const cardOn = (rec) => rec.valueCard === true || (rec.valueCard === undefined && atLeast(rec, 1, 58));
const folded = (rec) => cardOn(rec) && rec.foldDetails !== false && atLeast(rec, 1, 58);
// The Ops ledger: the items marked rollback or humanCheck, as the PR table and the notes lines say them. A record that marks
// none writes nothing.
const marked = (rec) => (rec.items || []).some((it) => it && (it.rollback !== undefined || it.humanCheck !== undefined));
const opsLine = (rec, flag) => {
	const ids = rec.items.filter((it) => it[flag] === true).map((it) => it.id);
	return `${ids.length} of ${rec.items.length} items${ids.length ? `: ${ids.join(', ')}` : ''}`;
};

const valueCardProof =(rec) => `Proof: ${rec.sweep.tier.replace(/ \(.*\)$/, '')} review of ${rec.sweep.commit.slice(0, 12)}; tests ${rec.tests.before} before, ${rec.tests.after} after.`;

// The PR body audit's mechanism words (project/.claude/pr-body-audit.mjs), so a record cannot write a body it fails.
const BANNED = [/\bAI\b/, /\bagents?\b/i, /\bsubagents?\b/i, /\bclaude\b/i, /\banthropic\b/i, /\bswarm\b/i, /\bopus\b/i, /\bsonnet\b/i, /\bbuilders?\b/i, /\bcheckers?\b/i, /\bLLM\b/];

// Prose wrapped to the audit's 110 characters; a bullet's later lines are indented under it.
function wrap(line, width = 110) {
	// A retest line ("  - retest: <sha> <subject>") is read by line, so a wrapped one would lose its subject (K438).
	if (/^\s*- retest:/.test(line)) return line;
	const lead = /^(\s*- )/.exec(line)?.[1] || '';
	const pad = ' '.repeat(lead.length);
	const out = [];
	let cur = '';
	for (const w of line.slice(lead.length).split(' ')) {
		const start = out.length ? pad : lead;
		if (cur && (start + cur + ' ' + w).length > width) { out.push(start + cur); cur = w; } else cur = cur ? `${cur} ${w}` : w;
	}
	out.push((out.length ? pad : lead) + cur);
	return out.join('\n');
}

// K125: the record's Visuals section, as the PR body carries it (a fold after the review, or the fifth section) and as
// the notes carry it (after the known limits). Written by visuals.mjs; its lines are kept as written, never wrapped.
export function visualsBlock(rec, where) {
	const v = rec.visuals;
	if (!v) return '';
	// The section as visuals.mjs prints it, or its inner text: a heading or fold it was written with is taken off here.
	const body = String(v.body).replace(/\r\n/g, '\n').trim()
		.replace(/^<details>\s*\n\s*<summary>[^\n]*<\/summary>\n([\s\S]*?)\n<\/details>$/, '$1').replace(/^#{1,6}[ \t]*Visuals[ \t]*\n/, '').trim();
	if (where === 'notes') return `## Visuals\n\n${body}\n`;
	return v.fold ? `<details>\n<summary>${v.summary}</summary>\n\n${body}\n</details>\n` : `### Visuals\n\n${body}\n`;
}

// Text for outward notes as plain text (K472, K473): a whole ANSI escape sequence, then each control character (line
// breaks and tabs stay), C1 character and bidi mark taken out. The ranges are code points, so this file stays ASCII.
const STRIP = [[0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f], [0x61c, 0x61c], [0x200e, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069]];
const ANSI = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
export const clean = (value) => [...String(value ?? '').replace(ANSI, '')]
	.filter((ch) => !STRIP.some(([from, to]) => ch.codePointAt(0) >= from && ch.codePointAt(0) <= to)).join('');

/** The CHANGELOG entry, items grouped by kind in a fixed order. */
export function changelog(rec, opts = {}) {
	// EVT-0335 + BASE_COMPAT: a titled build heads its entry "<ver> - <Title> (<date>)" once dual format is active;
	// cardFormat "value" keeps "## <ver> - <date>" so origin/main's base-copy check passes on the cutover PR.
	const titled = rec.buildTitle && cardFormatOf(rec, opts) !== 'value';
	const head = titled ? `## ${rec.version} - ${rec.buildTitle} (${rec.date})` : `## ${rec.version} - ${rec.date}`;
	const lines = [head, '', rec.headline.trim(), ''];
	for (const [kind, heading] of Object.entries(KINDS)) {
		const items = rec.items.filter((it) => it.kind === kind);
		if (!items.length) continue;
		lines.push(`### ${heading}`);
		for (const it of items) lines.push(`- ${it.text.trim()}`);
		lines.push('');
	}
	return lines.join('\n');
}

// A metric line: a measured finite number carries its change and direction without ASCII bars; any other basis says what it is.
const plainNumber = (n) => String(Number(n.toFixed(4)));
function metricLine(m) {
	const unit = m.unit ? ` ${m.unit}` : '';
	if (!barMetric(m)) return `- **${m.name}:** ${m.before} to ${m.after}${unit} (${m.basis}: ${m.source})`;
	const d = m.after - m.before;
	return `- **${m.name}:** ${m.before} to ${m.after}${unit} (${d > 0 ? '+' : ''}${plainNumber(d)}${unit}, ${d > 0 ? 'up' : 'down'}; measured: ${m.source})`;
}

// PR Body v4 (dual audience): the human half (title, two-sentence brief, Visuals, numbered sections, safety), the exact
// boundary, then the Standard sections whole in one Catch-up record fold for the next reader that picks the work up.
function dualBody(rec, render, standard) {
	const { card, sweep: s } = rec;
	const f = s.findings;
	const fixes = s.fixes || [];
	const tested = fixes.filter((x) => x.test !== NO_TEST && x.test !== META_ONLY).length;
	const safety = (rec.release && rec.release.safety) || rec.upgrading || 'Run `install user` first, then `install project` in each project.';
	const out = [`## ${rec.buildTitle} (v${rec.version})`, '', card.brief.trim(), '', '### Visuals', ''];
	for (const v of card.visuals) out.push(`What to look at: ${v.look.trim()}`, '', `![${v.alt}](${v.src})`, '');
	const shownMetrics = (Array.isArray(card.metrics) ? card.metrics : []).filter((m) => !isFlatMetric(m));
	if (shownMetrics.length) out.push(...shownMetrics.map(metricLine), '');
	const shownSupporting = (Array.isArray(card.supportingMetrics) ? card.supportingMetrics : []).filter((m) => !isFlatMetric(m));
	if (shownSupporting.length) out.push('**Supporting metrics:**', '', ...shownSupporting.map(metricLine), '');
	card.areas.forEach((a, i) => {
		const areaLines = [`### ${i + 1}. ${a.title.trim()}`, '', `- What: ${a.what.trim()}`, `- Why: ${a.why.trim()}`, `- Before: ${a.before.trim()}`, `- After: ${a.after.trim()}`];
		if (typeof a.impact === 'string' && a.impact.trim()) areaLines.push(`- Impact: ${a.impact.trim()}`);
		out.push(...areaLines, '');
	});
	if (typeof card.allNonMetricJustification === 'string' && card.allNonMetricJustification.trim()) {
		out.push(`**Non-metric scope:** ${card.allNonMetricJustification.trim()}`, '');
	}
	out.push('### Safety checks and rollback', '',
		`- **Review:** ${s.tier.replace(/ \(.*\)$/, '')} review found ${f.critical} critical, ${f.high} high, ${f.medium} medium and ${f.low} low; ${fixes.length} fixed here, ${tested} with a named test; ${(s.deferred || []).length} deferred.`,
		`- **Tests:** ${rec.tests.before} before, ${rec.tests.after} after.`,
		`- **Upgrade and rollback:** ${safety.trim()}`,
		...(rec.limits ? [`- **Known limits:** ${rec.limits.trim()}`] : []), '',
		'**End Human Review**', '', '---', '', '**Start Agent Review**', '',
		'<details>', '<summary>Catch-up record</summary>', '');
	const receipts = [];
	const coverIds = card.areas.flatMap((a) => (Array.isArray(a.itemIds) ? a.itemIds : []));
	const noMetrics = Array.isArray(card.noMetricItems) ? card.noMetricItems : [];
	if (coverIds.length || noMetrics.length) {
		receipts.push('', '#### Machine receipts', '');
		for (const id of [...new Set(coverIds)]) receipts.push(`- Covers: \`${id}\``);
		for (const nm of noMetrics) {
			if (nm && nm.id && nm.category && nm.reason) receipts.push(`- No-metric: \`${nm.id}\` (${nm.category}): ${String(nm.reason).trim()}`);
		}
	}
	const tail = receipts.length ? `\n${render(receipts)}` : '';
	return `${render(out)}\n${render(standard).replace(/\n+$/, '')}${tail}\n</details>\n`;
}

/** The Standard PR body (rule:outward-acts), written from the record. */
export function prBody(rec, opts = {}) {
	const subject = rec.title.replace(/^[a-z]+: /, '');
	const rows = rec.items.filter((it) => it.where);
	const s = rec.sweep;
	const count = (list) => (list && list.length ? list.map((x) => `  - ${x}`).join('\n') : null);
	// Intake #50: a record with valueCard true says its proof in one line under the outcome, at most 110 characters.
	const proof = cardOn(rec) ? [valueCardProof(rec), ''] : [];
	const out = [`## ${rec.area}: ${subject}`, '', `${rec.headline.trim()} Releases as v${rec.version}.`, '', ...proof, '### Summary', '',
		'| Where | Before | After |', '|---|---|---|', ...rows.map((it) => `| ${it.where} | ${it.before} | ${it.after} |`), ''];
	const atDecisions = out.length;
	if ((rec.decisions || []).length) out.push('### Design decisions', '', ...rec.decisions.map((d) => `- **${d.decision}:** ${d.why}`), '');
	const atVerification = out.length;
	out.push('### Verification', '', ...rec.verification.map((v) => `- ${v}`), `- Tests: ${rec.tests.before} before, ${rec.tests.after} after${rec.tests.flips ? `; ${rec.tests.flips}` : ''}.`, '');
	// 1.58.0: the Ops ledger, a table (no bullet, so the Verification bullet count stays what it was) under the bullets.
	if (marked(rec)) out.push('| Ops ledger | Items |', '|---|---|', `| Rollback path | ${opsLine(rec, 'rollback')} |`, `| Human check | ${opsLine(rec, 'humanCheck')} |`, '');
	const atReview = out.length;
	out.push('### Review', '', `${s.tier} review of \`${s.commit}\`.`, '', '| Dimension | Result |', '|---|---|', ...s.dimensions.map((d) => `| ${d.name} | ${d.result} |`), '');
	const hc = (s.findings.critical || 0) + (s.findings.high || 0);
	const fixes = s.fixes || [];
	const hcFixes = fixes.filter((f) => ['critical', 'high'].includes(f.severity)).map(fixLine);
	const hcAccepted = (s.accepted || []).filter((a) => /^(high|critical)\b/i.test(String(a)));
	out.push(`- **High and critical findings:** ${hc ? `${hc}, each fixed here or accepted by the owner:\n${count([...hcFixes, ...hcAccepted]) || ''}` : 'none.'}`);
	// K105: the line says only what the rows hold; the verdict of each named test is CI's test check's to state.
	const meta = fixes.filter((f) => f.test === META_ONLY).length;
	const tested = fixes.filter((f) => f.test !== NO_TEST && f.test !== META_ONLY).length;
	out.push(`- **Fix tests:** ${tested} ${tested === 1 ? 'names' : 'name'} a test, its verdict in CI's test check; ${fixes.length - tested - meta} with ${NO_TEST}${meta ? `; ${meta} with ${META_ONLY}` : ''}.`);
	out.push(`- **Deferred:** ${count(s.deferred) ? `\n${count(s.deferred)}` : 'none.'}`);
	out.push(`- **Accepted risks:** ${count(s.accepted) ? `\n${count(s.accepted)}` : 'none.'}`);
	out.push('- **Secrets:** no secrets or account information in the diff.', '', `Version alignment: YES. ${rec.alignment || `v${rec.version} is the ${rec.level} release this build plans.`}`, '');
	const render = (lines) => lines.map((l) => (l.startsWith('|') || l.startsWith('![') ? l : l.split('\n').map((x) => wrap(x)).join('\n'))).join('\n');
	if (dualOn(rec, opts)) return dualBody(rec, render, out.slice(out.indexOf('### Summary')));
	if (!folded(rec)) {
		const text = render(out);
		return rec.visuals ? `${text}\n${visualsBlock(rec, 'pr')}` : text;
	}
	// The Value Card: the outcome, Proof and Summary, then the lead Visuals, with the three long sections in folds that name
	// them. The body audit reads each fold as its own ### section; the fix span and the Secrets line sit in the Review fold.
	const fold = (name, part) => (part.length ? ['<details>', `<summary>${name}</summary>`, '', ...part.slice(2), '</details>', ''] : []);
	const lead = rec.visuals ? `${visualsBlock(rec, 'pr')}\n` : '';
	return `${render(out.slice(0, atDecisions))}\n${lead}${lead ? '\n' : ''}${render([...fold('Design decisions', out.slice(atDecisions, atVerification)), ...fold('Verification', out.slice(atVerification, atReview)), ...fold('Review', out.slice(atReview))])}`;
}

/**
 * The release notes draft (E14, 1.35.0), in the shape of the kit's published notes: the headline, the level and the
 * alignment, what changed for projects, what stays in the kit (an item with reach "kit"), then upgrading and known
 * limits. Notes were drafted by hand until 1.34.0, and 1.34.0's went out only when the owner asked. Publishing stays
 * the owner's tap; release-check.mjs then reads that they are out.
 */
export function notes(rec, opts = {}) {
	if (rec.buildTitle) return notesV2(rec, opts);
	const bullet = (it) => `- ${clean(it.text).trim()}`;
	const projects = rec.items.filter((it) => it.reach !== 'kit');
	const kit = rec.items.filter((it) => it.reach === 'kit');
	const out = [`# ${releaseTitle(rec)}`, '', clean(rec.headline).trim(), '', `A ${rec.level} release.${rec.alignment ? ` ${clean(rec.alignment).trim()}` : ''}`, ''];
	// Intake #50: the value card's before and after lines, from the same strings the PR body's Summary table holds.
	const moved = cardOn(rec) ? rec.items.filter((it) => it.where) : [];
	if (moved.length) out.push(...moved.map((it) => `- ${clean(it.where).trim()}: ${clean(it.before).trim()} -> ${clean(it.after).trim()}`), '');
	if (projects.length) out.push('## What changed for projects', '', ...projects.map(bullet), '');
	if (kit.length) out.push('## What changed in the kit itself', '', 'These stay in the kit and are not installed into projects.', '', ...kit.map(bullet), '');
	// 1.58.0: the Ops ledger in plain lines, for a record that marks any item rollback or humanCheck.
	if (marked(rec)) out.push('## Operations check', '', `- Rollback path: ${clean(opsLine(rec, 'rollback'))}.`, `- Human check: ${clean(opsLine(rec, 'humanCheck'))}.`, '');
	out.push('## Upgrading', '', clean(rec.upgrading || 'Run `install user` first, then `install project` in each project.').trim(), '');
	if (rec.limits) out.push(`Known limits: ${clean(rec.limits).trim()}`, '');
	// E1 (build 21): the kit reports this release closes, so a project that sent one hears back.
	if (rec.reports && rec.reports.length) out.push(`Kit reports closed: ${rec.reports.map(clean).join(', ')}`, '');
	if (rec.visuals) out.push(clean(visualsBlock(rec, 'notes')));
	// One line per paragraph and bullet, as the published notes are: GitHub keeps a wrapped line's breaks.
	return out.join('\n');
}

/**
 * Release Notes v2 (EVT-0335, Brand Rule 4r): "# <Brand>: <Title> (v<ver>)", the headline, an unfolded Visuals section
 * whose caption comes before its image, what is new, Upgrading & safety, and a one-link footer. The brand comes from the
 * record or kit.config.json only (resolveBrand); none found throws, so nothing is published under a guessed name.
 * Args:
 *     rec: the build record, with a buildTitle
 *     opts: { root, repo } for resolveBrand
 * Returns:
 *     the notes text
 */
function notesV2(rec, { root, repo } = {}) {
	const brand = resolveBrand(rec, { root, repo });
	const r = rec.release || {};
	const out = [`# ${clean(brand)}: ${clean(rec.buildTitle)} (v${rec.version})`, '', clean(r.headline || rec.headline).trim(), ''];
	const visuals = (rec.card && Array.isArray(rec.card.visuals)) ? rec.card.visuals : [];
	if (visuals.length && r.visualCaption) out.push('## Visuals', '', clean(r.visualCaption).trim(), '', ...visuals.flatMap((v) => [`![${clean(v.alt)}](${clean(v.src)})`, '']));
	const items = Array.isArray(r.items) && r.items.length ? r.items : rec.items.map((it) => it.text);
	out.push("## What's new", '', ...items.map((t) => `- ${clean(t).trim()}`), '');
	const supporting = Array.isArray(r.supportingItems) ? r.supportingItems.filter((t) => typeof t === 'string' && t.trim()) : [];
	if (supporting.length) out.push('### Supporting changes', '', ...supporting.map((t) => `- ${clean(t).trim()}`), '');
	out.push('## Upgrading & safety', '', clean(r.safety || rec.upgrading || 'Run `install user` first, then `install project` in each project.').trim(), '');
	out.push(`Every change is listed in the [changelog](../../blob/v${rec.version}/CHANGELOG.md).`, '');
	return out.join('\n');
}

// The text of each row in <version>.next.jsonl that names a high, medium or critical finding and has no later "fixed: <text>" row.
function openAboveLow(root, version) {
	let rows = [];
	try { rows = fs.readFileSync(path.join(root, 'docs', 'builds', `${version}.next.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => { try { return String(JSON.parse(l).text || '').trim(); } catch { return ''; } }); } catch { return []; }
	const level = (t) => {
		const m = /\bsweep\s+([CHML])\d+\b/i.exec(t) || /\bsweep\s+(critical|high|medium|low)\b/i.exec(t) || /\((critical|high|medium|low)\b/i.exec(t) || /^(critical|high|medium|low)\b/i.exec(t);
		return m ? ({ c: 'critical', h: 'high', m: 'medium', l: 'low' }[m[1].toLowerCase()] || m[1].toLowerCase()) : '';
	};
	return rows.filter((t, i) => !/^fixed:/i.test(t) && /^(critical|high|medium)$/.test(level(t)) && !rows.slice(i + 1).some((r) => /^fixed:/i.test(r) && r.replace(/^fixed:\s*/i, '') === t));
}

// The repo's origin as "owner/name" (for the kit brand fallback), or undefined; a PR title is never read.
function originRepo(root) {
	const r = safeSpawn.gitRead(root, ['remote', 'get-url', 'origin'], { encoding: 'utf8' });
	const m = r.status === 0 && /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(r.stdout).trim());
	return m ? `${m[1]}/${m[2]}` : undefined;
}

const TEST_LINE = /^\s*test\(/;

/**
 * The test() lines of tests/*.test.mjs at merge-base(base, head) and at head, read from git blobs.
 *
 * Args:
 *     root: the repo folder
 *     base: the pull request's base ref (PR_BASE)
 *     head: its head ref (PR_HEAD)
 *
 * Returns:
 *     {mergeBase, head, before, after}, or {fault} when git cannot read them
 */
export function testCounts(root, base, head) {
	const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
	const git = (args) => safeSpawn.gitRead(root, ['--no-replace-objects', ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
	const shaOf = (ref) => { const r = git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]); return r.status === 0 ? r.stdout.trim() : null; };
	const fault = { fault: `the tests cannot be counted: PR_BASE ${base} and PR_HEAD ${head} are not both readable commits with a merge base` };
	const [b, h] = [shaOf(base), shaOf(head)];
	if (!b || !h) return fault;
	const mb = git(['merge-base', b, h]);
	if (mb.status !== 0) return fault;
	const count = (rev) => {
		const ls = git(['ls-tree', '-r', '--name-only', '-z', rev, '--', 'tests']);
		if (ls.status !== 0) return null;
		const files = ls.stdout.split('\0').filter((p) => TEST_PATH.test(p));
		const blobs = files.length ? catBatch(root, env, files.map((f) => `${rev}:${f}`)) : new Map();
		if (blobs === null) return null;
		return [...blobs.values()].reduce((n, t) => n + String(t || '').split('\n').filter((l) => TEST_LINE.test(l)).length, 0);
	};
	const mergeBase = mb.stdout.trim();
	const [before, after] = [count(mergeBase), count(h)];
	return before === null || after === null ? fault : { mergeBase, head: h, before, after };
}

// Each item that says "none: metadata-only" must name files this pull request changes; a rename keeps both of its names
// inside the allow list, so a file cannot be moved there from outside it.
function metaOnlyDiffProblems(root, rec, { mergeBase, head }) {
	const { items } = claimsMetaOnly(rec);
	if (!items.length) return [];
	const git = (args) => safeSpawn.gitRead(root, ['--no-replace-objects', ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
	const all = git(['diff', '--no-renames', '--name-only', '-z', mergeBase, head]);
	const moved = git(['diff', '-M', '--diff-filter=R', '--name-status', '-z', mergeBase, head]);
	if (all.status !== 0 || moved.status !== 0) return [`git diff failed, so the ${META_ONLY} files cannot be checked`];
	const changed = new Set(all.stdout.split('\0').filter(Boolean));
	// -z writes a rename as three fields: the status, the old name and the new one.
	const fields = moved.stdout.split('\0');
	const renames = [];
	for (let i = 0; i + 2 < fields.length; i += 3) renames.push([fields[i + 1], fields[i + 2]]);
	const out = [];
	for (const it of items) {
		for (const f of Array.isArray(it.files) ? it.files : []) {
			if (!changed.has(f)) out.push(`item ${it.id} says ${META_ONLY}, but base..HEAD does not change ${String(f).slice(0, 120)}`);
			for (const pair of renames) {
				const other = pair.includes(f) ? pair.find((p) => !metaOnlyAllowed(p)) : undefined;
				if (other) out.push(`item ${it.id} says ${META_ONLY}, but ${String(f).slice(0, 120)} is a rename with ${other.slice(0, 120)}, which is not in META_ONLY_ALLOW`);
			}
		}
	}
	return out;
}

// The commits since the previous v* tag before this version. PR_BASE is used only when no earlier tag
// exists, and only when that base is an ancestor of HEAD. An unreadable range, a failed log, an empty
// log, or a full-history log is a hook fault, and the notes stay required.
function releaseCommitRange(root, version, base) {
	const git = (args) => safeSpawn.gitRead(root, ['--no-replace-objects', ...args], { encoding: 'utf8' });
	const failed = (r) => !r || r.status !== 0 || r.error;
	const cur = semverParts(version);
	if (!cur) return { fault: true };
	const tags = git(['tag', '--list', 'v*', '--sort=-v:refname']);
	if (failed(tags)) return { fault: true };
	const before = (tv) => tv[0] < cur[0] || (tv[0] === cur[0] && (tv[1] < cur[1] || (tv[1] === cur[1] && tv[2] < cur[2])));
	for (const tag of String(tags.stdout || '').replace(/\r/g, '').split('\n').map((s) => s.trim()).filter(Boolean)) {
		const tv = semverParts(tag);
		if (!tv || !before(tv)) continue;
		const anc = git(['merge-base', '--is-ancestor', '--end-of-options', tag, 'HEAD']);
		if (!failed(anc)) return { range: `${tag}..HEAD` };
	}
	if (base) {
		const shown = git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
		if (failed(shown) || !String(shown.stdout || '').trim()) return { fault: true };
		const sha = String(shown.stdout).trim();
		const anc = git(['merge-base', '--is-ancestor', '--end-of-options', sha, 'HEAD']);
		if (failed(anc)) return { fault: true };
		return { range: `${sha}..HEAD` };
	}
	return { fault: true };
}
// The published notes of a 2.2.0 or later record pass the release notes audit, run over the record's own notes draft.
// A draft that cannot be written or audited is a problem, never a pass.
function notesAuditProblems(root, rec, { base = process.env.PR_BASE, optIn = false } = {}) {
	const ranged = releaseCommitRange(root, rec && rec.version, base);
	let hookFault = ranged.fault === true;
	let commits = [];
	if (!hookFault) {
		const git = safeSpawn.gitRead(root, ['--no-replace-objects', 'log', '--format=%B%x00', '--end-of-options', ranged.range], { encoding: 'utf8' });
		if (!git || git.status !== 0 || git.error) hookFault = true;
		else {
			commits = String(git.stdout || '').split('\0');
			if (commits.filter((c) => c.trim()).length === 0) hookFault = true;
		}
	}
	const decision = patchNotesSkip(rec, { commits, optIn: optIn || Boolean(rec && rec.releaseNotes === true), hookFault });
	emitShadowRow(process.env, 'shadow-evt-0473-patch-notes.jsonl', 'SHADOW_EVT_0473_PATCH_NOTES', {
		at: new Date().toISOString(), canary: process.env.KIT_SHADOW_CANARY === '1', verdict: decision.verdict, skipReason: decision.skipReason, hookFault,
	}, root);
	if (decision.skip) return { lines: [], hookFault };
	const audit = path.join(ROOT, 'user/skills/release-notes/audit.mjs');
	const dir = kitTemp.makeTemp('notes-audit-');
	try {
		const file = path.join(dir, 'notes.md');
		fs.writeFileSync(file, notes(rec, { root, repo: originRepo(root) }));
		const r = spawnSync(process.execPath, [audit, file, rec.version], { cwd: root, encoding: 'utf8', windowsHide: true });
		if (r.status === 0) return { lines: [], hookFault };
		const lines = String(r.stdout || '').split('\n').filter(Boolean);
		return { lines: (lines.length ? lines : [`exit ${r.status}: ${String(r.stderr || '').trim().split('\n').pop()}`]).map((l) => `release notes audit: ${l}`), hookFault };
	} catch (e) {
		return { lines: [`release notes audit could not run: ${String(e.message).split('\n')[0]}`], hookFault };
	} finally {
		kitTemp.removeTemp(dir);
	}
}

/**
 * The head ref the test count reads: PR_HEAD, else HEAD when a base is known and this is not CI.
 *
 * Args:
 *     base: the pull request's base ref, or none
 *     env: the environment to read (default process.env)
 *
 * Returns:
 *     the ref, or undefined when none can be derived
 */
export function derivedHead(base, env = process.env) {
	if (env.PR_HEAD) return env.PR_HEAD;
	return base && env.CI !== 'true' ? 'HEAD' : undefined;
}

// The 2.2.0 checks of check: the parity settings, the two test counts, the metadata-only files and the notes audit.
function retroProblems(root, rec, { base, inRepo, releaseNotes = false }) {
	const claimed = claimsMetaOnly(rec);
	const hasMetaOnly = claimed.items.length > 0 || claimed.fixes.length > 0;
	const out = [...parityState(root, base, { requireBase: hasMetaOnly }).faults];
	// R2: the head is derived, as verify.mjs derives it (PR_HEAD, else HEAD) once a base is known, so a local run that
	// names only PR_BASE counts the same tests CI does; CI itself must still set both.
	const head = derivedHead(base);
	if (!base || !head) {
		if (process.env.CI === 'true') out.push('ci-missing-env: CI needs PR_BASE and PR_HEAD to count the tests');
	} else if (inRepo) {
		const c = testCounts(root, base, head);
		if (c.fault) out.push(c.fault);
		else {
			for (const k of ['before', 'after']) if (rec.tests?.[k] !== c[k]) out.push(`tests.${k} is ${rec.tests?.[k]}, but the count of test() lines is ${c[k]} (run: node scripts/build-record.mjs --draft-counts)`);
			out.push(...metaOnlyDiffProblems(root, rec, c));
		}
	} else out.push('the tests cannot be counted outside a git repository');
	const audited = notesAuditProblems(root, rec, { base, optIn: releaseNotes });
	out.push(...audited.lines);
	out.notesHookFault = audited.hookFault === true;
	return out;
}

/**
 * The record for the version in VERSION, its path, and the checks against VERSION and CHANGELOG.md.
 * Args:
 *     root: the repo folder
 *     file: the record's path, or none for docs/builds/<version>.json
 *     opts.closeout: run the closeout check (K369); the CLI turns it on for check only
 * Returns:
 *     {at, rec, problems, notesHookFault}
 */
export function checkRepo(root, file, { closeout = true, base = process.env.PR_BASE, onV4Shadow, onFlowersShadow, flowersMode, releaseNotes = false } = {}) {
	let version;
	try {
		version = readPlainText(path.join(root, 'VERSION'), READ_PLAIN_MAX_VERSION).trim();
	} catch (e) {
		return { at: path.join(root, 'VERSION'), rec: null, problems: [`hookFault: cannot read VERSION (${(e && (e.code || e.message)) || 'unreadable'})`], notesHookFault: false };
	}
	if (!/^\d+\.\d+\.\d+$/.test(version)) {
		return { at: path.join(root, 'VERSION'), rec: null, problems: ['hookFault: VERSION is not a plain x.y.z version'], notesHookFault: false };
	}
	const at = file ? path.resolve(file) : path.join(root, 'docs', 'builds', `${version}.json`);
	let rec;
	try { rec = JSON.parse(fs.readFileSync(at, 'utf8')); } catch (e) { return { at, rec: null, problems: [`cannot read ${path.relative(root, at)}: ${e.message.split('\n')[0]}`], notesHookFault: false }; }
	const found = problems(rec, { root, repo: originRepo(root), base, onV4Shadow, onFlowersShadow, flowersMode });
	if (rec.version !== version) found.push(`the record is for ${rec.version}, VERSION says ${version}`);
	// The build 14 sweep: a row's severity and flags are typed, so a guard fix typed medium shipped with no test. In a
	// repo, each row's commit must resolve, and a row with no test may not change a guard or gate file.
	const inRepo = safeSpawn.gitRead(root, ['rev-parse', '--git-dir'], { encoding: 'utf8' }).status === 0;
	const gitNoReplace = (args) => safeSpawn.gitRead(root, ['--no-replace-objects', ...args], { encoding: 'utf8' });
	const headRef = process.env.PR_HEAD || 'HEAD';
	let range = null;
	if (inRepo && base) {
		const b = gitNoReplace(['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
		const h = gitNoReplace(['rev-parse', '--verify', '--quiet', '--end-of-options', `${headRef}^{commit}`]);
		const mb = b.status === 0 && h.status === 0 ? gitNoReplace(['merge-base', b.stdout.trim(), h.stdout.trim()]) : { status: 1 };
		if (mb.status === 0) range = { mergeBase: mb.stdout.trim(), head: h.stdout.trim() };
	}
	for (const f of (inRepo && rec.sweep && Array.isArray(rec.sweep.fixes) ? rec.sweep.fixes : [])) {
		if (!f || typeof f.commit !== 'string' || !f.commit.trim()) continue;
		const rev = gitNoReplace(['rev-parse', '--verify', '--quiet', '--end-of-options', `${f.commit}^{commit}`]);
		if (rev.status !== 0) { found.push(`fix ${f.id} commit ${f.commit} is not a commit here`); continue; }
		const fixSha = rev.stdout.trim();
		// Both names of a rename, and a merge's changes against its first parent, so neither hides a file.
		const shown = gitNoReplace(['show', '--no-renames', '-m', '--first-parent', '--name-only', '--format=', '--end-of-options', fixSha]);
		if (shown.status !== 0) { found.push(`fix ${f.id} commit ${f.commit} is not a commit here`); continue; }
		const files = shown.stdout.split('\n').filter(Boolean);
		if (!files.length) found.push(`fix ${f.id} commit ${f.commit} changes no files`);
		if (range) {
			const inHead = gitNoReplace(['merge-base', '--is-ancestor', fixSha, range.head]).status === 0;
			const inBase = gitNoReplace(['merge-base', '--is-ancestor', fixSha, range.mergeBase]).status === 0;
			if (!inHead || inBase) found.push(`fix ${f.id} commit ${f.commit} is not in ${base}..${headRef}`);
		}
		const guarded = files.filter((p) => GUARDED.test(p));
		if ((f.test === NO_TEST || f.test === META_ONLY) && guarded.length) found.push(`fix ${f.id} changes ${guarded.join(', ')}, a guard or gate file: mark it security and name its test`);
		const code = f.test === META_ONLY ? files.filter((p) => !metaOnlyAllowed(p)) : [];
		if (code.length) found.push(`fix ${f.id} says ${META_ONLY}, but its commit changes ${code.slice(0, 5).join(', ')}, which is not in META_ONLY_ALLOW`);
	}
	let notesHookFault = false;
	if (atLeast(rec, 2, 2)) {
		const retro = retroProblems(root, rec, { base, inRepo, releaseNotes });
		notesHookFault = retro.notesHookFault === true;
		found.push(...retro);
	}
	// K516: a file path an item names as its evidence must be one the build changed (base..HEAD), or the item cites work
	// this build did not do. A path the repo does not track, or text that is no path, is not read. Without a base (a
	// local run outside a pull request) nothing is compared.
	if (inRepo && base && Array.isArray(rec.items)) {
		const diff = gitNoReplace(['diff', '--name-only', '-z', '--end-of-options', `${base}..HEAD`]);
		const tracked = safeSpawn.gitRead(root, ['ls-files', '-z'], { encoding: 'utf8' });
		if (diff.status !== 0) found.push(`base ${base} is not a commit here, so the evidence paths cannot be compared with base..HEAD`);
		else {
			const changed = new Set(diff.stdout.split('\0').filter(Boolean));
			const held = new Set(tracked.stdout.split('\0').filter(Boolean));
			for (const it of rec.items) {
				for (const p of new Set(String((it && it.evidence) || '').match(/[\w.@-]+(?:\/[\w.@-]+)+/g) || [])) {
					if (held.has(p) && !changed.has(p)) found.push(`item ${it.id} evidence names ${p}, which base..HEAD did not change`);
				}
			}
		}
	}
	// K369 S1: a record with a sweep runs the closeout check, and its stderr lines are this check's problems.
	if (closeout && inRepo && rec.sweep) {
		const r = spawnSync(process.execPath, [CLOSEOUT, 'check', '--root', root], { cwd: root, encoding: 'utf8' });
		const lines = String(r.stderr).split('\n').filter(Boolean);
		if (r.status !== 0) found.push(...(lines.length ? lines : [`closeout check exited ${r.status}`]));
	}
	// K369 S5: a fix row takes its finding's severity from the closeout file, never its own.
	const co = findingsOf(root, version);
	// K516: the record's own counts of findings must equal the findings the closeout file lists, so no finding is declared
	// that nothing accounts for, and none is listed that the record does not count.
	if (co && rec.sweep && rec.sweep.findings && typeof rec.sweep.findings === 'object') {
		const declared = SEVERITIES.reduce((n, sev) => n + (Number.isInteger(rec.sweep.findings[sev]) ? rec.sweep.findings[sev] : 0), 0);
		if (declared !== co.size) found.push(`sweep.findings declares ${declared} finding(s) but the closeout file lists ${co.size}`);
	}
	if (co && rec.sweep && Array.isArray(rec.sweep.fixes)) {
		rec.sweep.fixes.forEach((f, i) => {
			if (!f) return;
			const id = f.id || `row ${i + 1}`;
			if (!f.finding || !co.has(f.finding)) found.push(`fix ${id} names no finding the closeout file lists`);
			else if (co.get(f.finding) !== f.severity) found.push(`fix ${id} is ${f.severity} but its finding ${f.finding} is ${co.get(f.finding)}: a fix row takes its finding's severity`);
		});
	}
	// B1-5 U6 (O1): "Accepted risks: none" while the build's next.jsonl still holds an open high, medium or critical row.
	if (!(rec.sweep && Array.isArray(rec.sweep.accepted) && rec.sweep.accepted.length)) {
		const open = openAboveLow(root, version);
		if (open.length) found.push(`${version}.next.jsonl holds ${open.length} open high, medium or critical row(s) but the record accepts no risks: fix each (a later "fixed: <text>" row) or accept it: ${open[0].slice(0, 80)}`);
	}
	const log = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n');
	const top = (log.split(/^(?=## \d)/m).find((part) => part.startsWith('## ')) || '').trimEnd();
	if (!found.length && top !== changelog(rec, { root }).trimEnd()) found.push(`the top CHANGELOG.md entry is not the one the record writes (run: node scripts/build-record.mjs changelog)`);
	return { at, rec, problems: found, notesHookFault };
}

/**
 * The tests of each plan unit as "<first test file in its Files cell>::<test name>" keys, in the plan's order, from its
 * Tests cell. A tester RECORD's "tests" names a test the plan lacks: it goes to notes, is not added, and is not a fault.
 * Args:
 *     planText: the plan's markdown text.
 *     records: [{name, text}] for each .jsonl hand-back in the records folder.
 * Returns:
 *     {items: [{unit, tests}], notes: [stderr lines], faults: [stderr lines, which make the run exit 1]}.
 */
export function fromPlan(planText, records) {
	const items = [];
	const faults = [];
	const notes = [];
	const keysOf = new Map();
	for (const u of planUnits(planText)) {
		const file = filesOf(u.files).find((f) => /^tests\//.test(f));
		if (!file) {
			faults.push(`unit ${u.id} has no test file in its Files cell, so its tests cannot be keyed`);
			continue;
		}
		const keys = testLines(u.tests).map((l) => `${file}::${testOf(l).name}`);
		keysOf.set(u.id, keys);
		items.push({ unit: u.id, tests: keys });
	}
	for (const { name, text } of records) {
		const r = check(text);
		if (!r.ok) {
			faults.push(`record ${name} is not a valid hand-back: ${r.errors.join('; ')}`);
			continue;
		}
		const role = r.roleLine || {};
		if (role.role !== 'tester' || role.tests === undefined) continue;
		if (!Array.isArray(role.tests) || !role.tests.every((k) => typeof k === 'string')) {
			faults.push(`record ${name} has a tests value that is not a list of test keys`);
			continue;
		}
		const unit = typeof role.unit === 'string' ? role.unit.trim() : '';
		const planned = keysOf.get(unit) || [];
		for (const key of role.tests) if (!planned.includes(key)) notes.push(`not in plan: ${unit} ${key}`);
	}
	return { items, notes, faults };
}

// --from-plan <plan.md> --records <folder>: the fromPlan result on stdout (JSON) and stderr; exit 2 on bad input.
function fromPlanMain(args) {
	if (args.length !== 3 || args[1] !== '--records') {
		process.stderr.write('usage: node scripts/build-record.mjs --from-plan <plan.md> --records <folder>\n');
		return 2;
	}
	let r;
	try {
		const planText = fs.readFileSync(args[0], 'utf8');
		const records = fs.readdirSync(args[2]).filter((n) => n.endsWith('.jsonl')).sort()
			.map((name) => ({ name, text: fs.readFileSync(path.join(args[2], name), 'utf8') }));
		r = fromPlan(planText, records);
	} catch (e) {
		process.stderr.write(`build-record --from-plan: ${e.message}\n`);
		return 2;
	}
	for (const n of r.notes) process.stderr.write(`${n}\n`);
	if (r.faults.length) {
		for (const f of r.faults) process.stderr.write(`${f}\n`);
		return 1;
	}
	process.stdout.write(`${JSON.stringify({ items: r.items }, null, 2)}\n`);
	return 0;
}

// --parity: the CI checks a pull request meets, run here from the base's own copy. The base's scripts, project, tests and user
// come out of git as a tar file written by git itself and unpacked by tar, never through a pipe or a text mode, so every byte
// (CR LF pairs, a Ctrl-Z) reaches the copy as committed. Exit 2 when the copy cannot be made, else the first failing check's code.
const PARITY_BASE = 'origin/main';
const TEST_PATH = /^tests\/.*\.test\.mjs$/;

// The names of the tests that run in one test file's text, as test-check.mjs reads them: a test( at the margin with a literal name,
// less one marked skip or todo. Strings, templates and comments are blanked by whyRule.codeLines first, so a test( inside
// one of those, or a /* inside a string, is not a test that runs (E-4).
export function executingNamesOf(text) {
	const raw = String(text).split('\n');
	const code = whyRule.codeLines(raw);
	const out = [];
	for (let i = 0; i < code.length; i++) {
		if (!/^test\(\s*(['"`])/.test(code[i])) continue;
		const m = /^test\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1([^\n]*)/.exec(raw[i]);
		if (!m) continue;
		const opt = /^\s*,\s*\{([^}]*)\}/.exec(m[3]);
		if (opt && /\b(skip|todo)\s*:(?!\s*false\b)/.test(opt[1])) continue;
		out.push(m[2].replace(/\\(.)/g, '$1'));
	}
	return out;
}

// Blobs by "<rev>:<path>" from ONE git cat-file --batch run, read as raw bytes: each answer is "<sha> blob <size>\n<bytes>\n", or
// "<name> missing\n". A spec that is missing (or no blob) maps to null; null is returned when git itself fails.
function catBatch(root, env, specs) {
	const r = spawnSync('git', ['-C', root, 'cat-file', '--batch'], { input: `${specs.join('\n')}\n`, env, windowsHide: true, maxBuffer: 1 << 28 });
	if (r.status !== 0 || !Buffer.isBuffer(r.stdout)) return null;
	const buf = r.stdout;
	const out = new Map();
	let at = 0;
	for (const spec of specs) {
		const nl = buf.indexOf(0x0a, at);
		if (nl < 0) return null;
		const m = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(buf.toString('latin1', at, nl));
		at = nl + 1;
		if (!m) { out.set(spec, null); continue; }
		const size = Number(m[2]);
		out.set(spec, m[1] === 'blob' ? buf.toString('utf8', at, at + size) : null);
		at += size + 1;
	}
	return out;
}

// The static test checks of the build record, from git alone (the same rules test-check.mjs runs in CI):
//   A7: each new test (at HEAD, not at the base) is named by an item's test or tests, or a sweep fix's test; each key an item names
//       is a test at HEAD, and when the record's sweep commit is a commit, one the sweep already had.
//   E-4: each id in the record's mustCoverIds is a whole token in the name of a test that runs, in any tests/*.test.mjs at HEAD.
// A repo with no build record for its VERSION at HEAD has nothing to check. Returns the findings as text lines.
export function staticParity(root, env, base = PARITY_BASE) {
	const git = (args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env, windowsHide: true, maxBuffer: 1 << 28 });
	const ver = git(['show', 'HEAD:VERSION']);
	if (ver.status !== 0 || !/^[0-9A-Za-z.+-]+$/.test(ver.stdout.trim())) return [];
	const version = ver.stdout.trim();
	const rec = git(['show', `HEAD:docs/builds/${version}.json`]);
	if (rec.status !== 0) return [];
	let j;
	try { j = JSON.parse(rec.stdout); } catch (e) { return [`A7 docs/builds/${version}.json: the build record is not JSON (${e.message.split('\n')[0]})`]; }
	if (!j || typeof j !== 'object') return [];
	const items = Array.isArray(j.items) ? j.items.filter((i) => i && typeof i === 'object') : [];
	const fixes = j.sweep && Array.isArray(j.sweep.fixes) ? j.sweep.fixes.filter((f) => f && typeof f === 'object') : [];
	const must = Array.isArray(j.mustCoverIds) ? j.mustCoverIds.filter((x) => typeof x === 'string' && x.trim()) : [];
	const sweepSha = j.sweep && /^[0-9a-f]{40}$/.test(String(j.sweep.commit || '')) && git(['cat-file', '-e', `${j.sweep.commit}^{commit}`]).status === 0 ? j.sweep.commit : null;
	const itemKeys = [...new Set(items.flatMap((i) => [i.test, ...(Array.isArray(i.tests) ? i.tests : [])]).filter((k) => typeof k === 'string' && k !== META_ONLY))];
	const named = new Set([...itemKeys, ...fixes.map((f) => f.test).filter((k) => typeof k === 'string')]);
	const split = (key) => { const c = key.indexOf('::'); return c > 0 && c + 2 < key.length ? { file: key.slice(0, c), name: key.slice(c + 2) } : null; };
	const realKey = (key) => { const s = split(key); return s && TEST_PATH.test(s.file) && !s.file.split('/').includes('..') ? s : null; };
	const changed = git(['diff', '--name-only', '-z', '--end-of-options', base, 'HEAD', '--', 'tests']).stdout.split('\0').filter((p) => TEST_PATH.test(p));
	const allTests = must.length ? git(['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', 'tests']).stdout.split('\0').filter((p) => TEST_PATH.test(p)) : [];
	// Every blob either check needs, asked for once.
	const specs = new Set();
	for (const f of changed) { specs.add(`HEAD:${f}`); specs.add(`${base}:${f}`); }
	for (const fx of fixes) { const fk = typeof fx.test === 'string' && fx.test !== NO_TEST && fx.test !== META_ONLY ? realKey(fx.test) : null; if (fk) specs.add(`HEAD:${fk.file}`); }
	for (const k of itemKeys) { const s = realKey(k); if (s) { specs.add(`HEAD:${s.file}`); if (sweepSha) specs.add(`${sweepSha}:${s.file}`); } }
	for (const f of allTests) specs.add(`HEAD:${f}`);
	const blobs = specs.size ? catBatch(root, env, [...specs]) : new Map();
	if (blobs === null) return ['A7 git cat-file --batch failed, so the test names could not be read'];
	const namesAt = (spec) => { const t = blobs.get(spec); return t === undefined || t === null ? null : new Set(executingNamesOf(t)); };
	const parsedAt = (spec) => { const t = blobs.get(spec); return t === undefined || t === null ? null : whyRule.tests(t); };
	const hasParsed = (m, name) => !!m && (m.has(name) || [...m.loops].some((l) => new RegExp(`^${l.split(/\$\{[^}]*\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?')}$`).test(name)));
	const faults = [];
	for (const f of changed) {
		const now = parsedAt(`HEAD:${f}`);
		const was = parsedAt(`${base}:${f}`) || new Map();
		for (const name of now ? now.keys() : []) if (!was.has(name) && !named.has(`${f}::${name}`)) faults.push(`A7 ${f}::${name}: a new test the build record does not name: name it under the item or sweep fix it serves`);
	}
	for (const k of itemKeys) {
		const s = realKey(k);
		if (!s || !hasParsed(parsedAt(`HEAD:${s.file}`), s.name)) { faults.push(`A7 ${k}: names no test at HEAD: name a test the file holds`); continue; }
		if (sweepSha && !hasParsed(parsedAt(`${sweepSha}:${s.file}`), s.name)) faults.push(`A7 ${k}: a test added after the sweep: name it under its fix row`);
	}
	// A5 (static): each fix row's test is a test that runs at HEAD, in a file this change adds or changes. NO_TEST and META_ONLY
	// rows are kept as they are; a skip or todo test is not a test that runs.
	for (const fx of fixes) {
		const k = fx.test;
		if (typeof k !== 'string' || k === NO_TEST || k === META_ONLY) continue;
		const id = typeof fx.id === 'string' ? fx.id : '?';
		const s = realKey(k);
		if (!s) { faults.push(`A5 ${id}: "${k.slice(0, 120)}" is not a tests/*.test.mjs::name key`); continue; }
		const ran = namesAt(`HEAD:${s.file}`);
		if (ran === null) { faults.push(`A5 ${id}: ${s.file} is not a test file at HEAD`); continue; }
		if (!changed.includes(s.file)) { faults.push(`A5 ${id}: ${k}: not added or changed here: name a test this change adds or changes`); continue; }
		if (ran.has(s.name)) continue;
		const parsed = parsedAt(`HEAD:${s.file}`);
		if (parsed && parsed.has(s.name)) faults.push(`A5 ${id}: ${k}: the test is skipped, todo or not at the margin, so it does not run`);
		else if (!hasParsed(parsed, s.name)) faults.push(`A5 ${id}: ${k}: names no test at HEAD`);
	}
	if (must.length) {
		const names = allTests.flatMap((f) => [...(namesAt(`HEAD:${f}`) || [])]);
		for (const id of must) {
			const token = new RegExp(`(^|[^A-Za-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`);
			if (!names.some((n) => token.test(n))) faults.push(`E-4 ${id}: no test that runs has this id in its name (a skipped, todo or commented test does not count)`);
		}
	}
	return faults;
}

function parityMain(args) {
	const root = process.env.KIT_RECORD_ROOT ? path.resolve(process.env.KIT_RECORD_ROOT) : ROOT;
	const opt = {};
	for (let i = 0; i < args.length; i++) {
		if (['--body', '--title', '--number'].includes(args[i]) && args[i + 1] !== undefined) opt[args[i].slice(2)] = args[++i];
		else { process.stderr.write('usage: node scripts/build-record.mjs --parity [--body <file> [--title <t>] [--number <n>]]\n'); return 2; }
	}
	const dir = kitTemp.makeTemp('parity-');
	try {
		const tar = path.join(dir, 'base.tar');
		const copy = path.join(dir, 'base');
		fs.mkdirSync(copy);
		// A replace ref would hand the PR's own blob back as the base's (the build 17 sweep).
		const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
		const arch = spawnSync('git', ['-C', root, 'archive', '--format=tar', '-o', tar, PARITY_BASE, 'scripts', 'project', 'tests', 'user'], { encoding: 'utf8', env, windowsHide: true });
		if (arch.status !== 0) { process.stderr.write(`build-record --parity: git archive of ${PARITY_BASE} failed: ${String(arch.stderr).trim()}\n`); return 2; }
		// tar runs inside the copy on a relative path: Git for Windows' tar reads "D:" in a Windows path as a host (PR 53).
		const unpack = spawnSync('tar', ['-xf', path.join('..', 'base.tar')], { cwd: copy, encoding: 'utf8', windowsHide: true });
		if (unpack.status !== 0) { process.stderr.write(`build-record --parity: tar could not unpack the base copy: ${String(unpack.error ? unpack.error.message : unpack.stderr).trim()}\n`); return 2; }
		const run = (script, scriptArgs, extra = {}) => {
			const r = spawnSync(process.execPath, [script, ...scriptArgs], { cwd: root, encoding: 'utf8', env: { ...process.env, KIT_RECORD_ROOT: root, PR_BASE: PARITY_BASE, PR_HEAD: 'HEAD', ...extra }, windowsHide: true });
			process.stdout.write(String(r.stdout || ''));
			process.stderr.write(String(r.stderr || ''));
			return r.status === null ? 2 : r.status;
		};
		const baseBuild = path.join(copy, 'scripts', 'build-record.mjs');
		let code = run(baseBuild, ['check']);
		// The static A7 and E-4 pass, read from git in one batched cat-file; every finding is named on stderr.
		const found = staticParity(root, env);
		if (found.length) { process.stderr.write(`${found.map((l) => `build-record --parity: ${l}`).join('\n')}\n`); code = code || 1; }
		if (opt.body === undefined) return code;
		const lean = !/^### (Summary|Visuals)$/m.test(fs.readFileSync(opt.body, 'utf8').replace(/\r\n?/g, '\n'));
		const audit = lean ? 'pr-body-audit-lean.mjs' : 'pr-body-audit.mjs';
		const baseAudit = path.join(copy, 'project', '.claude', audit);
		const auditCode = run(fs.existsSync(baseAudit) ? baseAudit : path.join(root, 'project', '.claude', audit), [opt.body, opt.title || '', opt.number || '']);
		code = code || auditCode;
		const moved = spawnSync('git', ['-C', root, 'diff', '--quiet', PARITY_BASE, 'HEAD', '--', 'VERSION'], { env, windowsHide: true }).status !== 0;
		return moved ? (code || run(baseBuild, ['body', opt.body])) : code;
	} finally {
		kitTemp.removeTemp(dir);
	}
}

// The base a static parity run may trust: origin/main's tracking ref, or the SHA `git ls-remote -- origin refs/heads/main` reports
// (never asked when offline). A named base must be that ref or one of those two SHAs: a bare main when origin/main exists, HEAD,
// a branch or any other SHA is refused, so a local ref cannot move the base under the check (#225-C2).
// Returns { ok: true, sha } or { ok: false, problem }; the caller exits 2 on a problem.
export function resolveTrustedParityBase(root, { base, offline = false, env = process.env } = {}) {
	const genv = { ...env, GIT_NO_REPLACE_OBJECTS: '1' };
	const g = (args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env: genv, windowsHide: true, timeout: 20000 });
	const commitOf = (ref) => { const r = g(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]); const out = r.status === 0 ? String(r.stdout).trim() : ''; return /^[0-9a-f]{40}$/.test(out) ? out : ''; };
	const tracking = commitOf('refs/remotes/origin/main');
	let remote = '';
	if (!offline) {
		const r = g(['ls-remote', '--', 'origin', 'refs/heads/main']);
		const m = r.status === 0 ? /^([0-9a-f]{40})\trefs\/heads\/main$/m.exec(String(r.stdout)) : null;
		remote = m ? m[1] : '';
	}
	const trusted = new Set([tracking, remote].filter(Boolean));
	if (!trusted.size) return { ok: false, problem: 'no trusted base: there is no origin/main ref, and no remote answer for refs/heads/main' };
	const want = base === undefined || base === 'origin/main' || base === 'refs/remotes/origin/main' ? (tracking || remote) : String(base);
	if (/^[0-9a-f]{40}$/i.test(want)) {
		const sha = want.toLowerCase();
		if (!trusted.has(sha)) return { ok: false, problem: `base ${sha.slice(0, 12)} is not origin/main or the remote's refs/heads/main` };
		if (!commitOf(sha)) return { ok: false, problem: `base ${sha.slice(0, 12)} is not a commit here: fetch origin` };
		return { ok: true, sha };
	}
	return { ok: false, problem: `base "${want.slice(0, 60)}" is not origin/main or a full SHA of it (a bare main, HEAD and other refs are refused)` };
}

// --parity-static [--base <trusted>] [--offline]: the record's static A5, A7 and E-4 checks from git alone, with no tar copy.
function parityStaticMain(args) {
	let base;
	let offline = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--base' && args[i + 1] !== undefined && base === undefined) base = args[++i];
		else if (args[i] === '--offline') offline = true;
		else { process.stderr.write('usage: node scripts/build-record.mjs --parity-static [--base <trusted>] [--offline]\n'); return 2; }
	}
	const root = process.env.KIT_RECORD_ROOT ? path.resolve(process.env.KIT_RECORD_ROOT) : ROOT;
	const trust = resolveTrustedParityBase(root, { base, offline });
	if (!trust.ok) { process.stderr.write(`build-record --parity-static: ${trust.problem}\n`); return 2; }
	const found = staticParity(root, { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' }, trust.sha);
	if (found.length) { process.stderr.write(`${found.map((l) => `build-record --parity-static: ${l}`).join('\n')}\n`); return 1; }
	process.stdout.write(`build-record --parity-static: A5, A7 and E-4 hold against ${trust.sha.slice(0, 12)}\n`);
	return 0;
}

// --sync-tests [<record>] [--base <trusted>] [--offline] [--write]: names this change's new tests in the record.
//   A new test whose name holds a sweep fix's id or finding as a whole token (F1 never matches F10) becomes that fix row's test,
//   when the row has none that runs. Other new tests go to the one item that already names a test of the same file, only when
//   the sweep commit already had the test; a test added after the sweep is reported as skippedPostSweep and never put in an
//   item (A7). Valid rows, NO_TEST and META_ONLY rows are kept. Without --write the report is printed and nothing changes.
function syncTestsMain(args) {
	let recFile = null;
	let base;
	let offline = false;
	let write = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--base' && args[i + 1] !== undefined && base === undefined) base = args[++i];
		else if (args[i] === '--offline') offline = true;
		else if (args[i] === '--write') write = true;
		else if (!args[i].startsWith('-') && recFile === null) recFile = args[i];
		else { process.stderr.write('usage: node scripts/build-record.mjs --sync-tests [<record>] [--base <trusted>] [--offline] [--write]\n'); return 2; }
	}
	const root = process.env.KIT_RECORD_ROOT ? path.resolve(process.env.KIT_RECORD_ROOT) : ROOT;
	const fail = (m) => { process.stderr.write(`build-record --sync-tests: ${m}\n`); return 2; };
	const trust = resolveTrustedParityBase(root, { base, offline });
	if (!trust.ok) return fail(trust.problem);
	const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
	const git = (a) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8', env, windowsHide: true, maxBuffer: 1 << 28 });
	let at = recFile ? path.resolve(recFile) : null;
	if (!at) {
		const ver = git(['show', 'HEAD:VERSION']);
		if (ver.status !== 0 || !/^\d+\.\d+\.\d+$/.test(ver.stdout.trim())) return fail('VERSION at HEAD is not a plain x.y.z version');
		at = path.join(root, 'docs', 'builds', `${ver.stdout.trim()}.json`);
	}
	const st = fs.lstatSync(at, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return fail(`${at} is not a plain file`);
	const raw = fs.readFileSync(at, 'utf8');
	let rec;
	try { rec = JSON.parse(raw); } catch (e) { return fail(`the record is not JSON (${e.message.split('\n')[0]})`); }
	if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return fail('the record is not a JSON object');
	const items = Array.isArray(rec.items) ? rec.items.filter((i) => i && typeof i === 'object') : [];
	const fixes = rec.sweep && Array.isArray(rec.sweep.fixes) ? rec.sweep.fixes.filter((f) => f && typeof f === 'object') : [];
	const sweepSha = rec.sweep && /^[0-9a-f]{40}$/.test(String(rec.sweep.commit || '')) && git(['cat-file', '-e', `${rec.sweep.commit}^{commit}`]).status === 0 ? rec.sweep.commit : null;
	const diff = git(['diff', '--name-only', '-z', '--end-of-options', trust.sha, 'HEAD', '--', 'tests']);
	if (diff.status !== 0) return fail(`git diff failed: ${String(diff.stderr).trim()}`);
	const changed = diff.stdout.split('\0').filter((p) => TEST_PATH.test(p)).sort();
	const specs = [];
	for (const f of changed) { specs.push(`HEAD:${f}`, `${trust.sha}:${f}`); if (sweepSha) specs.push(`${sweepSha}:${f}`); }
	const blobs = specs.length ? catBatch(root, env, specs) : new Map();
	if (blobs === null) return fail('git cat-file --batch failed');
	const parsedAt = (spec) => { const t = blobs.get(spec); return t === undefined || t === null ? null : whyRule.tests(t); };
	const newKeys = [];
	const runs = new Map();
	for (const f of changed) {
		const text = blobs.get(`HEAD:${f}`);
		if (typeof text !== 'string') continue;
		const now = parsedAt(`HEAD:${f}`);
		const was = parsedAt(`${trust.sha}:${f}`) || new Map();
		const exec = new Set(executingNamesOf(text));
		runs.set(f, exec);
		for (const name of [...now.keys()].sort()) if (!was.has(name) && exec.has(name)) newKeys.push(`${f}::${name}`);
	}
	const runsKey = (k) => { const c = k.indexOf('::'); const s = runs.get(k.slice(0, c)); return !!s && s.has(k.slice(c + 2)); };
	const named = new Set([...items.flatMap((i) => [i.test, ...(Array.isArray(i.tests) ? i.tests : [])]), ...fixes.map((f) => f.test)].filter((k) => typeof k === 'string'));
	const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const tokenIn = (id, name) => new RegExp(`(?<![A-Za-z0-9._-])${esc(id)}(?![A-Za-z0-9._-])`).test(name);
	// A fix row needs a test when its own does not run: missing, a bad key, or a skip. NO_TEST and META_ONLY rows are valid as they are.
	const needs = (f) => typeof f.test !== 'string' || (f.test !== NO_TEST && f.test !== META_ONLY && !(TEST_KEY.test(f.test) && runsKey(f.test)));
	const out = { fixes: [], items: [], skippedPostSweep: [], unmatched: [] };
	const used = new Set();
	for (const f of fixes) {
		if (!needs(f)) continue;
		const ids = [f.id, f.finding].filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
		const hit = newKeys.filter((k) => !named.has(k) && !used.has(k) && ids.some((id) => tokenIn(id, k.slice(k.indexOf('::') + 2))));
		if (hit.length === 1) { used.add(hit[0]); out.fixes.push({ id: f.id, test: hit[0] }); }
		else if (hit.length > 1) out.unmatched.push(...hit.map((k) => `${k} (several tests name fix ${f.id})`));
	}
	const owner = (file) => { const who = items.filter((i) => (Array.isArray(i.tests) ? i.tests : []).some((t) => typeof t === 'string' && t.startsWith(`${file}::`))); return who.length === 1 ? who[0] : null; };
	for (const k of newKeys) {
		if (named.has(k) || used.has(k)) continue;
		const c = k.indexOf('::');
		const file = k.slice(0, c);
		if (sweepSha && !hasName(parsedAt(`${sweepSha}:${file}`), k.slice(c + 2))) { out.skippedPostSweep.push(k); continue; }
		const it = owner(file);
		if (it) { out.items.push({ id: it.id, test: k }); used.add(k); } else out.unmatched.push(k);
	}
	if (write) {
		for (const x of out.fixes) fixes.find((f) => f.id === x.id).test = x.test;
		for (const x of out.items) { const it = items.find((i) => i.id === x.id); it.tests = [...it.tests, x.test]; }
		const unit = /\n\t"/.test(raw) ? '\t' : 2;
		fs.writeFileSync(at, `${JSON.stringify(rec, null, unit)}${raw.endsWith('\n') ? '\n' : ''}`);
	}
	process.stdout.write(`${JSON.stringify({ written: write, ...out }, null, 2)}\n`);
	return 0;
}
// A parsed test map holds the name, or a loop template that matches it.
function hasName(m, name) {
	return !!m && (m.has(name) || [...m.loops].some((l) => new RegExp(`^${l.split(/\$\{[^}]*\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*?')}$`).test(name)));
}

// --draft-tests: new test names on origin/main..HEAD, mapped to plan units by a disjoint Files cell, else unmapped.
// A kit-unit-close.jsonl in the git common dir limits which units may receive a test. A closeout file maps a name
// that contains one of its finding ids onto fixes first.
function draftTestsMain(args) {
	let planPath = null;
	let closeoutPath = null;
	const validFlagVal = (v) => typeof v === 'string' && v.trim() !== '' && !v.startsWith('-');
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--plan' && planPath === null && validFlagVal(args[i + 1])) planPath = args[++i];
		else if (args[i] === '--closeout' && closeoutPath === null && validFlagVal(args[i + 1])) closeoutPath = args[++i];
		else {
			process.stderr.write('usage: node scripts/build-record.mjs --draft-tests [--plan <plan.md>] [--closeout <file>]\n');
			return 2;
		}
	}
	const root = process.env.KIT_RECORD_ROOT ? path.resolve(process.env.KIT_RECORD_ROOT) : ROOT;
	const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
	const git = (gitArgs) => spawnSync('git', ['-C', root, ...gitArgs], { encoding: 'utf8', env, windowsHide: true, maxBuffer: 1 << 28 });
	const diff = git(['diff', '--name-only', '-z', '--end-of-options', PARITY_BASE, 'HEAD', '--', 'tests']);
	if (diff.status !== 0) {
		process.stderr.write(`build-record --draft-tests: git diff failed: ${String(diff.stderr).trim()}\n`);
		return 2;
	}
	const changed = diff.stdout.split('\0').filter((p) => TEST_PATH.test(p)).sort();
	const specs = [];
	for (const f of changed) { specs.push(`HEAD:${f}`); specs.push(`${PARITY_BASE}:${f}`); }
	const blobs = specs.length ? catBatch(root, env, specs) : new Map();
	if (blobs === null) {
		process.stderr.write('build-record --draft-tests: git cat-file --batch failed\n');
		return 2;
	}
	const namesOf = (spec) => {
		const t = blobs.get(spec);
		return t ? whyRule.tests(t) : new Map();
	};
	const newKeys = [];
	for (const f of changed) {
		const now = namesOf(`HEAD:${f}`);
		const was = namesOf(`${PARITY_BASE}:${f}`);
		for (const name of [...now.keys()].sort()) if (!was.has(name)) newKeys.push(`${f}::${name}`);
	}
	newKeys.sort();
	let units = [];
	if (planPath) {
		let planText;
		try { planText = fs.readFileSync(planPath, 'utf8'); }
		catch (e) {
			process.stderr.write(`build-record --draft-tests: cannot read the plan: ${e.message}\n`);
			return 2;
		}
		try { units = planUnits(planText); }
		catch (e) {
			process.stderr.write(`build-record --draft-tests: ${e.message}\n`);
			return 2;
		}
	}
	let eligible = null;
	const common = git(['rev-parse', '--git-common-dir']);
	if (common.status === 0) {
		const commonDir = path.resolve(root, common.stdout.trim());
		const closeLog = path.join(commonDir, 'kit-unit-close.jsonl');
		const st = fs.lstatSync(closeLog, { throwIfNoEntry: false });
		if (st) {
			if (st.isSymbolicLink() || !st.isFile()) {
				process.stderr.write('build-record --draft-tests: kit-unit-close.jsonl is not a plain file\n');
				return 2;
			}
			let rawClose;
			try { rawClose = fs.readFileSync(closeLog, 'utf8'); } catch (e) {
				process.stderr.write(`build-record --draft-tests: cannot read kit-unit-close.jsonl: ${e.message}\n`);
				return 2;
			}
			const key = readRedRunKey([root, path.dirname(commonDir), process.cwd()]);
			eligible = new Set();
			const closeLines = rawClose.split(/\r?\n/);
			for (let i = 0; i < closeLines.length; i++) {
				const line = closeLines[i].trim();
				if (!line) continue;
				let row;
				try { row = JSON.parse(line); } catch {
					process.stderr.write(`build-record --draft-tests: kit-unit-close.jsonl line ${i + 1} is corrupt JSON\n`);
					return 2;
				}
				if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.unit !== 'string' || !row.unit.trim()) {
					process.stderr.write(`build-record --draft-tests: kit-unit-close.jsonl line ${i + 1} is invalid\n`);
					return 2;
				}
				if (key !== null && !verifyProofRow(row, key)) continue;
				if (typeof row.head !== 'string' || !/^[0-9a-f]{40}$/i.test(row.head) || !shaIsAncestor(root, row.head)) continue;
				eligible.add(row.unit.trim());
			}
		}
	}
	const normDraftPath = (f) => path.posix.normalize(String(f || '').trim().replace(/\\/g, '/')).replace(/^(\.\/)+/, '');
	const owners = new Map();
	for (const u of units) {
		const seenFiles = new Set();
		for (const f of filesOf(u.files)) {
			const p = normDraftPath(f);
			if (!p || p === '.' || seenFiles.has(p)) continue;
			seenFiles.add(p);
			if (!owners.has(p)) owners.set(p, []);
			const list = owners.get(p);
			if (!list.includes(u.id)) list.push(u.id);
		}
	}
	const used = new Set();
	const fixes = [];
	if (closeoutPath) {
		let co = null;
		try { co = JSON.parse(fs.readFileSync(closeoutPath, 'utf8')); } catch (e) {
			process.stderr.write(`build-record --draft-tests: cannot read the closeout: ${e.message}\n`);
			return 2;
		}
		if (!co || typeof co !== 'object' || Array.isArray(co)) {
			process.stderr.write('build-record --draft-tests: closeout is not a JSON object\n');
			return 2;
		}
		const ids = [...new Set(
			(Array.isArray(co.findings) ? co.findings : [])
				.filter((f) => f && typeof f.id === 'string' && f.id.trim())
				.map((f) => f.id.trim()),
		)].sort((a, b) => b.length - a.length || a.localeCompare(b));
		for (const key of newKeys) {
			const name = key.slice(key.indexOf('::') + 2);
			let matched = false;
			for (const cand of ids) {
				const re = new RegExp(`(?<![A-Za-z0-9._-])${cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9._-])`);
				if (!re.test(name)) continue;
				fixes.push({ id: cand, finding: cand, test: key });
				matched = true;
			}
			if (matched) used.add(key);
		}
	}
	const byUnit = new Map();
	const unmapped = [];
	for (const key of newKeys) {
		if (used.has(key)) continue;
		const file = normDraftPath(key.slice(0, key.indexOf('::')));
		const who = owners.get(file) || [];
		if (who.length === 1 && (!eligible || eligible.has(who[0]))) {
			const id = who[0];
			if (!byUnit.has(id)) byUnit.set(id, []);
			byUnit.get(id).push(key);
		} else unmapped.push(key);
	}
	const items = [...byUnit.keys()].sort().map((id) => ({ id, tests: byUnit.get(id).slice().sort() }));
	const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
	fixes.sort((a, b) => cmp(a.id, b.id) || cmp(a.test, b.test));
	unmapped.sort();
	process.stdout.write(`${JSON.stringify({ items, fixes, unmapped }, null, 2)}\n`);
	return 0;
}

// Prior-main tag parity (>= 2.2.1; v2.2.0 was intentionally untagged due to red main CI) + docs/untagged-allowlist.json.
function parseAllowlist(raw, label) {
	const faults = [];
	if (raw === null || raw === undefined) return { map: {}, faults };
	if (Buffer.byteLength(raw, 'utf8') > UNTAGGED_ALLOWLIST_MAX_BYTES) {
		return { map: {}, faults: [`${label} exceeds ${UNTAGGED_ALLOWLIST_MAX_BYTES} bytes`] };
	}
	if (!/^[\x09\x0a\x0d\x20-\x7e]*$/.test(raw)) {
		return { map: {}, faults: [`${label} holds non-ASCII characters`] };
	}
	let obj;
	try { obj = JSON.parse(raw); } catch { return { map: {}, faults: [`${label} is corrupt JSON`] }; }
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
		return { map: {}, faults: [`${label} must be a JSON object`] };
	}
	const map = {};
	for (const [ver, entry] of Object.entries(obj)) {
		if (!/^\d+\.\d+\.\d+$/.test(ver)) { faults.push(`${label}: key "${ver}" is not plain x.y.z semver`); continue; }
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { faults.push(`${label}: entry "${ver}" must be an object`); continue; }
		if (typeof entry.commit !== 'string' || !/^[0-9a-f]{40}$/.test(entry.commit)) faults.push(`${label}: entry "${ver}" needs a 40-hex commit`);
		if (typeof entry.reason !== 'string' || entry.reason.trim().length < 8) faults.push(`${label}: entry "${ver}" needs a reason of at least 8 characters`);
		map[ver] = { commit: entry.commit, reason: entry.reason };
	}
	return { map, faults };
}

/**
 * Verify prior main VERSION bumps >= minVersion (default 2.2.1) each have a valid v<ver> tag
 * or a valid reverted-release exemption in docs/untagged-allowlist.json (never bundled with a VERSION bump or self-exempted).
 */
export function tagParity(root, { base = process.env.PR_BASE || PARITY_BASE, head = process.env.PR_HEAD || 'HEAD', minVersion = '2.2.1' } = {}) {
	const git = (args) => safeSpawn.gitRead(root, ['--no-replace-objects', ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
	const floor = semverParts(minVersion) || [2, 2, 1];
	const shaOf = (ref) => {
		const r = git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
		return r.status === 0 ? r.stdout.trim() : null;
	};
	const baseSha = shaOf(base);
	const headSha = shaOf(head);
	if (!baseSha) return { ok: false, faults: [`tag-parity: base ${base} is not a readable commit`] };
	if (!headSha) return { ok: false, faults: [`tag-parity: head ${head} is not a readable commit`] };

	const showBlob = (ref, rel) => {
		const r = git(['show', '--end-of-options', `${ref}:${rel}`]);
		return r.status === 0 ? r.stdout : null;
	};
	const faults = [];
	const headRaw = showBlob(headSha, 'docs/untagged-allowlist.json');
	const baseRaw = showBlob(baseSha, 'docs/untagged-allowlist.json');
	const headParsed = parseAllowlist(headRaw, 'HEAD:docs/untagged-allowlist.json');
	const baseParsed = parseAllowlist(baseRaw, `${base}:docs/untagged-allowlist.json`);
	faults.push(...headParsed.faults);
	// Merge base allowlist first so a stale PR branch cannot clobber entries already merged to base.
	const allowlist = { ...baseParsed.map, ...headParsed.map };

	// Walk first-parent history of VERSION on baseSha in chronological order.
	const log = git(['log', '--first-parent', '--reverse', '--format=%H %T', baseSha, '--', 'VERSION']);
	if (log.status !== 0) return { ok: false, faults: [`tag-parity: git log failed on ${base}`] };
	const bumps = [];
	let prevVer = null;
	for (const line of log.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
		const [sha, tree] = line.split(' ');
		const ver = (showBlob(sha, 'VERSION') || '').trim();
		if (!semverParts(ver)) continue;
		if (ver !== prevVer) {
			bumps.push({ ver, sha, tree });
			prevVer = ver;
		}
	}

	const cmpSemver = (a, b) => {
		const pa = semverParts(a);
		const pb = semverParts(b);
		if (!pa || !pb) return null;
		for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
		return 0;
	};

	// Ban bundling allowlist exemption entries with a VERSION bump (except single untagged-base recovery),
	// reject VERSION decreases, and always ban self-exemption.
	if (headSha !== baseSha) {
		const mbRes = git(['merge-base', baseSha, headSha]);
		const mergeBaseSha = mbRes.status === 0 && mbRes.stdout.trim() ? mbRes.stdout.trim() : baseSha;
		const headVer = (showBlob(headSha, 'VERSION') || '').trim();
		const baseVer = (showBlob(mergeBaseSha, 'VERSION') || '').trim();
		const addedOrChanged = Object.keys(headParsed.map).filter((k) => {
			const prev = baseParsed.map[k];
			const cur = headParsed.map[k];
			return !prev || prev.commit !== cur.commit || prev.reason !== cur.reason;
		});
		const verDiff = headVer && baseVer ? cmpSemver(headVer, baseVer) : null;
		if (verDiff !== null && verDiff < 0) {
			faults.push(`tag-parity: VERSION decrease is forbidden (${baseVer} -> ${headVer})`);
		}
		if (headVer && baseVer && headVer !== baseVer) {
			const baseBump = bumps.filter((b) => b.ver === baseVer).at(-1) || null;
			const singleUntaggedBaseRecovery = addedOrChanged.length === 1
				&& addedOrChanged[0] === baseVer
				&& verDiff !== null && verDiff > 0
				&& Boolean(baseBump)
				&& headParsed.map[baseVer]?.commit === baseBump.sha
				&& !shaOf(`refs/tags/v${baseVer}`);
			if (addedOrChanged.length > 0 && !singleUntaggedBaseRecovery) {
				faults.push(`tag-parity: cannot bundle docs/untagged-allowlist.json exemption entries (${addedOrChanged.join(', ')}) with a VERSION bump (${baseVer} -> ${headVer})`);
			}
			if (Object.hasOwn(headParsed.map, headVer)) {
				faults.push(`tag-parity: cannot self-exempt current VERSION ${headVer} in docs/untagged-allowlist.json`);
			}
		}
	}

	const isAnc = (a, b) => git(['merge-base', '--is-ancestor', a, b]).status === 0;
	for (const b of bumps) {
		if (!semverAtLeast(b.ver, floor)) continue;
		// Revert exemption in docs/untagged-allowlist.json (exempts reverted release commit even if v<ver> exists).
		const ex = allowlist[b.ver];
		if (ex && ex.commit === b.sha && typeof ex.reason === 'string' && ex.reason.trim().length >= 8) continue;

		const tagCommit = shaOf(`refs/tags/v${b.ver}`);
		if (!tagCommit) {
			faults.push(`tag-parity: missing tag v${b.ver} for prior VERSION bump at ${b.sha.slice(0, 12)}`);
			continue;
		}
		const tagVer = (showBlob(tagCommit, 'VERSION') || '').trim();
		if (tagVer !== b.ver) {
			faults.push(`tag-parity: tag v${b.ver} has VERSION="${tagVer}", expected "${b.ver}"`);
			continue;
		}
		const tagTree = git(['rev-parse', '--verify', '--quiet', `${tagCommit}^{tree}`]).stdout.trim();
		const ancOk = isAnc(b.sha, tagCommit) && isAnc(tagCommit, baseSha);
		const treeOk = Boolean(tagTree) && tagTree === b.tree;
		if (!ancOk && !treeOk) {
			faults.push(`tag-parity: tag v${b.ver} (${tagCommit.slice(0, 12)}) does not match bump ${b.sha.slice(0, 12)} on ${base}`);
		}
	}
	return { ok: faults.length === 0, faults };
}

function tagParityMain(args) {
	let base = process.env.PR_BASE || PARITY_BASE;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--base' && args[i + 1] !== undefined) base = args[++i];
		else { process.stderr.write('usage: node scripts/build-record.mjs --tag-parity [--base <ref>]\n'); return 2; }
	}
	const root = process.env.KIT_RECORD_ROOT ? path.resolve(process.env.KIT_RECORD_ROOT) : ROOT;
	const r = tagParity(root, { base });
	if (!r.ok) {
		for (const f of r.faults) process.stderr.write(`${f}\n`);
		return 1;
	}
	process.stdout.write('tag-parity: clean\n');
	return 0;
}

// --draft-counts: the two numbers a record's tests field takes, counted as check counts them.
function draftCountsMain(args) {
	if (args.length) {
		process.stderr.write('usage: node scripts/build-record.mjs --draft-counts\n');
		return 2;
	}
	const root = process.env.KIT_RECORD_ROOT ? path.resolve(process.env.KIT_RECORD_ROOT) : ROOT;
	const c = testCounts(root, process.env.PR_BASE || PARITY_BASE, process.env.PR_HEAD || 'HEAD');
	if (c.fault) {
		process.stderr.write(`build-record --draft-counts: ${c.fault}\n`);
		return 2;
	}
	process.stdout.write(`${JSON.stringify({ before: c.before, after: c.after })}\n`);
	return 0;
}

const RUN_DIRECTLY = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (RUN_DIRECTLY && process.argv[2] === '--tag-parity') {
	process.exitCode = tagParityMain(process.argv.slice(3));
} else if (RUN_DIRECTLY && process.argv[2] === '--draft-counts') {
	process.exitCode = draftCountsMain(process.argv.slice(3));
} else if (RUN_DIRECTLY && process.argv[2] === '--from-plan') {
	process.exitCode = fromPlanMain(process.argv.slice(3));
} else if (RUN_DIRECTLY && process.argv[2] === '--parity') {
	process.exitCode = parityMain(process.argv.slice(3));
} else if (RUN_DIRECTLY && process.argv[2] === '--parity-static') {
	process.exitCode = parityStaticMain(process.argv.slice(3));
} else if (RUN_DIRECTLY && process.argv[2] === '--sync-tests') {
	process.exitCode = syncTestsMain(process.argv.slice(3));
} else if (RUN_DIRECTLY && process.argv[2] === '--draft-tests') {
	process.exitCode = draftTestsMain(process.argv.slice(3));
} else if (RUN_DIRECTLY) {
	const rawArgs = process.argv.slice(2);
	const releaseNotes = rawArgs.includes('--release-notes');
	const flowersEnforce = rawArgs.includes('--flowers-enforce');
	const cmdArgs = rawArgs.filter((a) => a !== '--release-notes' && a !== '--flowers-enforce');
	const [cmd, file] = cmdArgs;
	const root = process.env.KIT_RECORD_ROOT ? path.resolve(process.env.KIT_RECORD_ROOT) : ROOT;
	const emitV4Shadow = (hits) => { for (const h of hits) process.stderr.write(`SHADOW ${h}\n`); };
	const r = checkRepo(root, cmd === 'body' ? undefined : file, { closeout: cmd === 'check', releaseNotes, flowersMode: flowersEnforce ? 'enforce' : undefined, onV4Shadow: (cmd === 'check' || cmd === 'body') ? emitV4Shadow : undefined });
	// Brand Rule 4r: the CLI reads kit.config.json and origin for the brand; never the PR title.
	const ctx = { root, repo: originRepo(root) };
	if (cmd === 'body') {
		// The build 14 sweep: the published body's fix lines, from "High and critical findings" to "Deferred", must be the
		// ones the record writes; a hand edit after the record wrote them is named.
		const visualsOf = (t) => { const s = String(t).replace(/\r\n/g, '\n'); const a = s.search(/<details>\n<summary>Visuals:|\n### Visuals\n/); if (a < 0) return null; const rest = s.slice(a); const cut = rest.search(/\n<details>\n<summary>(?:Design decisions|Verification|Review)<\/summary>/); return (cut < 0 ? rest : rest.slice(0, cut)).replace(/\s+/g, ' ').trim(); };
		const secretsOf = (t) => { let s = String(t).replace(/\r\n/g, '\n'); for (let o = s.indexOf('<!--'); o >= 0; o = s.indexOf('<!--')) { const e = s.indexOf('-->', o + 4); s = e < 0 ? s.slice(0, o) : s.slice(0, o) + s.slice(e + 3); } const a = s.lastIndexOf('- **Secrets:**'); if (a < 0) return null; const b = s.indexOf('\n', a); return s.slice(a, b < 0 ? undefined : b).replace(/\s+/g, ' ').trim(); };
		const span = (t) => { const s = String(t).replace(/\r\n/g, '\n'); const a = s.indexOf('- **High and critical findings:**'); const b = s.indexOf('- **Deferred:**', a); return a < 0 || b < 0 ? null : s.slice(a, b).replace(/\s+/g, ' ').trim(); };
		let body = null;
		try { body = fs.readFileSync(file || '', 'utf8'); } catch { /* named below */ }
		// PR Body v4: the human half (title, brief, Visuals with its metric lines and bars, numbered sections, safety) up to the
		// boundary, so a bar or a number typed by hand after the record wrote it is named.
		const humanOf = (t) => { const s = String(t).replace(/\r\n/g, '\n'); const b = s.indexOf('\n**End Human Review**'); return b < 0 ? null : s.slice(0, b).replace(/\s+/g, ' ').trim(); };
		const whole = r.rec && !problems(r.rec, ctx).length;
		const written = whole ? prBody(r.rec, ctx) : '';
		const want = whole ? span(written) : null;
		if (body === null || want === null) { process.stderr.write(`build record body: ${body === null ? `cannot read "${file || ''}"` : 'the record is not whole'}\n`); process.exitCode = 2; }
		else if (span(body) !== want) { process.stderr.write(`build record body: the body's fix lines differ from the build record (run: node scripts/build-record.mjs pr)\n`); process.exitCode = 1; }
		// K438: the Secrets line too, read at its LAST occurrence, so an earlier copy of the line cannot stand in for it.
		else if (secretsOf(body) !== secretsOf(written)) { process.stderr.write(`build record body: the body's Secrets line differs from the build record (run: node scripts/build-record.mjs pr)\n`); process.exitCode = 1; }
		// K125: the Visuals section too, from its fold or heading to the end of the body.
		else if (r.rec.visuals && visualsOf(body) !== visualsOf(written)) { process.stderr.write(`build record body: the body's Visuals section differs from the build record (run: node scripts/build-record.mjs pr)\n`); process.exitCode = 1; }
		else if (dualOn(r.rec, ctx) && humanOf(body) !== humanOf(written)) { process.stderr.write(`build record body: the body's human half differs from the build record (run: node scripts/build-record.mjs pr)\n`); process.exitCode = 1; }
		else process.stdout.write('build record body: the fix lines match the record\n');
	} else if (cmd === 'check') {
		if (r.problems.length) { process.stderr.write(`Build record ${path.relative(root, r.at)}:\n${r.problems.map((p) => `    ${p}`).join('\n')}\n`); process.exitCode = 1; }
		else process.stdout.write(`Build record ${path.relative(root, r.at)}: whole, and the changelog matches\n`);
	} else if (cmd === 'release' && r.rec && !problems(r.rec, ctx).length) {
		// Build 20: the notes file and the one publish line, title included, so neither is typed by hand; the changelog
		// output is for CHANGELOG.md only (v1.45.0 went out with it as its notes).
		const out = path.resolve(cmdArgs[2] || path.join(root, 'reports', `release-v${r.rec.version}.md`));
		fs.mkdirSync(path.dirname(out), { recursive: true });
		fs.writeFileSync(out, notes(r.rec, ctx));
		process.stdout.write(`gh release create v${r.rec.version} --title "${releaseTitle(r.rec, ctx)}" --notes-file "${out}"\n`);
	} else if (['changelog', 'pr', 'notes'].includes(cmd) && r.rec && !problems(r.rec, ctx).length) {
		process.stdout.write({ changelog, pr: prBody, notes }[cmd](r.rec, ctx));
	} else {
		process.stderr.write(r.rec ? `${problems(r.rec, ctx).join('\n')}\n` : 'usage: node scripts/build-record.mjs check | changelog | pr | notes [<record>] | release [<record>] [<file>] | --from-plan <plan.md> --records <folder>\n');
		process.exitCode = r.rec ? 1 : 2;
	}
	emitShadowRow(process.env, 'shadow-evt-0452-pr-metrics-cleanup.jsonl', 'SHADOW_EVT_0452_PR_METRICS', {
		at: new Date().toISOString(), canary: process.env.KIT_SHADOW_CANARY === '1', verdict: process.exitCode ? 'fail' : 'pass', hookFault: r.notesHookFault === true,
	}, root);
}
