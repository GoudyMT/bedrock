// U1 (EVT-0461-P3 S1/S3/S4): Sharded L2, HMAC-Bound B-Offset Index, $0 Subject Router & Cold Archive.
// Pure Node, zero SQLite, zero legacy flat index. Fail-closed exitCode=2 (hookFault=true) on tamper/symlink/oversize.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasSymlinkAncestor, signMemoryRow, verifyMemoryRow } from './contracts.mjs';
import { assertSafeRegularFile, MemorySecurityError, renameWithRetry, serializeCardRow, validateCardRow } from './memory-core.mjs';

export const SHARD_MAX_BYTES = 262144; // 256 KB
export const OVERFLOW_RATIO = 0.8;
export const OVERFLOW_CLUSTER_MIN = 25;
export const PART_MAX_BYTES = 209715; // <= 80% of 256 KB
export const POSTING_CAP = 64;
export const INDEX_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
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
	if (!parsed || !Array.isArray(parsed.shards)) {
		throw new MemorySecurityError('shards.json missing shards array', 'INVALID_SHARDS_CONFIG');
	}
	return { ok: true, version: parsed.version || 1, shards: parsed.shards };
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

function sha256Buf(buf) {
	return crypto.createHash('sha256').update(buf).digest('hex');
}

function addPosting(keysMap, keyName, posting) {
	let list = keysMap.get(keyName);
	if (!list) {
		list = [];
		keysMap.set(keyName, list);
	}
	// Fable R2 F1: L1 cards are exempt from > 64 posting cap demotion.
	if (posting.layer === 'L1') {
		list.push(posting);
		return;
	}
	const nonL1Count = list.filter((p) => p.layer !== 'L1').length;
	if (nonL1Count < POSTING_CAP) {
		list.push(posting);
	}
}

export function buildKeyIndex({ shards = [], l1Cards = [], baseSha, kitBaseSha8 = '00000000' } = {}) {
	const keysMap = new Map();
	const shardMeta = {};

	// Index L1 cards first so they are always preserved and exempt from > 64 cap.
	for (const c of l1Cards) {
		const posting = {
			shard: '__L1__',
			offset: -1,
			length: 0,
			id: c.id,
			layer: 'L1',
			security: Boolean(c.security),
		};
		for (const fp of (c.fps || [])) addPosting(keysMap, `fp:${fp}`, posting);
		for (const f of (c.files || [])) {
			const nf = String(f).replace(/\\/g, '/');
			addPosting(keysMap, `file:${nf}`, posting);
			for (const sym of (c.syms || [])) addPosting(keysMap, `file:${nf}#${sym}`, posting);
		}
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
				const posting = {
					shard: s.name,
					offset,
					length: lineBytes,
					id: card.id,
					layer: 'L2',
					security: Boolean(card.security),
				};
				for (const fp of (card.fps || [])) addPosting(keysMap, `fp:${fp}`, posting);
				for (const f of (card.files || [])) {
					const nf = String(f).replace(/\\/g, '/');
					addPosting(keysMap, `file:${nf}`, posting);
					for (const sym of (card.syms || [])) addPosting(keysMap, `file:${nf}#${sym}`, posting);
				}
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
		shards: shardMeta,
		keys,
	};
}

export function writeBOffsetIndex({ commonDir, index, key, kid = 'k1' } = {}) {
	if (!key) throw new MemorySecurityError('signing key required for B-Offset index', 'NULL_KEY');
	const baseSha = String(index?.baseSha || '');
	const kitBaseSha8 = String(index?.kitBaseSha8 || '');
	if (!SHA40.test(baseSha) || !SHA8.test(kitBaseSha8)) {
		throw new MemorySecurityError('invalid baseSha or kitBaseSha8 for B-Offset index filename', 'INVALID_INDEX_NAME');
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
	if (Buffer.byteLength(payload, 'utf8') > INDEX_MAX_BYTES) {
		throw new MemorySecurityError(`B-Offset index exceeds ${INDEX_MAX_BYTES} bytes`, 'INDEX_OVERSIZE');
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
} = {}) {
	if (!key) throw new MemorySecurityError('signing key required to verify B-Offset index', 'NULL_KEY');
	const abs = path.resolve(indexPath);
	if (hasSymlinkAncestor(abs, stopAt)) {
		throw new MemorySecurityError(`index path traverses symlink/junction: ${abs}`, 'SYMLINK_REJECTED');
	}
	const st = assertSafeRegularFile(abs, { maxBytes: INDEX_MAX_BYTES, stopAt });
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

export function lookupBOffsetIndex(index, { files = [], syms = [], fps = [] } = {}) {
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
