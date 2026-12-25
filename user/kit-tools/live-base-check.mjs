#!/usr/bin/env node
// Intake #190 Stage 2: live-base check for Bedrock preflight (adopter-safe).
// Verifies base commit pin, VERSION vs declared liveBaseVersion, rollback latch hygiene, and base-blob
// docs/evals/gate-anchors.json (strict finite numbers, 64-hex seatHash, floorOf 28/16, NG125 parity).
// Never gates adopter repos: runs automatically only inside Bedrock (scripts/kit.mjs + docs/evals/gate-anchors.json
// AND VERSION >= 2.5.1, or corrupt VERSION inside Bedrock), or when --check-live-base is passed explicitly.
//   node live-base-check.mjs [--root <dir>] [--base <ref>] [--expected <x.y.z>] [--plan <file>] [--check-live-base] [--json]
// Exit 0 clean or skipped, 1 faults, 2 bad usage or unreadable input.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import safeSpawn from './safe-spawn.cjs';
import {
	LIVE_BASE_MIN_VERSION,
	extractLiveBaseVersion,
	floorOf,
	parseSemver,
	shouldCheckLiveBase,
} from './plan-preflight-core.mjs';

export const GATE_ANCHORS_REL = 'docs/evals/gate-anchors.json';
export const KIT_MJS_REL = 'scripts/kit.mjs';
export const VERSION_REL = 'VERSION';
export const ANCHORS_SCHEMA = 'kit-gate-anchors/v1';
export const ANCHOR_MAX_BYTES = 32768;
export const VERSION_MAX_BYTES = 64;
export const NG125_PARITY_WORDING = 0.9928;
export const NG125_PARITY_BEHAVE = 0.9877;
export const ROLLBACK_ENV = 'KIT_RECALL_PROVIDER_ROLLBACK_FILE';
export const VALID_PROVIDERS = Object.freeze(['anthropic', 'google', 'openai', 'xai']);
export const SEAT_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
export const SENIOR_EFFORTS = Object.freeze({ 'grok-4.7': Object.freeze(['xhigh']) });
const MODEL_FAMILIES = Object.freeze({
	'claude-haiku-5-5': 'anthropic',
	'claude-sonnet-5-5': 'anthropic',
	'claude-opus-5-5': 'anthropic',
	'claude-fable-5-2': 'anthropic',
	'gemini-3.8-flash': 'google',
	'gemini-4-hydrogen': 'google',
	'gemini-helium': 'google',
	'gemini-4-neon': 'google',
	'gemini-4-argon': 'google',
	'gemini-4-carbon': 'google',
	'gemini-pro-orchestrator': 'google',
	'gemini-pro-orchestrator-neon': 'google',
	'gemini-pro-orchestrator-argon': 'google',
	'codex-mini': 'openai',
	'gpt-5.4-mini': 'openai',
	'gpt-5.4': 'openai',
	'grok-4.5': 'xai',
	'grok-4.7-build-fast': 'xai',
	'grok-4.6': 'xai',
	'grok-4.7': 'xai',
});
const BANNED_RECALL_MODEL_RE = /(?:opus|carbon|gemini-pro-orchestrator(?![-_](?:neon|argon))|(?:claude[-_]?)?(?:haiku|sonnet|opus|fable)[-_]?5[._-]6(?:$|[^0-9]))/i;
const SHA_RE = /^[0-9a-f]{40,64}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ASCII_BYTES = (b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Normalizes a relative path by turning backslashes into slashes and dropping leading "./". */
export function normalizeRelPath(p) {
	return String(p ?? '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

/** Canonical 64-hex seatHash matching scripts/recall.mjs seatHashOf. */
export function seatHashOf(seat) {
	return crypto.createHash('sha256')
		.update(JSON.stringify([seat.provider, seat.modelFamily, seat.model, seat.reasoningOption]))
		.digest('hex');
}

/**
 * Validates a parsed docs/evals/gate-anchors.json document using strict finite-number checks and whole-file failure.
 * Mirrors scripts/recall.mjs loadGateAnchors (floorOf(29)=28, floorOf(17)=16, NG125 0.9928/0.9877, 64-hex seatHash).
 */
export function validateGateAnchorsDoc(doc) {
	const errors = [];
	if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
		return { ok: false, errors: ['gate-anchors.json is not a JSON object'], floors: null, anchorCount: 0, seatLicenceCount: 0 };
	}
	if (doc.schema !== ANCHORS_SCHEMA) errors.push(`schema is not ${ANCHORS_SCHEMA}`);
	if (doc.floors?.wording !== 29 || doc.floors?.behaviour !== 17) {
		errors.push('the floors are not the K198 full sets (wording 29, behaviour 17)');
	}
	const minK = doc.minK;
	if (!(isFiniteNum(minK) && Number.isInteger(minK) && minK >= 3)) {
		errors.push('minK must be an integer >= 3');
	}
	const maxControlRate = doc.maxControlRate;
	if (!(isFiniteNum(maxControlRate) && maxControlRate >= 0 && maxControlRate <= 0.25)) {
		errors.push('maxControlRate must be a finite number in [0, 0.25]');
	}
	const effectiveMinK = isFiniteNum(minK) && Number.isInteger(minK) && minK >= 3 ? minK : 3;
	const effectiveMaxControl = isFiniteNum(maxControlRate) && maxControlRate >= 0 && maxControlRate <= 0.25 ? maxControlRate : 0.25;
	const wordingFloor = floorOf(29);
	const behaviourFloor = floorOf(17);

	const anchors = Array.isArray(doc.anchors) ? doc.anchors : [];
	if (!Array.isArray(doc.anchors) || !anchors.length) {
		errors.push('anchors must be a non-empty list');
	}
	for (const a of anchors) {
		const id = `${String(a?.model).slice(0, 40)}@${String(a?.reasoningOption).slice(0, 20)}`;
		if (a === null || typeof a !== 'object' || Array.isArray(a)) {
			errors.push('anchor entry is not an object');
			continue;
		}
		if (!VALID_PROVIDERS.includes(a.provider)) errors.push(`anchor ${id}: unknown provider`);
		if (!SEAT_EFFORTS.includes(a.reasoningOption)) errors.push(`anchor ${id}: invalid reasoningOption`);
		if (typeof a.model !== 'string' || !a.model.trim() || !Object.hasOwn(MODEL_FAMILIES, a.model)) {
			errors.push(`anchor ${id}: unknown or empty model`);
		} else if (BANNED_RECALL_MODEL_RE.test(a.model)) {
			errors.push(`anchor ${id}: banned recall model ${a.model}`);
		}
		const knownFamily = Object.hasOwn(MODEL_FAMILIES, a.model) ? MODEL_FAMILIES[a.model] : null;
		if (knownFamily && knownFamily !== a.provider) errors.push(`anchor ${id}: provider ${a.provider} does not match model family ${knownFamily}`);
		if (Object.hasOwn(SENIOR_EFFORTS, a.model) && !SENIOR_EFFORTS[a.model].includes(a.reasoningOption)) {
			errors.push(`anchor ${id}: effort ${a.reasoningOption} is under senior rank`);
		}
		const wantHash = seatHashOf({
			provider: String(a.provider ?? ''),
			modelFamily: String(a.provider ?? ''),
			model: String(a.model ?? ''),
			reasoningOption: String(a.reasoningOption ?? ''),
		});
		if (!HEX64_RE.test(String(a.seatHash ?? '')) || a.seatHash !== wantHash) {
			errors.push(`anchor ${id}: no 64-hex seatHash that binds its seat`);
		}
		if (!(isFiniteNum(a.k) && Number.isInteger(a.k) && a.k >= effectiveMinK)) {
			errors.push(`anchor ${id}: k missing or under ${effectiveMinK}`);
		}
		if (!(isFiniteNum(a.controlRate) && a.controlRate >= 0 && a.controlRate <= effectiveMaxControl)) {
			errors.push(`anchor ${id}: controlRate missing or over ${effectiveMaxControl}`);
		}
		if (a.plantedCatch !== 1) errors.push(`anchor ${id}: plantedCatch must be 1`);
		if (!(isFiniteNum(a.releaseMedian) && wordingFloor !== null && a.releaseMedian >= wordingFloor)) {
			errors.push(`anchor ${id}: releaseMedian missing or under wording floor ${wordingFloor}`);
		}
		if (!(isFiniteNum(a.behaviourReleaseMedian) && behaviourFloor !== null && a.behaviourReleaseMedian >= behaviourFloor)) {
			errors.push(`anchor ${id}: behaviourReleaseMedian missing or under behaviour floor ${behaviourFloor}`);
		}
	}

	if (doc.seatLicences !== undefined && !Array.isArray(doc.seatLicences)) {
		errors.push('seatLicences must be a list');
	}
	const seatLicences = Array.isArray(doc.seatLicences) ? doc.seatLicences : [];
	for (const s of seatLicences) {
		const id = `${String(s?.model).slice(0, 40)}@${String(s?.reasoningOption).slice(0, 20)}`;
		if (s === null || typeof s !== 'object' || Array.isArray(s)) {
			errors.push('seatLicence entry is not an object');
			continue;
		}
		if (!VALID_PROVIDERS.includes(s.provider)) errors.push(`seatLicence ${id}: unknown provider`);
		if (!SEAT_EFFORTS.includes(s.reasoningOption)) errors.push(`seatLicence ${id}: invalid reasoningOption`);
		if (typeof s.model !== 'string' || !s.model.trim() || !Object.hasOwn(MODEL_FAMILIES, s.model)) {
			errors.push(`seatLicence ${id}: unknown or empty model`);
		} else if (BANNED_RECALL_MODEL_RE.test(s.model)) {
			errors.push(`seatLicence ${id}: banned recall model ${s.model}`);
		} else if (MODEL_FAMILIES[s.model] !== s.provider) {
			errors.push(`seatLicence ${id}: provider ${s.provider} does not match model family ${MODEL_FAMILIES[s.model]}`);
		}
		const wantHash = seatHashOf({
			provider: String(s.provider ?? ''),
			modelFamily: String(s.provider ?? ''),
			model: String(s.model ?? ''),
			reasoningOption: String(s.reasoningOption ?? ''),
		});
		if (!HEX64_RE.test(String(s.seatHash ?? '')) || s.seatHash !== wantHash) {
			errors.push(`seatLicence ${id}: seatHash mismatch`);
		}
		if (!(isFiniteNum(s.k) && Number.isInteger(s.k) && s.k >= effectiveMinK)) {
			errors.push(`seatLicence ${id}: k missing or under ${effectiveMinK}`);
		}
		if (!(isFiniteNum(s.controlRate) && s.controlRate >= 0 && s.controlRate <= effectiveMaxControl)) {
			errors.push(`seatLicence ${id}: controlRate missing or over ${effectiveMaxControl}`);
		}
		if (s.plantedCatch !== 1) errors.push(`seatLicence ${id}: plantedCatch !== 1`);
		if (!(isFiniteNum(s.parityWording) && s.parityWording >= NG125_PARITY_WORDING)) {
			errors.push(`seatLicence ${id}: parityWording under ${NG125_PARITY_WORDING}`);
		}
		if (!(isFiniteNum(s.parityBehave) && s.parityBehave >= NG125_PARITY_BEHAVE)) {
			errors.push(`seatLicence ${id}: parityBehave under ${NG125_PARITY_BEHAVE}`);
		}
		if (s.lowerTwiceCount !== 0) errors.push(`seatLicence ${id}: lowerTwiceCount must be 0`);
	}

	return {
		ok: errors.length === 0,
		errors,
		floors: { wording: wordingFloor, behaviour: behaviourFloor },
		anchorCount: anchors.length,
		seatLicenceCount: seatLicences.length,
	};
}

/**
 * Inspects rollback latch file(s) from rollbackPath and/or KIT_RECALL_PROVIDER_ROLLBACK_FILE env var.
 * Fails closed on symlinks, non-regular files, unreadable files, or corrupt latch payloads.
 */
export function inspectRollbackEnv({ env = process.env, rollbackPath = null } = {}) {
	const files = [...new Set([].concat(rollbackPath ?? [], env?.[ROLLBACK_ENV] || []).filter((f) => typeof f === 'string' && f !== ''))];
	let anthropicOnly = false;
	const faults = [];
	const notes = [];
	for (const file of files) {
		let st;
		try {
			st = fs.lstatSync(file);
		} catch (e) {
			if (e && e.code === 'ENOENT') continue;
			faults.push(`rollback latch ${normalizeRelPath(file)} cannot be inspected (${e?.code || e?.message})`);
			anthropicOnly = true;
			continue;
		}
		if (st.isSymbolicLink() || !st.isFile()) {
			faults.push(`rollback latch ${normalizeRelPath(file)} is a symlink or not a plain file`);
			anthropicOnly = true;
			continue;
		}
		if (st.size > 4096) {
			faults.push(`rollback latch ${normalizeRelPath(file)} exceeds 4096 bytes`);
			anthropicOnly = true;
			continue;
		}
		let doc;
		try {
			doc = JSON.parse(fs.readFileSync(file, 'utf8'));
		} catch {
			faults.push(`rollback latch ${normalizeRelPath(file)} is not valid JSON`);
			anthropicOnly = true;
			continue;
		}
		if (doc === null || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.tripped !== 'boolean') {
			faults.push(`rollback latch ${normalizeRelPath(file)} has no boolean tripped flag`);
			anthropicOnly = true;
			continue;
		}
		if (doc.tripped) {
			anthropicOnly = true;
			notes.push(`rollback latch ${normalizeRelPath(file)} is tripped (anthropic-only seat mode)`);
		}
	}
	return { ok: faults.length === 0, anthropicOnly, files, faults, notes };
}

function readGitBlob(root, sha, relPath) {
	const norm = normalizeRelPath(relPath);
	const r = safeSpawn.gitRead(root, ['--no-replace-objects', 'cat-file', 'blob', `${sha}:${norm}`], {
		encoding: 'buffer',
		maxBuffer: 1 << 22,
	});
	if (r.status !== 0 || !Buffer.isBuffer(r.stdout)) return null;
	return r.stdout;
}

function hasGitBlob(root, sha, relPath) {
	const norm = normalizeRelPath(relPath);
	const r = safeSpawn.gitRead(root, ['--no-replace-objects', 'cat-file', '-e', `${sha}:${norm}`], { encoding: 'utf8' });
	return r.status === 0;
}

function resolveCommit(root, baseRef) {
	const name = String(baseRef ?? 'HEAD');
	if (!name || name.startsWith('-')) return null;
	const r = safeSpawn.gitRead(root, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`], { encoding: 'utf8' });
	const sha = r.status === 0 ? String(r.stdout || '').trim().toLowerCase() : '';
	return SHA_RE.test(sha) ? sha : null;
}

/**
 * Verifies live base commit integrity for #190 S2 (adopter-safe).
 *
 * Args:
 *     opts: { root, baseRef, liveBaseVersion, planText, explicit, env, rollbackPath }
 *
 * Returns:
 *     { ok, skipped, reason, baseSha, version, expectedVersion, anchorSha256, floors, rollback, faults, notes, hints }
 */
export function checkLiveBase({
	root = process.cwd(),
	baseRef = 'HEAD',
	liveBaseVersion = null,
	planText = null,
	explicit = false,
	env = process.env,
	rollbackPath = null,
} = {}) {
	const faults = [];
	const notes = [];
	const hints = [];
	const baseSha = resolveCommit(root, baseRef);
	if (!baseSha) {
		return {
			ok: false,
			skipped: false,
			reason: 'bad-base',
			baseSha: null,
			version: null,
			expectedVersion: liveBaseVersion ?? null,
			anchorSha256: null,
			floors: null,
			rollback: null,
			faults: [`cannot resolve live base ref ${JSON.stringify(String(baseRef).slice(0, 40))} to a commit`],
			notes,
			hints: ['remediation: pass --base <valid-commit-sha> or run inside a git repository with a valid HEAD'],
		};
	}

	const hasKitMjs = hasGitBlob(root, baseSha, KIT_MJS_REL);
	const hasGateAnchors = hasGitBlob(root, baseSha, GATE_ANCHORS_REL);
	const versionBuf = readGitBlob(root, baseSha, VERSION_REL);
	const versionRaw = versionBuf ? versionBuf.toString('utf8').trim() : '';

	if (!shouldCheckLiveBase({ explicitFlag: Boolean(explicit), hasKitMjs, hasGateAnchors, versionText: versionRaw })) {
		return {
			ok: true,
			skipped: true,
			reason: 'not-gated',
			baseSha,
			version: versionRaw || null,
			expectedVersion: null,
			anchorSha256: null,
			floors: null,
			rollback: null,
			faults: [],
			notes: [],
			hints: [],
		};
	}

	const expectedVersion = liveBaseVersion !== null && liveBaseVersion !== undefined && String(liveBaseVersion).trim() !== ''
		? String(liveBaseVersion).trim().replace(/^v/, '')
		: (planText !== null ? extractLiveBaseVersion(planText) : null);

	if (!versionBuf) {
		faults.push(`base commit ${baseSha.slice(0, 8)} holds no ${VERSION_REL}`);
		hints.push(`remediation: restore ${VERSION_REL} as strict x.y.z ASCII semver at ${baseSha.slice(0, 8)}`);
	} else if (versionBuf.length > VERSION_MAX_BYTES || versionBuf.some((b) => !ASCII_BYTES(b))) {
		faults.push(`${VERSION_REL} at ${baseSha.slice(0, 8)} exceeds ${VERSION_MAX_BYTES} bytes or is not plain ASCII`);
		hints.push(`remediation: write ${VERSION_REL} as plain ASCII semver (e.g. ${LIVE_BASE_MIN_VERSION})`);
	} else if (!parseSemver(versionRaw)) {
		faults.push(`${VERSION_REL} at ${baseSha.slice(0, 8)} is not valid semver: ${JSON.stringify(versionRaw.slice(0, 32))}`);
		hints.push(`remediation: set ${VERSION_REL} to strict x.y.z (no leading v)`);
	}

	if (expectedVersion !== null && !parseSemver(expectedVersion)) {
		faults.push(`declared liveBaseVersion ${JSON.stringify(expectedVersion.slice(0, 32))} is not valid semver`);
		hints.push(`remediation: set liveBaseVersion to strict x.y.z (e.g. ${versionRaw || LIVE_BASE_MIN_VERSION})`);
	} else if (expectedVersion !== null && versionRaw && parseSemver(versionRaw) && expectedVersion !== versionRaw) {
		faults.push(`declared liveBaseVersion ${expectedVersion} does not match ${baseSha.slice(0, 8)}:${VERSION_REL} (${versionRaw})`);
		hints.push(`remediation: update liveBaseVersion to ${versionRaw} or rebase onto tag v${expectedVersion}`);
	}

	const rollback = inspectRollbackEnv({ env, rollbackPath });
	if (!rollback.ok) {
		for (const f of rollback.faults) faults.push(f);
		hints.push(`remediation: remove or fix ${ROLLBACK_ENV} so it points to a plain JSON file with boolean tripped`);
	}
	for (const n of rollback.notes) notes.push(n);

	let anchorSha256 = null;
	let floors = null;
	if (!hasGateAnchors) {
		if (hasKitMjs) {
			faults.push(`base commit ${baseSha.slice(0, 8)} holds no ${GATE_ANCHORS_REL}`);
			hints.push(`remediation: ensure ${GATE_ANCHORS_REL} is committed on the base branch`);
		}
	} else {
		const anchorBuf = readGitBlob(root, baseSha, GATE_ANCHORS_REL);
		if (!anchorBuf) {
			faults.push(`cannot read ${GATE_ANCHORS_REL} from base commit ${baseSha.slice(0, 8)}`);
		} else if (anchorBuf.length > ANCHOR_MAX_BYTES) {
			faults.push(`${GATE_ANCHORS_REL} exceeds ${ANCHOR_MAX_BYTES} bytes`);
			hints.push(`remediation: keep ${GATE_ANCHORS_REL} at or under ${ANCHOR_MAX_BYTES} bytes`);
		} else if (anchorBuf.some((b) => !ASCII_BYTES(b))) {
			faults.push(`${GATE_ANCHORS_REL} is not plain ASCII`);
			hints.push(`remediation: rewrite ${GATE_ANCHORS_REL} in pure ASCII`);
		} else {
			let doc = null;
			try {
				doc = JSON.parse(anchorBuf.toString('utf8'));
			} catch (e) {
				faults.push(`${GATE_ANCHORS_REL} is not valid JSON: ${e.message}`);
				hints.push(`remediation: fix JSON syntax in ${GATE_ANCHORS_REL} on the base branch`);
			}
			if (doc !== null) {
				const verdict = validateGateAnchorsDoc(doc);
				floors = verdict.floors;
				if (!verdict.ok) {
					for (const err of verdict.errors) faults.push(`${GATE_ANCHORS_REL}: ${err}`);
					hints.push(`remediation: re-run calibration and verify seatHash/k/controlRate/parityWording/parityBehave in ${GATE_ANCHORS_REL}`);
				} else {
					anchorSha256 = crypto.createHash('sha256').update(anchorBuf).digest('hex');
				}
			}
		}
	}

	return {
		ok: faults.length === 0,
		skipped: false,
		reason: faults.length === 0 ? 'ok' : 'faults',
		baseSha,
		version: versionRaw || null,
		expectedVersion,
		anchorSha256,
		floors,
		rollback,
		faults,
		notes,
		hints: [...new Set(hints)],
	};
}

function parseCli(argv) {
	const opt = { root: process.cwd(), base: 'HEAD', expected: null, plan: null, explicit: false, json: false };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (['--root', '--base', '--expected', '--plan'].includes(a)) {
			if (i + 1 >= argv.length) return null;
			opt[a.slice(2)] = argv[++i];
		} else if (a === '--check-live-base') {
			opt.explicit = true;
		} else if (a === '--json') {
			opt.json = true;
		} else {
			return null;
		}
	}
	return opt;
}

function main(argv) {
	const opt = parseCli(argv);
	if (!opt) {
		process.stderr.write('live-base-check: usage: node live-base-check.mjs [--root <dir>] [--base <ref>] [--expected <x.y.z>] [--plan <file>] [--check-live-base] [--json]\n');
		return 2;
	}
	let planText = null;
	if (opt.plan !== null) {
		try {
			planText = fs.readFileSync(opt.plan, 'utf8');
		} catch (e) {
			process.stderr.write(`live-base-check: cannot read plan ${opt.plan}: ${e.code || e.message}\n`);
			return 2;
		}
	}
	const res = checkLiveBase({
		root: path.resolve(opt.root),
		baseRef: opt.base,
		liveBaseVersion: opt.expected,
		planText,
		explicit: opt.explicit,
	});
	if (opt.json) {
		process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
	} else {
		for (const f of res.faults) process.stdout.write(`fault: ${f}\n`);
		for (const n of res.notes) process.stdout.write(`note: ${n}\n`);
		for (const h of res.hints) process.stdout.write(`hint: ${h}\n`);
		if (res.skipped) process.stdout.write(`live-base-check: skipped (${res.reason})\n`);
		else process.stdout.write(`live-base-check: ${res.ok ? 'ok' : 'failed'} (base=${res.baseSha ? res.baseSha.slice(0, 8) : 'none'}, version=${res.version || 'none'}, faults=${res.faults.length})\n`);
	}
	return res.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
