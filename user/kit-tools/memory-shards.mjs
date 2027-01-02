// U1 (EVT-0461-P3 S1/S3/S4): Sharded L2, HMAC-Bound B-Offset Index, $0 Subject Router & Cold Archive.
// Pure Node, zero SQLite, zero legacy flat index. Fail-closed exitCode=2 (hookFault=true) on tamper/symlink/oversize.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasSymlinkAncestor, signMemoryRow, verifyMemoryRow } from './contracts.mjs';
import { assertSafeRegularFile, MemorySecurityError, renameWithRetry, serializeCardRow, validateCardRow } from './memory-core.mjs';

export const SHARD_MAX_BYTES = 262144; // 256 KB
export const SHARD_CARD_CLIFF = 740; // #169/#176 card cliff threshold
export const C1_ROUTER_TIE_BREAK = Object.freeze(['score:desc', 'priority:desc', 'specificity:desc', 'shardId:asc']);
export const OVERFLOW_RATIO = 0.8;
export const OVERFLOW_CLUSTER_MIN = 25;
export const PART_MAX_BYTES = 209715; // <= 80% of 256 KB
export const POSTING_CAP = 64;
export const INDEX_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
export const INDEX_50K_CARD_CAPACITY = 50000;
export const INDEX_50K_MAX_BYTES = 16 * 1024 * 1024; // 16 MB for 50k-card scale
export const INDEX_50K_POSTING_CAP = 256;
export const PROVENANCE_KEY_PREFIXES = Object.freeze(['prov:', 'span:', 'supersedes:']);
export const INDEX_TRIGGER_CARDS = 500;
export const INDEX_TRIGGER_LOOKUP_P95_MS = 15;
export const INDEX_TRIGGER_PRECOMMIT_P95_MS = 300;
export const ARCHIVE_MAX_BYTES = 262144; // 256 KB

// Double invisible strip regex (Format/Nonspacing/Enclosing marks, Hangul fillers, ZWSP, variation selectors, BOM).
const INVISIBLE_RE = /[\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu;
const FENCED_PATH_RE = /^(?:\/(?:opt|srv|var|cygdrive)\/|\/mnt\/[a-zA-Z]\/|smb:\/\/|file:\/\/|~(?:[\\/]|$)|\\\\|\/\/|[a-zA-Z]:)/i;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const SHA40 = /^[0-9a-f]{40}$/;
const SHA8 = /^[0-9a-f]{8}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

// `**/` matches zero or more leading directories, so `**/foo` matches a root-level `foo`. Windows paths compare
// case-insensitively, so a shard glob cannot be dodged by changing the case of a path there.
function globToRegExp(glob) {
	const escaped = String(glob || '')
		.replace(/\\/g, '/')
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*\*\//g, '__GLOBSTARSLASH__')
		.replace(/\*\*/g, '__GLOBSTAR__')
		.replace(/\*/g, '[^/]*')
		.replace(/\?/g, '[^/]')
		.replace(/__GLOBSTARSLASH__/g, '(?:.*/)?')
		.replace(/__GLOBSTAR__/g, '.*');
	return new RegExp(`^${escaped}$`, process.platform === 'win32' ? 'i' : '');
}

// In-process memo of shard files already hashed against their signed blob SHA: path -> { size, mtimeMs, ino, sha }.
const VERIFIED_SHARD_STATS = new Map();

function validateShardsConfigDoc(parsed) {
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.shards) || parsed.shards.length === 0) {
		throw new MemorySecurityError('shards.json missing non-empty shards array', 'INVALID_SHARDS_CONFIG');
	}
	if (parsed.router !== undefined) {
		if (!parsed.router || typeof parsed.router !== 'object' || Array.isArray(parsed.router)) {
			throw new MemorySecurityError('shards.json router must be an object', 'INVALID_ROUTER_CONFIG');
		}
		if (parsed.router.tieBreak !== undefined) {
			const tb = parsed.router.tieBreak;
			const ok = Array.isArray(tb)
				&& tb.length === C1_ROUTER_TIE_BREAK.length
				&& tb.every((item, idx) => item === C1_ROUTER_TIE_BREAK[idx]);
			if (!ok) {
				throw new MemorySecurityError('shards.json router.tieBreak does not match locked C1 order', 'INVALID_ROUTER_TIE_BREAK');
			}
		}
	}
	const seen = new Set();
	for (const s of parsed.shards) {
		if (!s || typeof s !== 'object' || Array.isArray(s)) {
			throw new MemorySecurityError('shards.json contains non-object shard entry', 'INVALID_SHARDS_CONFIG');
		}
		if (typeof s.name !== 'string' || s.name.trim() === '' || !PRINTABLE_ASCII.test(s.name)) {
			throw new MemorySecurityError('shards.json shard missing valid ASCII name', 'INVALID_SHARDS_CONFIG');
		}
		const sid = s.id !== undefined ? s.id : s.name;
		if (typeof sid !== 'string' || sid.trim() === '' || !PRINTABLE_ASCII.test(sid)) {
			throw new MemorySecurityError(`shards.json shard ${s.name} has invalid id`, 'INVALID_SHARDS_CONFIG');
		}
		if (seen.has(s.name) || seen.has(sid)) {
			throw new MemorySecurityError(`duplicate shard in shards.json: ${s.name}`, 'DUPLICATE_SHARD_CONFIG');
		}
		seen.add(s.name);
		seen.add(sid);
		if (!Array.isArray(s.globs) || !s.globs.every((g) => typeof g === 'string' && g.trim() !== '' && PRINTABLE_ASCII.test(g))) {
			throw new MemorySecurityError(`shards.json shard ${s.name} has invalid globs`, 'INVALID_SHARDS_CONFIG');
		}
		if (s.excludeGlobs !== undefined && (!Array.isArray(s.excludeGlobs) || !s.excludeGlobs.every((g) => typeof g === 'string' && PRINTABLE_ASCII.test(g)))) {
			throw new MemorySecurityError(`shards.json shard ${s.name} has invalid excludeGlobs`, 'INVALID_SHARDS_CONFIG');
		}
		if (s.priority !== undefined && (typeof s.priority !== 'number' || !Number.isFinite(s.priority))) {
			throw new MemorySecurityError(`shards.json shard ${s.name} has invalid priority`, 'INVALID_SHARDS_CONFIG');
		}
	}
	const cardCliffThreshold = Number.isInteger(parsed.cardCliffThreshold) && parsed.cardCliffThreshold > 0
		? parsed.cardCliffThreshold
		: SHARD_CARD_CLIFF;
	return {
		ok: true,
		version: parsed.version || 1,
		cardCliffThreshold,
		router: {
			id: typeof parsed.router?.id === 'string' && parsed.router.id ? parsed.router.id : 'c1-deterministic-router',
			tieBreak: [...C1_ROUTER_TIE_BREAK],
		},
		shards: parsed.shards,
	};
}

