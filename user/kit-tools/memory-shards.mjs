// U1 (EVT-0461-P3 S1/S3/S4): Sharded L2, HMAC-Bound B-Offset Index, $0 Subject Router & Cold Archive.
// Pure Node, zero SQLite, zero legacy flat index. Fail-closed exitCode=2 (hookFault=true) on tamper/symlink/oversize.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasSymlinkAncestor, signMemoryRow, verifyMemoryRow } from './contracts.mjs';
import { assertSafeRegularFile, MemorySecurityError, serializeCardRow } from './memory-core.mjs';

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
const FENCED_PATH_RE = /^(?:\/(?:opt|srv|var|cygdrive)\/|\/mnt\/[a-zA-Z]\/|smb:\/\/|file:\/\/|~\/|\\\\|\/\/|[a-zA-Z]:[\\/])/i;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

function globToRegExp(glob) {
	const escaped = String(glob || '')
		.replace(/\\/g, '/')
		.replace(/[.+^${}()|[\]]/g, '\\$&')
		.replace(/\*\*/g, '__GLOBSTAR__')
		.replace(/\*/g, '[^/]*')
		.replace(/\?/g, '[^/]')
		.replace(/__GLOBSTAR__/g, '.*');
	return new RegExp(`^${escaped}$`);
}

export function loadShardsConfig(configPath) {
	const abs = path.resolve(configPath);
	const st = assertSafeRegularFile(abs, { maxBytes: 65536 });
	if (!st) throw new MemorySecurityError(`missing shards config: ${abs}`, 'MISSING_SHARDS_CONFIG');
	const raw = fs.readFileSync(abs, 'utf8');
	if (!PRINTABLE_ASCII.test(raw.replace(/[\r\n\t]/g, ''))) {
		throw new MemorySecurityError('shards.json must be pure ASCII', 'NON_ASCII_SHARDS');
	}
	const parsed = JSON.parse(raw);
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
	const cleaned = nfkc.replace(INVISIBLE_RE, '').trim();

	if (!cleaned || FENCED_PATH_RE.test(cleaned)) {
		return { fenced: true, shard: null, normalized: cleaned, reason: 'path_fenced' };
	}
	const slashNorm = cleaned.replace(/\\/g, '/').replace(/^\.\//, '');
	if (slashNorm.startsWith('/') || /(?:^|\/)\.\.(?:\/|$)/.test(slashNorm)) {
		return { fenced: true, shard: null, normalized: slashNorm, reason: 'traversal_fenced' };
	}

	const shards = Array.isArray(shardsConfig?.shards) ? shardsConfig.shards : [];
	for (const s of shards) {
		if (s.name === 'kit' && slashNorm === 'standards/project-adapter.md') continue;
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

	for (const s of shards) {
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
				const card = JSON.parse(clean);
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
	const memDir = path.join(path.resolve(commonDir), 'kit-memory');
	fs.mkdirSync(memDir, { recursive: true });
	const fileName = `base-index.${index.baseSha}.${index.kitBaseSha8}.json`;
	const outPath = path.join(memDir, fileName);
	const signed = signMemoryRow(index, key, kid);
	const payload = JSON.stringify(signed);
	if (Buffer.byteLength(payload, 'utf8') > INDEX_MAX_BYTES) {
		throw new MemorySecurityError(`B-Offset index exceeds ${INDEX_MAX_BYTES} bytes`, 'INDEX_OVERSIZE');
	}
	const tmp = `${outPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
	fs.renameSync(tmp, outPath);
	return outPath;
}

export function readBOffsetIndex({ indexPath, key, shardsDir = null } = {}) {
	if (!key) throw new MemorySecurityError('signing key required to verify B-Offset index', 'NULL_KEY');
	const abs = path.resolve(indexPath);
	if (hasSymlinkAncestor(abs)) {
		throw new MemorySecurityError(`index path traverses symlink/junction: ${abs}`, 'SYMLINK_REJECTED');
	}
	const st = assertSafeRegularFile(abs, { maxBytes: INDEX_MAX_BYTES });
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
	// Fable R2 F3: verify every L2 shard exists, <= 256 KB, and recheck blob SHA-256 on mtime/ino/size drift (or always).
	if (shardsDir && doc.shards && typeof doc.shards === 'object') {
		for (const [name, meta] of Object.entries(doc.shards)) {
			const shardPath = path.join(path.resolve(shardsDir), meta.file);
			const sst = assertSafeRegularFile(shardPath, { maxBytes: SHARD_MAX_BYTES });
			if (!sst) {
				throw new MemorySecurityError(`indexed shard missing: ${name}`, 'MISSING_SHARD');
			}
			const drifted = sst.mtimeMs !== meta.mtimeMs || sst.ino !== meta.ino || sst.size !== meta.size;
			if (drifted || true) {
				const actualSha = sha256Buf(fs.readFileSync(shardPath));
				if (actualSha !== meta.blobSha256) {
					throw new MemorySecurityError(`shard ${name} blob SHA drift detected`, 'SHARD_SHA_DRIFT');
				}
			}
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
export function archiveColdCards({ archiveDir, cards = [] } = {}) {
	const dir = path.resolve(archiveDir);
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

	let targetPath = path.join(dir, 'archive.jsonl');
	let partNum = 0;
	const pickTarget = (addBytes) => {
		while (true) {
			const candidate = partNum === 0
				? path.join(dir, 'archive.jsonl')
				: path.join(dir, `archive-${String(partNum).padStart(3, '0')}.jsonl`);
			const st = assertSafeRegularFile(candidate, { maxBytes: ARCHIVE_MAX_BYTES, stopAt: dir });
			const curSize = st ? st.size : 0;
			if (curSize + addBytes <= ARCHIVE_MAX_BYTES) return candidate;
			partNum += 1;
		}
	};

	for (const c of eligible) {
		const line = `${serializeCardRow(c)}\n`;
		const lineBytes = Buffer.byteLength(line, 'utf8');
		targetPath = pickTarget(lineBytes);
		fs.appendFileSync(targetPath, line, { encoding: 'utf8', mode: 0o600 });
		archivedIds.push(c.id);
	}

	return { ok: true, archivedIds, blockedIds, archivePath: targetPath };
}