export function loadShardsConfig(configPath) {
	const abs = path.resolve(configPath);
	const st = assertSafeRegularFile(abs, { maxBytes: 65536 });
	if (!st) throw new MemorySecurityError(`missing shards config: ${abs}`, 'MISSING_SHARDS_CONFIG');
	const raw = fs.readFileSync(abs, 'utf8');
	if (!PRINTABLE_ASCII.test(raw.replace(/[\r\n\t]/g, ''))) {
		throw new MemorySecurityError('shards.json must be pure ASCII', 'NON_ASCII_SHARDS');
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new MemorySecurityError('corrupt shards.json', 'CORRUPT_SHARDS_CONFIG');
	}
	return validateShardsConfigDoc(parsed);
}

function globSpecificity(glob) {
	const g = String(glob || '').replace(/\\/g, '/').trim();
	if (!g || g === '**' || g === '**/*') return 0;
	const stripped = g.replace(/[*?]/g, '');
	const segs = g.split('/').filter((seg) => seg && !/[*?]/.test(seg));
	const isExact = !/[*?]/.test(g);
	return (isExact ? 1000 : 0) + segs.length * 50 + stripped.length;
}

function sanitizeRoutePath(inputPath) {
	const raw = String(inputPath || '');
	const preStrip = raw.replace(INVISIBLE_RE, '');
	const nfkc = preStrip.normalize('NFKC');
	const unTrimmed = nfkc.replace(INVISIBLE_RE, '');
	if (CONTROL_CHAR_RE.test(unTrimmed)) {
		return { fenced: true, normalized: unTrimmed.replace(/[\x00-\x1f\x7f]/g, ''), reason: 'control_char_fenced' };
	}
	const cleaned = unTrimmed.trim();
	if (!cleaned || FENCED_PATH_RE.test(cleaned)) {
		return { fenced: true, normalized: cleaned, reason: 'path_fenced' };
	}
	const slashRaw = cleaned.replace(/\\/g, '/').replace(/^\.\//, '');
	if (slashRaw.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/.test(slashRaw)) {
		return { fenced: true, normalized: slashRaw, reason: 'traversal_fenced' };
	}
	const slashNorm = path.posix.normalize(slashRaw).replace(/^\.\//, '');
	if (!slashNorm || slashNorm === '.' || slashNorm.startsWith('/') || slashNorm.startsWith('..')) {
		return { fenced: true, normalized: slashNorm, reason: 'traversal_fenced' };
	}
	return { fenced: false, normalized: slashNorm, reason: null };
}

function compareC1Routes(a, b) {
	if (b.score !== a.score) return b.score - a.score;
	if (b.priority !== a.priority) return b.priority - a.priority;
	if (b.specificity !== a.specificity) return b.specificity - a.specificity;
	return a.shardId < b.shardId ? -1 : (a.shardId > b.shardId ? 1 : 0);
}

/**
 * #176 C1 deterministic shard router.
 * Locked tie-break: score desc -> priority desc -> specificity desc -> shardId lex asc.
 * Fails closed (exitCode=2) on corrupt shards.json or invalid config.
 */
export function routeShardsC1(input, shardsConfigOrPath, { cardCount = 0, limit = null } = {}) {
	const cfg = typeof shardsConfigOrPath === 'string'
		? loadShardsConfig(shardsConfigOrPath)
		: validateShardsConfigDoc(shardsConfigOrPath);

	const sharded = Number(cardCount) > cfg.cardCliffThreshold;

	if (input && typeof input === 'object' && !Array.isArray(input) && Array.isArray(input.candidates)) {
		const normalized = input.candidates
			.filter((c) => c && typeof c === 'object' && typeof (c.shardId || c.id || c.name) === 'string')
			.map((c) => ({
				shardId: String(c.shardId || c.id || c.name),
				score: Number.isFinite(c.score) ? c.score : 0,
				priority: Number.isFinite(c.priority) ? c.priority : 0,
				specificity: Number.isFinite(c.specificity) ? c.specificity : 0,
			}));
		normalized.sort(compareC1Routes);
		const routes = Number.isInteger(limit) && limit > 0 ? normalized.slice(0, limit) : normalized;
		return {
			ok: routes.length > 0,
			fenced: false,
			shard: routes.length > 0 ? routes[0].shardId : null,
			routes,
			tieBreak: [...C1_ROUTER_TIE_BREAK],
			sharded,
			cardCount,
			reason: routes.length > 0 ? null : 'no_matching_shards',
		};
	}

	const rawPaths = typeof input === 'string'
		? [input]
		: (input && typeof input === 'object'
			? [
				...(typeof input.path === 'string' ? [input.path] : []),
				...(Array.isArray(input.files) ? input.files : []),
			]
			: []);

	if (rawPaths.length === 0) {
		return {
			ok: false,
			fenced: true,
			shard: null,
			routes: [],
			tieBreak: [...C1_ROUTER_TIE_BREAK],
			sharded,
			cardCount,
			reason: 'empty_route_input',
		};
	}

	const cleanPaths = [];
	for (const p of rawPaths) {
		const checked = sanitizeRoutePath(p);
		if (checked.fenced) {
			return {
				ok: false,
				fenced: true,
				shard: null,
				routes: [],
				tieBreak: [...C1_ROUTER_TIE_BREAK],
				sharded,
				cardCount,
				reason: checked.reason,
			};
		}
		cleanPaths.push(checked.normalized);
	}

	const scored = [];
	for (const s of cfg.shards) {
		const shardId = String(s.id || s.name);
		const priority = Number.isFinite(s.priority) ? s.priority : 0;
		const globs = Array.isArray(s.globs) ? s.globs : [];
		const excludeGlobs = Array.isArray(s.excludeGlobs) ? s.excludeGlobs : [];
		let bestScore = 0;
		let bestSpec = -1;
		let matched = false;
		for (const normPath of cleanPaths) {
			const isProjectAdapter = normPath.toLowerCase() === 'standards/project-adapter.md';
			if (s.name === 'kit' && isProjectAdapter) continue;
			if (excludeGlobs.some((g) => globToRegExp(g).test(normPath))) continue;
			for (const g of globs) {
				if (!globToRegExp(g).test(normPath)) continue;
				matched = true;
				const spec = globSpecificity(g);
				const gScore = spec === 0 ? 1 : (spec >= 1000 ? 50 : 10 + Math.min(35, Math.floor(spec / 10)));
				if (gScore > bestScore || (gScore === bestScore && spec > bestSpec)) {
					bestScore = gScore;
					bestSpec = spec;
				}
			}
		}
		if (matched) {
			scored.push({ shardId, score: bestScore, priority, specificity: Math.max(0, bestSpec) });
		}
	}

	scored.sort(compareC1Routes);
	const routes = Number.isInteger(limit) && limit > 0 ? scored.slice(0, limit) : scored;
	return {
		ok: true,
		fenced: false,
		shard: routes.length > 0 ? routes[0].shardId : 'project',
		routes,
		tieBreak: [...C1_ROUTER_TIE_BREAK],
		sharded,
		cardCount,
		reason: null,
	};
}

/**
 * Deterministically partition a card set (including >740 cards) across shards so every output shard
 * stays <= SHARD_MAX_BYTES (256 KB) and <= SHARD_CARD_CLIFF (740) regardless of input card order.
 */
export function routeCardsOverCliff(cards, shardsConfigOrPath, {
	maxShardBytes = SHARD_MAX_BYTES,
	maxCardsPerShard = SHARD_CARD_CLIFF,
} = {}) {
	const cfg = typeof shardsConfigOrPath === 'string'
		? loadShardsConfig(shardsConfigOrPath)
		: validateShardsConfigDoc(shardsConfigOrPath);
	if (!Array.isArray(cards)) {
		throw new MemorySecurityError('cards must be an array for sharded routing', 'INVALID_CARDS_ARRAY');
	}

	const sortedCards = [...cards].sort((a, b) => {
		const idA = String(a?.id ?? '');
		const idB = String(b?.id ?? '');
		return idA < idB ? -1 : (idA > idB ? 1 : 0);
	});

	const initialBuckets = new Map();
	for (const card of sortedCards) {
		const files = Array.isArray(card?.files) ? card.files.filter((f) => typeof f === 'string' && f.trim() !== '') : [];
		let target = 'project';
		if (files.length > 0) {
			const routed = routeShardsC1({ files }, cfg, { cardCount: sortedCards.length });
			if (routed.ok && routed.shard) target = routed.shard;
		}
		if (!initialBuckets.has(target)) initialBuckets.set(target, []);
		initialBuckets.get(target).push(card);
	}

	const rowBytesOf = (c) => Buffer.byteLength(JSON.stringify(c), 'utf8') + 1;
	const overflowThreshold = Math.floor(maxShardBytes * OVERFLOW_RATIO);
	const byteCap = Math.min(maxShardBytes, PART_MAX_BYTES);
	const outEntries = [];

	const emitBoundedParts = (baseName, list, splitFrom) => {
		const total = list.reduce((sum, c) => sum + rowBytesOf(c), 0);
		if (total <= byteCap && list.length <= maxCardsPerShard) {
			outEntries.push([baseName, { cards: list, bytes: total, splitFrom }]);
			return;
		}
		let partIndex = 1;
		let curCards = [];
		let curBytes = 0;
		for (const c of list) {
			const rb = rowBytesOf(c);
			if (curCards.length > 0 && (curBytes + rb > byteCap || curCards.length >= maxCardsPerShard)) {
				outEntries.push([`${baseName}_part-${partIndex}`, { cards: curCards, bytes: curBytes, splitFrom: baseName }]);
				partIndex += 1;
				curCards = [];
				curBytes = 0;
			}
			curCards.push(c);
			curBytes += rb;
		}
		if (curCards.length > 0) {
			outEntries.push([`${baseName}_part-${partIndex}`, { cards: curCards, bytes: curBytes, splitFrom: baseName }]);
		}
	};

	for (const shardName of [...initialBuckets.keys()].sort()) {
		let remaining = initialBuckets.get(shardName);
		const totalBytes = remaining.reduce((sum, c) => sum + rowBytesOf(c), 0);
		if (totalBytes < overflowThreshold && remaining.length <= maxCardsPerShard) {
			outEntries.push([shardName, { cards: remaining, bytes: totalBytes, splitFrom: null }]);
			continue;
		}

		// Extract qualifying 2-segment folder clusters deterministically first while still overflowing.
		const usedNames = new Set();
		while (remaining.length > 0) {
			const remBytes = remaining.reduce((sum, c) => sum + rowBytesOf(c), 0);
			const plan = planShardSplit(shardName, remaining, { currentBytes: Math.max(remBytes, Math.floor(SHARD_MAX_BYTES * OVERFLOW_RATIO)) });
			if (!plan.shouldSplit || !plan.targetShard || !plan.clusterPrefix || usedNames.has(plan.targetShard)) {
				break;
			}
			const matched = [];
			const rest = [];
			for (const c of remaining) {
				const f = Array.isArray(c.files) && c.files[0] ? String(c.files[0]).replace(/\\/g, '/') : '';
				const segs = f.split('/').filter(Boolean);
				const pref = segs.length >= 2 ? `${segs[0]}/${segs[1]}` : '';
				if (pref === plan.clusterPrefix) matched.push(c);
				else rest.push(c);
			}
			if (matched.length < OVERFLOW_CLUSTER_MIN || rest.length === 0) break;
			usedNames.add(plan.targetShard);
			emitBoundedParts(plan.targetShard, matched, shardName);
			remaining = rest;
		}
		if (remaining.length > 0) {
			emitBoundedParts(shardName, remaining, usedNames.size > 0 ? shardName : null);
		}
	}

	outEntries.sort((a, b) => (a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)));
	const shards = {};
	for (const [k, v] of outEntries) shards[k] = v;

	return {
		ok: true,
		totalCards: sortedCards.length,
		overCliff: sortedCards.length > cfg.cardCliffThreshold,
		shardCount: outEntries.length,
		shards,
		tieBreak: [...C1_ROUTER_TIE_BREAK],
	};
}

export function inShard(relPath, shard) {
	const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
	const globs = Array.isArray(shard.globs) ? shard.globs : [];
	const excludeGlobs = Array.isArray(shard.excludeGlobs) ? shard.excludeGlobs : [];
	const included = globs.some((g) => globToRegExp(g).test(norm));
	if (!included) return false;
	const excluded = excludeGlobs.some((g) => globToRegExp(g).test(norm));
	return !excluded;
}

// $0 classifySubject(): double invisible strip pre+post NFKC + path fence + project-adapter exclusion.
export function classifySubject(inputPath, shardsConfig) {
	const raw = String(inputPath || '');
	const preStrip = raw.replace(INVISIBLE_RE, '');
	const nfkc = preStrip.normalize('NFKC');
	const unTrimmed = nfkc.replace(INVISIBLE_RE, '');
	if (CONTROL_CHAR_RE.test(unTrimmed)) {
		return { fenced: true, shard: null, normalized: unTrimmed.replace(/[\x00-\x1f\x7f]/g, ''), reason: 'control_char_fenced' };
	}
	const cleaned = unTrimmed.trim();

	if (!cleaned || FENCED_PATH_RE.test(cleaned)) {
		return { fenced: true, shard: null, normalized: cleaned, reason: 'path_fenced' };
	}
	const slashRaw = cleaned.replace(/\\/g, '/').replace(/^\.\//, '');
	if (slashRaw.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/.test(slashRaw)) {
		return { fenced: true, shard: null, normalized: slashRaw, reason: 'traversal_fenced' };
	}
	const slashNorm = path.posix.normalize(slashRaw).replace(/^\.\//, '');
	if (!slashNorm || slashNorm === '.' || slashNorm.startsWith('/') || slashNorm.startsWith('..')) {
		return { fenced: true, shard: null, normalized: slashNorm, reason: 'traversal_fenced' };
	}
	const isProjectAdapter = slashNorm.toLowerCase() === 'standards/project-adapter.md';

	const shards = Array.isArray(shardsConfig?.shards) ? shardsConfig.shards : [];
	for (const s of shards) {
		if (s.name === 'kit' && isProjectAdapter) continue;
		if (inShard(slashNorm, s)) {
			return { fenced: false, shard: s.name, normalized: slashNorm, reason: null };
		}
	}
	return { fenced: false, shard: 'project', normalized: slashNorm, reason: null };
}

// Split-on-Overflow: >= 80% of 256 KB & >= 25 clustered -> <parent>--<slug>; pathless -> _part-N <= 209,715 B.
export function planShardSplit(shardName, cards, { currentBytes = null } = {}) {
	const list = Array.isArray(cards) ? cards : [];
	const totalBytes = currentBytes !== null
		? currentBytes
		: list.reduce((sum, c) => sum + Buffer.byteLength(JSON.stringify(c), 'utf8') + 1, 0);
	const threshold = Math.floor(SHARD_MAX_BYTES * OVERFLOW_RATIO);
	if (totalBytes < threshold) {
		return { shouldSplit: false, targetShard: null, parts: null };
	}

	// Count 2-segment folder clusters (e.g. src/billing).
	const clusters = new Map();
	for (const c of list) {
		const f = Array.isArray(c.files) && c.files[0] ? String(c.files[0]).replace(/\\/g, '/') : '';
		const segs = f.split('/').filter(Boolean);
		if (segs.length >= 2) {
			const prefix = `${segs[0]}/${segs[1]}`;
			clusters.set(prefix, (clusters.get(prefix) || 0) + 1);
		}
	}
	let bestPrefix = null;
	let bestCount = 0;
	for (const [prefix, count] of clusters.entries()) {
		if (count > bestCount || (count === bestCount && bestPrefix && prefix < bestPrefix)) {
			bestPrefix = prefix;
			bestCount = count;
		}
	}
	if (bestPrefix && bestCount >= OVERFLOW_CLUSTER_MIN) {
		const slug = bestPrefix.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase();
		return {
			shouldSplit: true,
			targetShard: `${shardName}--${slug}`,
			clusterPrefix: bestPrefix,
			clusterCount: bestCount,
			parts: null,
		};
	}

	// Pathless fallback: reserved _part-N chunks each <= PART_MAX_BYTES (209,715 B).
	const parts = [];
	let cur = { name: `${shardName}_part-1`, bytes: 0, cards: [] };
	for (const c of list) {
		const rowBytes = Buffer.byteLength(JSON.stringify(c), 'utf8') + 1;
		if (cur.bytes > 0 && cur.bytes + rowBytes > PART_MAX_BYTES) {
			parts.push(cur);
			cur = { name: `${shardName}_part-${parts.length + 1}`, bytes: 0, cards: [] };
		}
		cur.cards.push(c);
		cur.bytes += rowBytes;
	}
	if (cur.cards.length > 0) parts.push(cur);
	return { shouldSplit: true, targetShard: null, parts };
}

export function shouldUseBOffsetIndex({ cardCount = 0, lookupP95Ms = 0, preCommitP95Ms = 0 } = {}) {
	return cardCount > INDEX_TRIGGER_CARDS
		|| lookupP95Ms > INDEX_TRIGGER_LOOKUP_P95_MS
		|| preCommitP95Ms > INDEX_TRIGGER_PRECOMMIT_P95_MS;
}

export function resolveBOffsetCapacity({ cardCount = 0, maxBytes = null, postingCap = null } = {}) {
	const count = Number.isFinite(Number(cardCount)) ? Math.max(0, Math.floor(Number(cardCount))) : 0;
	const is50kTier = count > INDEX_TRIGGER_CARDS;
	const resolvedMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
		? Math.floor(Number(maxBytes))
		: (is50kTier ? INDEX_50K_MAX_BYTES : INDEX_MAX_BYTES);
	const resolvedPostingCap = Number.isFinite(Number(postingCap)) && Number(postingCap) > 0
		? Math.floor(Number(postingCap))
		: (is50kTier ? INDEX_50K_POSTING_CAP : POSTING_CAP);
	return {
		tier: is50kTier ? '50k' : 'standard',
		cardCount: count,
		maxCards: INDEX_50K_CARD_CAPACITY,
		maxBytes: resolvedMaxBytes,
		postingCap: resolvedPostingCap,
		withinCapacity: count <= INDEX_50K_CARD_CAPACITY,
	};
}

function normalizeProvenanceToken(raw) {
	const cleaned = String(raw ?? '')
		.replace(INVISIBLE_RE, '')
		.normalize('NFKC')
		.replace(INVISIBLE_RE, '')
		.replace(/[\x00-\x1f\x7f]/g, '')
		.trim()
		.slice(0, 64);
	return cleaned || null;
}

function parseProvenanceTagKey(rawTag) {
	const s = normalizeProvenanceToken(rawTag);
	if (!s) return null;
	const low = s.toLowerCase();
	if (low.startsWith('prov:')) {
		const v = normalizeProvenanceToken(s.slice(5));
		return v ? `prov:${v}` : null;
	}
	if (low.startsWith('span:')) {
		const v = normalizeProvenanceToken(s.slice(5));
		return v ? `span:${v}` : null;
	}
	if (low.startsWith('sp:')) {
		const v = normalizeProvenanceToken(s.slice(3));
		return v ? `span:${v}` : null;
	}
	if (low.startsWith('supersedes:')) {
		const v = normalizeProvenanceToken(s.slice(11));
		return v ? `supersedes:${v}` : null;
	}
	if (low.startsWith('sup:')) {
		const v = normalizeProvenanceToken(s.slice(4));
		return v ? `supersedes:${v}` : null;
	}
	if (low.startsWith('wn:sup:')) {
		const v = normalizeProvenanceToken(s.slice(7));
		return v ? `supersedes:${v}` : null;
	}
	return null;
}

export function extractProvenanceIndexKeys(card) {
	if (!card || typeof card !== 'object') return [];
	const out = new Set();
	const addPrefixed = (prefix, val) => {
		const norm = normalizeProvenanceToken(val);
		if (norm) out.add(`${prefix}${norm}`);
	};
	for (const rawTag of (Array.isArray(card.tags) ? card.tags : [])) {
		const parsed = parseProvenanceTagKey(rawTag);
		if (parsed) out.add(parsed);
	}
	for (const sp of (Array.isArray(card.source_span_ids) ? card.source_span_ids : [])) {
		addPrefixed('span:', sp);
	}
	for (const sup of (Array.isArray(card.supersedes) ? card.supersedes : [])) {
		addPrefixed('supersedes:', sup);
	}
	if (typeof card.pprov === 'string' && card.pprov.trim()) {
		addPrefixed('prov:', card.pprov);
	}
	if (typeof card.prov === 'string' && card.prov.trim()) {
		addPrefixed('prov:', card.prov);
	} else if (Array.isArray(card.prov)) {
		for (const p of card.prov) addPrefixed('prov:', p);
	}
	if (typeof card.provenance === 'string' && card.provenance.trim()) {
		addPrefixed('prov:', card.provenance);
	} else if (Array.isArray(card.provenance)) {
		for (const p of card.provenance) addPrefixed('prov:', p);
	}
	return [...out].sort();
}

function sha256Buf(buf) {
	return crypto.createHash('sha256').update(buf).digest('hex');
}

function addPosting(keysMap, keyName, posting, postingCap = POSTING_CAP) {
	let list = keysMap.get(keyName);
	if (!list) {
		list = [];
		keysMap.set(keyName, list);
	}
	// Fable R2 F1: L1 cards are exempt from > postingCap demotion.
	if (posting.layer === 'L1') {
		list.push(posting);
		return;
	}
	const nonL1Count = list.filter((p) => p.layer !== 'L1').length;
	if (nonL1Count < postingCap) {
		list.push(posting);
	}
}

export function buildKeyIndex({
	shards = [],
	l1Cards = [],
	baseSha,
	kitBaseSha8 = '00000000',
	postingCap = POSTING_CAP,
	maxCards = INDEX_50K_CARD_CAPACITY,
} = {}) {
	const effectivePostingCap = Number.isFinite(Number(postingCap)) && Number(postingCap) > 0
		? Math.floor(Number(postingCap))
		: POSTING_CAP;
	const effectiveMaxCards = Number.isFinite(Number(maxCards)) && Number(maxCards) > 0
		? Math.floor(Number(maxCards))
		: INDEX_50K_CARD_CAPACITY;
	const keysMap = new Map();
	const shardMeta = {};
	let cardCount = 0;

	const indexCardKeys = (card, posting) => {
		for (const fp of (card.fps || [])) addPosting(keysMap, `fp:${fp}`, posting, effectivePostingCap);
		for (const f of (card.files || [])) {
			const nf = String(f).replace(/\\/g, '/');
			addPosting(keysMap, `file:${nf}`, posting, effectivePostingCap);
			for (const sym of (card.syms || [])) addPosting(keysMap, `file:${nf}#${sym}`, posting, effectivePostingCap);
		}
		for (const provKey of extractProvenanceIndexKeys(card)) {
			addPosting(keysMap, provKey, posting, effectivePostingCap);
		}
	};

	// Index L1 cards first so they are always preserved and exempt from > postingCap cap.
	for (const c of l1Cards) {
		cardCount += 1;
		if (cardCount > effectiveMaxCards) {
			throw new MemorySecurityError(`B-Offset index card count exceeds capacity ${effectiveMaxCards}`, 'INDEX_CARD_CAPACITY_EXCEEDED');
		}
		const posting = {
			shard: '__L1__',
			offset: -1,
			length: 0,
			id: c.id,
			layer: 'L1',
			security: Boolean(c.security),
		};
		indexCardKeys(c, posting);
	}

	const seenNames = new Set();
	for (const s of shards) {
		if (seenNames.has(s.name)) {
			throw new MemorySecurityError(`duplicate shard name in index build: ${s.name}`, 'DUPLICATE_SHARD_NAME');
		}
		seenNames.add(s.name);
		const st = assertSafeRegularFile(s.filePath, { maxBytes: SHARD_MAX_BYTES });
		if (!st) continue;
		const buf = fs.readFileSync(s.filePath);
		const blobSha256 = sha256Buf(buf);
		shardMeta[s.name] = {
			file: path.basename(s.filePath),
			size: buf.length,
			mtimeMs: st.mtimeMs,
			ino: st.ino,
			blobSha256,
		};

		let offset = 0;
		const text = buf.toString('utf8');
		const lines = text.split('\n');
		for (const rawLine of lines) {
			const lineBytes = Buffer.byteLength(rawLine, 'utf8');
			const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
			if (clean !== '') {
				let card;
				try {
					card = JSON.parse(clean);
				} catch {
					throw new MemorySecurityError(`corrupt JSON in shard ${s.name}`, 'CORRUPT_SHARD');
				}
				const vc = validateCardRow(card);
				if (!vc.ok) {
					throw new MemorySecurityError(`invalid card in shard ${s.name}: ${vc.errors.join('; ')}`, 'INVALID_SHARD_CARD');
				}
				cardCount += 1;
				if (cardCount > effectiveMaxCards) {
					throw new MemorySecurityError(`B-Offset index card count exceeds capacity ${effectiveMaxCards}`, 'INDEX_CARD_CAPACITY_EXCEEDED');
				}
				const posting = {
					shard: s.name,
					offset,
					length: lineBytes,
					id: card.id,
					layer: 'L2',
					security: Boolean(card.security),
				};
				indexCardKeys(card, posting);
			}
			offset += lineBytes + 1;
		}
	}

	const keys = {};
	for (const k of [...keysMap.keys()].sort()) keys[k] = keysMap.get(k);
	return {
		version: 1,
		baseSha: String(baseSha || ''),
		kitBaseSha8: String(kitBaseSha8 || '00000000').slice(0, 8),
		cardCount,
		capacityLimit: effectiveMaxCards,
		capacityTier: cardCount > INDEX_TRIGGER_CARDS ? '50k' : 'standard',
		shards: shardMeta,
		keys,
	};
}

export function writeBOffsetIndex({ commonDir, index, key, kid = 'k1', maxBytes = null } = {}) {
	if (!key) throw new MemorySecurityError('signing key required for B-Offset index', 'NULL_KEY');
	const baseSha = String(index?.baseSha || '');
	const kitBaseSha8 = String(index?.kitBaseSha8 || '');
	if (!SHA40.test(baseSha) || !SHA8.test(kitBaseSha8)) {
		throw new MemorySecurityError('invalid baseSha or kitBaseSha8 for B-Offset index filename', 'INVALID_INDEX_NAME');
	}
	if (Number.isFinite(Number(index?.cardCount)) && Number(index.cardCount) > INDEX_50K_CARD_CAPACITY) {
		throw new MemorySecurityError(`B-Offset index cardCount exceeds ${INDEX_50K_CARD_CAPACITY}`, 'INDEX_CARD_CAPACITY_EXCEEDED');
	}
	const absCommon = path.resolve(commonDir);
	const memDir = path.join(absCommon, 'kit-memory');
	if (hasSymlinkAncestor(memDir, absCommon)) {
		throw new MemorySecurityError(`kit-memory traverses symlink/junction: ${memDir}`, 'SYMLINK_REJECTED');
	}
	fs.mkdirSync(memDir, { recursive: true });
	const fileName = `base-index.${baseSha}.${kitBaseSha8}.json`;
	const outPath = path.join(memDir, fileName);
	const signed = signMemoryRow(index, key, kid);
	const payload = JSON.stringify(signed);
	const effectiveMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
		? Math.floor(Number(maxBytes))
		: ((Number(index?.cardCount) > INDEX_TRIGGER_CARDS || index?.capacityTier === '50k')
			? INDEX_50K_MAX_BYTES
			: INDEX_MAX_BYTES);
	if (Buffer.byteLength(payload, 'utf8') > effectiveMaxBytes) {
		throw new MemorySecurityError(`B-Offset index exceeds ${effectiveMaxBytes} bytes`, 'INDEX_OVERSIZE');
	}
	const tmp = `${outPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
	renameWithRetry(tmp, outPath);
	return outPath;
}

/**
 * Read and verify a signed B-Offset index.
 *
 * Args:
 *     indexPath: path of base-index.<baseSha>.<kitBaseSha8>.json
 *     key: HMAC key or key ring
 *     shardsDir: folder holding the shard files the index names
 *     expectedBaseSha: when given, the index must have been built for exactly this base commit
 *     expectedKitBaseSha8: when given, the index must carry exactly this kit base id
 *     allowEmptyShards: an index naming no shard is rejected unless this is true
 *     stopAt: folder at which the symlink-ancestor walk stops (a system root such as macOS /var or /tmp may be a link)
 *     maxBytes: byte limit for the index file (defaults to INDEX_50K_MAX_BYTES = 16 MB)
 *
 * Returns:
 *     { ok: true, index }
 */
export function readBOffsetIndex({
	indexPath,
	key,
	shardsDir = null,
	expectedBaseSha = null,
	expectedKitBaseSha8 = null,
	allowEmptyShards = false,
	stopAt = null,
	maxBytes = INDEX_50K_MAX_BYTES,
} = {}) {
	if (!key) throw new MemorySecurityError('signing key required to verify B-Offset index', 'NULL_KEY');
	const abs = path.resolve(indexPath);
	if (hasSymlinkAncestor(abs, stopAt)) {
		throw new MemorySecurityError(`index path traverses symlink/junction: ${abs}`, 'SYMLINK_REJECTED');
	}
	const effectiveMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
		? Math.floor(Number(maxBytes))
		: INDEX_50K_MAX_BYTES;
	const st = assertSafeRegularFile(abs, { maxBytes: effectiveMaxBytes, stopAt });
	if (!st) throw new MemorySecurityError(`missing B-Offset index: ${abs}`, 'MISSING_INDEX');
	let doc;
	try {
		doc = JSON.parse(fs.readFileSync(abs, 'utf8'));
	} catch {
		throw new MemorySecurityError('corrupt B-Offset index JSON', 'CORRUPT_INDEX');
	}
	if (!verifyMemoryRow(doc, key)) {
		throw new MemorySecurityError('B-Offset index HMAC verification failed', 'INDEX_HMAC_TAMPER');
	}
	if (Number.isFinite(Number(doc.cardCount)) && Number(doc.cardCount) > INDEX_50K_CARD_CAPACITY) {
		throw new MemorySecurityError(`B-Offset index cardCount exceeds ${INDEX_50K_CARD_CAPACITY}`, 'INDEX_CARD_CAPACITY_EXCEEDED');
	}
	// The signature only proves the index was written by us; it must also be the index for the base commit the caller is on.
	if (expectedBaseSha !== null && expectedBaseSha !== undefined) {
		if (!SHA40.test(String(expectedBaseSha)) || String(doc.baseSha || '') !== String(expectedBaseSha)) {
			throw new MemorySecurityError('B-Offset index baseSha does not match the expected base commit', 'INDEX_BASE_MISMATCH');
		}
	}
	if (expectedKitBaseSha8 !== null && expectedKitBaseSha8 !== undefined) {
		if (!SHA8.test(String(expectedKitBaseSha8)) || String(doc.kitBaseSha8 || '') !== String(expectedKitBaseSha8)) {
			throw new MemorySecurityError('B-Offset index kitBaseSha8 does not match the expected kit base', 'INDEX_KIT_BASE_MISMATCH');
		}
	}
	const shardEntries = doc.shards && typeof doc.shards === 'object' && !Array.isArray(doc.shards) ? Object.entries(doc.shards) : [];
	if (shardEntries.length === 0 && allowEmptyShards !== true) {
		throw new MemorySecurityError('B-Offset index names no shards', 'EMPTY_INDEX_SHARDS');
	}
	// Fable R2 F3: verify every L2 shard exists, <= 256 KB, and matches blob SHA-256. A shard whose size, mtime and inode
	// match a file this process already hashed against the same SHA is not hashed again.
	if (shardEntries.length > 0) {
		if (!shardsDir) {
			throw new MemorySecurityError('shardsDir is required to verify B-Offset index shards', 'MISSING_SHARDS_DIR');
		}
		const absShardsDir = path.resolve(shardsDir);
		for (const [name, meta] of shardEntries) {
			const safeFile = path.basename(String(meta?.file || ''));
			if (!safeFile || safeFile !== meta.file) {
				throw new MemorySecurityError(`invalid shard filename in index: ${name}`, 'INVALID_SHARD_NAME');
			}
			const shardPath = path.join(absShardsDir, safeFile);
			const sst = assertSafeRegularFile(shardPath, { maxBytes: SHARD_MAX_BYTES, stopAt });
			if (!sst) {
				throw new MemorySecurityError(`indexed shard missing: ${name}`, 'MISSING_SHARD');
			}
			const memo = VERIFIED_SHARD_STATS.get(shardPath);
			if (memo && memo.sha === meta.blobSha256 && memo.size === sst.size && memo.mtimeMs === sst.mtimeMs && memo.ino === sst.ino) {
				continue;
			}
			const actualSha = sha256Buf(fs.readFileSync(shardPath));
			if (actualSha !== meta.blobSha256) {
				VERIFIED_SHARD_STATS.delete(shardPath);
				throw new MemorySecurityError(`shard ${name} blob SHA drift detected`, 'SHARD_SHA_DRIFT');
			}
			VERIFIED_SHARD_STATS.set(shardPath, { sha: actualSha, size: sst.size, mtimeMs: sst.mtimeMs, ino: sst.ino });
		}
	}
	return { ok: true, index: doc };
}

export function lookupBOffsetIndex(index, {
	files = [],
	syms = [],
	fps = [],
	prov = [],
	spans = [],
	supersedes = [],
	tags = [],
} = {}) {
	const seen = new Map();
	const keys = (index && index.keys) || {};
	const collect = (k) => {
		const list = keys[k];
		if (!Array.isArray(list)) return;
		for (const p of list) {
			if (!seen.has(p.id)) seen.set(p.id, p);
		}
	};
	for (const fp of fps) collect(`fp:${fp}`);
	for (const f of files) {
		const nf = String(f).replace(/\\/g, '/');
		collect(`file:${nf}`);
		for (const s of syms) collect(`file:${nf}#${s}`);
	}
	for (const p of prov) {
		const parsed = parseProvenanceTagKey(p);
		if (parsed) collect(parsed);
		else {
			const norm = normalizeProvenanceToken(p);
			if (norm) collect(`prov:${norm}`);
		}
	}
	for (const sp of spans) {
		const parsed = parseProvenanceTagKey(sp);
		if (parsed) collect(parsed);
		else {
			const norm = normalizeProvenanceToken(sp);
			if (norm) collect(`span:${norm}`);
		}
	}
	for (const sup of supersedes) {
		const parsed = parseProvenanceTagKey(sup);
		if (parsed) collect(parsed);
		else {
			const norm = normalizeProvenanceToken(sup);
			if (norm) collect(`supersedes:${norm}`);
		}
	}
	for (const rawTag of tags) {
		const parsed = parseProvenanceTagKey(rawTag);
		if (parsed) collect(parsed);
	}
	return [...seen.values()];
}

// Cold archive: append-only archive.jsonl -> archive-NNN.jsonl <= 256 KB; protects live high-sev/security/decision.
export function archiveColdCards({ archiveDir, cards = [], stopAt = null } = {}) {
	const dir = path.resolve(archiveDir);
	if (hasSymlinkAncestor(dir, stopAt)) {
		throw new MemorySecurityError(`archive dir traverses symlink/junction: ${dir}`, 'SYMLINK_REJECTED');
	}
	fs.mkdirSync(dir, { recursive: true });
	const archivedIds = [];
	const blockedIds = [];

	const eligible = [];
	for (const c of cards) {
		const isLive = !c.retired;
		const isHighSev = Number(c.sev) >= 2;
		const isSecurity = Boolean(c.security);
		const isDecision = c.kind === 'decision';
		if (isLive && (isHighSev || isSecurity || isDecision)) {
			blockedIds.push(c.id);
			continue;
		}
		eligible.push(c);
	}

	// Lines are buffered per part file and each file is appended once, after every card serialized cleanly. A part file
	// that is already over the cap (or would go over) is skipped for the next part instead of aborting the whole run.
	let targetPath = path.join(dir, 'archive.jsonl');
	let partNum = 0;
	const pending = new Map();
	const pickTarget = (addBytes) => {
		while (true) {
			const candidate = partNum === 0
				? path.join(dir, 'archive.jsonl')
				: path.join(dir, `archive-${String(partNum).padStart(3, '0')}.jsonl`);
			let entry = pending.get(candidate);
			if (!entry) {
				const st = assertSafeRegularFile(candidate, { maxBytes: Number.MAX_SAFE_INTEGER, stopAt: dir });
				entry = { size: st ? st.size : 0, lines: [] };
				pending.set(candidate, entry);
			}
			if (entry.size + addBytes <= ARCHIVE_MAX_BYTES) return { candidate, entry };
			partNum += 1;
		}
	};

	for (const c of eligible) {
		const line = `${serializeCardRow(c)}\n`;
		const lineBytes = Buffer.byteLength(line, 'utf8');
		const { candidate, entry } = pickTarget(lineBytes);
		entry.lines.push(line);
		entry.size += lineBytes;
		targetPath = candidate;
		archivedIds.push(c.id);
	}
	for (const [file, entry] of pending) {
		if (entry.lines.length > 0) fs.appendFileSync(file, entry.lines.join(''), { encoding: 'utf8', mode: 0o600 });
	}

	return { ok: true, archivedIds, blockedIds, archivePath: targetPath };
}
