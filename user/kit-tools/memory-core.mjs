// U1 (EVT-0461 Spoke A + P2 C1/C2): Pure-Node Memory Brain Core & 3-Layer Shelf.
// Zero SQLite, zero daemons, zero legacy flat index. Fail-closed exitCode=2 (hookFault=true) on FS/HMAC tamper.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hasSymlinkAncestor, signMemoryRow, verifyMemoryRow } from './contracts.mjs';
import { lexSymbols } from './m4a-pyramid.mjs';

export const CARD_MAX_BYTES = 768;
export const L1_MAX_ROWS = 25;
export const L1_MAX_BYTES = 65536;
export const L2_MAX_BYTES = 262144;
export const INJECT_CARD_MAX_BYTES = 450;
export const INJECT_CARD_HARD_BYTES = 600;
export const SESSION_CAP_BYTES = 3000;
export const ABSTAIN_THRESHOLD = 4.0;
export const STAGE_CAPS = Object.freeze({
	preEdit: 600,
	preTool: 600,
	cli: 900,
	preCommit: 1200,
	review: 1200,
});

const CARD_KINDS = new Set(['trap', 'recipe', 'decision']);
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const BANNED_STANDALONE_TAG = /^(?:security|rule:.*)$/i;
const SHA40 = /^[0-9a-f]{40}$/i;

export class MemorySecurityError extends Error {
	constructor(message, code = 'MEMORY_SECURITY_FAULT') {
		super(message);
		this.name = 'MemorySecurityError';
		this.code = code;
		this.exitCode = 2;
		this.hookFault = true;
	}
}

function isObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normRel(p) {
	return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isLink(p) {
	try {
		if (fs.lstatSync(p).isSymbolicLink()) return true;
		fs.readlinkSync(p);
		return true;
	} catch {
		return false;
	}
}

export function assertSafeRegularFile(filePath, { maxBytes = L2_MAX_BYTES, stopAt = null } = {}) {
	const abs = path.resolve(filePath);
	if (hasSymlinkAncestor(abs, stopAt) || isLink(abs)) {
		throw new MemorySecurityError(`symlink or junction rejected: ${abs}`, 'SYMLINK_REJECTED');
	}
	const st = fs.lstatSync(abs, { throwIfNoEntry: false });
	if (!st) return null;
	if (!st.isFile()) {
		throw new MemorySecurityError(`not a regular file: ${abs}`, 'NOT_REGULAR_FILE');
	}
	if (st.nlink !== 1) {
		throw new MemorySecurityError(`hardlink rejected (nlink=${st.nlink}): ${abs}`, 'HARDLINK_REJECTED');
	}
	if (st.size > maxBytes) {
		throw new MemorySecurityError(`file exceeds ${maxBytes} bytes (${st.size}): ${abs}`, 'FILE_OVERSIZE');
	}
	return st;
}

export function char3Grams(text) {
	const clean = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
	const grams = new Set();
	if (clean.length < 3) return grams;
	for (let i = 0; i <= clean.length - 3; i += 1) {
		grams.add(clean.slice(i, i + 3));
	}
	return grams;
}

function jaccard3(aSet, bSet) {
	if (aSet.size === 0 || bSet.size === 0) return 0;
	let inter = 0;
	const [small, big] = aSet.size <= bSet.size ? [aSet, bSet] : [bSet, aSet];
	for (const g of small) if (big.has(g)) inter += 1;
	const union = aSet.size + bSet.size - inter;
	return union === 0 ? 0 : inter / union;
}

export function validateCardRow(card) {
	const errors = [];
	if (!isObject(card)) return { ok: false, errors: ['card is not an object'] };
	if (typeof card.id !== 'string' || card.id.trim() === '') errors.push('id is required');
	if (!CARD_KINDS.has(card.kind)) errors.push('kind must be trap, recipe, or decision');
	if (typeof card.class !== 'string' || card.class.trim() === '') errors.push('class is required');
	const cueText = typeof card.cue === 'string' ? card.cue : (typeof card.do === 'string' ? card.do : '');
	if (cueText.trim() === '') errors.push('cue or do is required');
	if (card.sev !== undefined && !(Number.isFinite(card.sev) && card.sev > 0)) errors.push('sev must be > 0');
	if (card.trust !== undefined && !(Number.isFinite(card.trust) && card.trust >= 0)) errors.push('trust must be >= 0');
	const line = JSON.stringify(card);
	if (/[\r\n]/.test(line)) errors.push('card row contains newline');
	if (!PRINTABLE_ASCII.test(line)) errors.push('card row must be pure ASCII');
	if (Buffer.byteLength(line, 'utf8') > CARD_MAX_BYTES) errors.push(`card row exceeds ${CARD_MAX_BYTES} bytes`);
	return { ok: errors.length === 0, errors };
}

// F5: deterministic bounded serializer (files<=8, syms<=8, fps<=6, ofps<=4, pure ASCII <= 768 B).
export function serializeCardRow(card) {
	if (!isObject(card)) throw new TypeError('card must be an object');
	const out = { ...card };
	if (Array.isArray(out.files)) out.files = out.files.slice(0, 8).map(normRel);
	if (Array.isArray(out.syms)) out.syms = out.syms.slice(0, 8).map(String);
	if (Array.isArray(out.fps)) out.fps = out.fps.slice(0, 6).map(String);
	if (Array.isArray(out.ofps)) out.ofps = out.ofps.slice(0, 4).map(String);
	const line = JSON.stringify(out);
	if (!PRINTABLE_ASCII.test(line)) throw new MemorySecurityError('serialized card is non-ASCII', 'NON_ASCII_CARD');
	if (Buffer.byteLength(line, 'utf8') > CARD_MAX_BYTES) {
		throw new MemorySecurityError(`serialized card exceeds ${CARD_MAX_BYTES} bytes`, 'CARD_OVERSIZE');
	}
	return line;
}

function parseJsonlStrict(raw, { maxRows = Infinity, sourceLabel = 'jsonl' } = {}) {
	const lines = String(raw || '').split('\n');
	const rows = [];
	for (let i = 0; i < lines.length; i += 1) {
		const rawLine = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
		if (rawLine === '') continue;
		if (!PRINTABLE_ASCII.test(rawLine) || Buffer.byteLength(rawLine, 'utf8') > CARD_MAX_BYTES) {
			throw new MemorySecurityError(`${sourceLabel} line ${i + 1} violates ASCII/768B contract`, 'CORRUPT_JSONL');
		}
		let parsed;
		try {
			parsed = JSON.parse(rawLine);
		} catch {
			throw new MemorySecurityError(`${sourceLabel} line ${i + 1} is invalid JSON`, 'CORRUPT_JSONL');
		}
		const v = validateCardRow(parsed);
		if (!v.ok) {
			throw new MemorySecurityError(`${sourceLabel} line ${i + 1}: ${v.errors.join('; ')}`, 'INVALID_CARD');
		}
		rows.push(parsed);
		if (rows.length > maxRows) {
			throw new MemorySecurityError(`${sourceLabel} exceeds ${maxRows} rows`, 'MAX_ROWS_EXCEEDED');
		}
	}
	return rows;
}

function writeAtomic(filePath, content) {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
	fs.renameSync(tmp, filePath);
}

function readGitBlob(repoRoot, baseSha, relPath) {
	if (!SHA40.test(String(baseSha || ''))) return null;
	const r = spawnSync('git', ['-C', repoRoot, 'show', `${baseSha}:${relPath}`], {
		encoding: 'utf8',
		windowsHide: true,
		maxBuffer: L2_MAX_BYTES * 2,
	});
	if (r.status !== 0) return null;
	return r.stdout;
}

function loadL3Curated(l3Path, key, stopAt) {
	const st = assertSafeRegularFile(l3Path, { maxBytes: L2_MAX_BYTES, stopAt });
	if (!st) return { cards: [], quarantined: false, quarantinePath: null };
	// F1: null-key fail-closed exit 2 whenever L3 exists.
	if (key === null || key === undefined) {
		throw new MemorySecurityError('L3 curated-cards.jsonl present but signing key is null', 'NULL_KEY');
	}
	const raw = fs.readFileSync(l3Path, 'utf8');
	const lines = raw.split('\n');
	// Verify ALL complete rows BEFORE deciding whether trailing line is a pure torn JSON write.
	const completeLines = [];
	let tornTail = null;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
		if (line === '') continue;
		const isLastNonEmpty = lines.slice(i + 1).every((rest) => rest.replace(/\r$/, '') === '');
		try {
			const obj = JSON.parse(line);
			completeLines.push({ idx: i + 1, obj });
		} catch {
			if (isLastNonEmpty) {
				tornTail = line;
			} else {
				// Torn-before-tamper or mid-file corruption -> fail-closed exit 2.
				throw new MemorySecurityError(`L3 corrupt JSON at non-tail line ${i + 1}`, 'CORRUPT_L3');
			}
		}
	}

	const verified = [];
	for (const { idx, obj } of completeLines) {
		let ok = false;
		try {
			ok = verifyMemoryRow(obj, key);
		} catch {
			ok = false;
		}
		if (!ok) {
			throw new MemorySecurityError(`L3 HMAC verification failed at line ${idx}`, 'HMAC_TAMPER');
		}
		const v = validateCardRow(obj);
		if (!v.ok) {
			throw new MemorySecurityError(`L3 invalid card at line ${idx}: ${v.errors.join('; ')}`, 'INVALID_L3_CARD');
		}
		verified.push({ ...obj, _layer: 'L3' });
	}

	if (tornTail !== null) {
		const sha8 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
		const qPath = path.join(path.dirname(l3Path), `.quarantine.${sha8}.jsonl`);
		writeAtomic(qPath, raw);
		return { cards: [], quarantined: true, quarantinePath: qPath };
	}
	return { cards: verified, quarantined: false, quarantinePath: null };
}

export function loadShelf({
	repoRoot,
	commonDir,
	baseSha = null,
	key = null,
	l1Path = null,
	l2Path = null,
	l3Path = null,
} = {}) {
	const root = path.resolve(repoRoot || process.cwd());
	const common = commonDir ? path.resolve(commonDir) : path.join(root, '.git');
	const memDir = path.join(common, 'kit-memory');
	const pL1 = l1Path ? path.resolve(l1Path) : path.join(root, 'project', '.claude', 'memory-base.jsonl');
	const pL2 = l2Path ? path.resolve(l2Path) : path.join(root, 'docs', 'memory', 'cards.jsonl');
	const pL3 = l3Path ? path.resolve(l3Path) : path.join(memDir, 'curated-cards.jsonl');

	const allCards = [];

	// Layer 1: Base universal traps (<= 25 rows, <= 64 KB).
	const st1 = assertSafeRegularFile(pL1, { maxBytes: L1_MAX_BYTES, stopAt: root });
	if (st1) {
		const l1Rows = parseJsonlStrict(fs.readFileSync(pL1, 'utf8'), { maxRows: L1_MAX_ROWS, sourceLabel: 'L1' });
		for (const r of l1Rows) allCards.push({ ...r, _layer: 'L1' });
	}

	// Layer 2: Repo cards cached per baseSha in <commonDir>/kit-memory/base-shelf.<sha>.jsonl (F2 trust boundary).
	let l2Raw = null;
	if (baseSha && SHA40.test(baseSha)) {
		const cachePath = path.join(memDir, `base-shelf.${baseSha}.jsonl`);
		const stCache = assertSafeRegularFile(cachePath, { maxBytes: L2_MAX_BYTES, stopAt: common });
		if (stCache) {
			l2Raw = fs.readFileSync(cachePath, 'utf8');
		} else {
			const blob = readGitBlob(root, baseSha, 'docs/memory/cards.jsonl');
			if (blob !== null) {
				if (Buffer.byteLength(blob, 'utf8') > L2_MAX_BYTES) {
					throw new MemorySecurityError('L2 base-branch cards.jsonl exceeds 256 KB', 'L2_OVERSIZE');
				}
				writeAtomic(cachePath, blob);
				l2Raw = blob;
			}
		}
	}
	if (l2Raw === null) {
		const st2 = assertSafeRegularFile(pL2, { maxBytes: L2_MAX_BYTES, stopAt: root });
		if (st2) l2Raw = fs.readFileSync(pL2, 'utf8');
	}
	if (l2Raw !== null) {
		const l2Rows = parseJsonlStrict(l2Raw, { sourceLabel: 'L2' });
		for (const r of l2Rows) allCards.push({ ...r, _layer: 'L2' });
	}

	// Layer 3: Local HMAC-signed curated cards.
	const l3Res = loadL3Curated(pL3, key, common);
	for (const r of l3Res.cards) allCards.push(r);

	// Two-pass order-independent supersedes (F3).
	const superseded = new Set();
	for (const c of allCards) {
		if (Array.isArray(c.supersedes)) {
			for (const target of c.supersedes) {
				if (typeof target === 'string' && target) superseded.add(target);
			}
		}
	}
	const active = allCards.filter((c) => !superseded.has(c.id));

	return {
		cards: active,
		supersededIds: [...superseded],
		quarantined: l3Res.quarantined,
		quarantinePath: l3Res.quarantinePath,
	};
}

function isCardSymPinStale(card, sourcesByFile) {
	if (!card.symPin || !sourcesByFile) return false;
	const file = normRel(card.symPin.file);
	const src = sourcesByFile[file];
	if (typeof src !== 'string') return false;
	const lexed = lexSymbols(src);
	const match = lexed.symbols.find((s) => s.name === card.symPin.symbol);
	if (!match) return true;
	return match.sha256 !== card.symPin.sha256;
}

export function rankCards(cards, query = {}, opts = {}) {
	if (!Array.isArray(cards) || cards.length === 0) return [];
	const qFiles = new Set((query.files || []).map(normRel));
	const qSyms = new Set((query.syms || []).map(String));
	const qFps = new Set((query.fps || []).map(String));
	const qTwins = new Set((query.twins || []).map(normRel));
	const qTags = new Set((query.tags || []).map((t) => String(t).toLowerCase()).filter((t) => !BANNED_STANDALONE_TAG.test(t)));
	const qDirs = new Set((query.dirs || []).map(normRel));
	const qText = typeof query.text === 'string' ? query.text : '';
	const sourcesByFile = opts.sourcesByFile || null;

	let qGrams = null;
	const getQueryGrams = () => {
		if (qGrams === null) qGrams = qText ? char3Grams(qText) : new Set();
		return qGrams;
	};

	const scored = [];
	for (const card of cards) {
		if (!isObject(card)) continue;
		if (isCardSymPinStale(card, sourcesByFile)) continue;

		const cFps = (card.fps || []).map(String);
		const cFiles = (card.files || []).map(normRel);
		const cTwins = (card.twins || []).map(normRel);
		const cSyms = (card.syms || []).map(String);
		const cDirs = (card.dirs || []).map(normRel);
		const cTags = (card.tags || []).map((t) => String(t).toLowerCase()).filter((t) => !BANNED_STANDALONE_TAG.test(t));

		const fpHit = cFps.some((x) => qFps.has(x)) ? 1 : 0;
		const fileHit = cFiles.some((x) => qFiles.has(x)) ? 1 : 0;
		const twinHit = cTwins.some((x) => qTwins.has(x)) ? 1 : 0;
		const tagHit = cTags.some((x) => qTags.has(x)) ? 1 : 0;

		// Hard key gate: must match fp | file | twin | non-banned class-tag (bans bare dir & security/rule:*).
		if (!fpHit && !fileHit && !twinHit && !tagHit) continue;

		const symHit = cSyms.some((x) => qSyms.has(x)) ? 1 : 0;
		const dirHit = cDirs.some((x) => qDirs.has(x)) ? 1 : 0;

		// Lazy char3Grams (F4): only computed for candidates that pass the hard-key gate.
		let j3 = 0;
		if (qText) {
			if (typeof opts.onChar3Grams === 'function') opts.onChar3Grams(card.id);
			const cardText = `${card.cue || card.do || ''} ${card.note || ''}`;
			j3 = jaccard3(getQueryGrams(), char3Grams(cardText));
		}

		const sev = Number.isFinite(card.sev) ? card.sev : 1.0;
		const trust = Number.isFinite(card.trust) ? card.trust : 1.0;
		const rawScore = (8 * fpHit + 5 * fileHit + 2 * symHit + 4 * twinHit + 3 * tagHit + 2 * dirHit + 2 * j3) * sev * trust;
		if (rawScore < ABSTAIN_THRESHOLD) continue;

		scored.push({ card, score: rawScore });
	}

	scored.sort((a, b) => (b.score - a.score) || String(a.card.id).localeCompare(String(b.card.id)));

	// 1 card per class, deterministic tie-break by id.
	const seenClass = new Set();
	const picked = [];
	for (const item of scored) {
		const cls = String(item.card.class || item.card.id);
		if (seenClass.has(cls)) continue;
		seenClass.add(cls);
		picked.push(item);
	}
	return picked;
}

export function selectCards(cards, query = {}, opts = {}) {
	return rankCards(cards, query, opts);
}

function renderCardBlock(card) {
	const cue = String(card.cue || card.do || '').replace(/[\r\n]+/g, ' ').trim();
	const note = card.note ? String(card.note).replace(/[\r\n]+/g, ' ').trim() : '';
	let line = `[${card.id}|${card.kind}] ${cue}`;
	if (note) line += ` -- ${note}`;
	if (Buffer.byteLength(line, 'utf8') > INJECT_CARD_MAX_BYTES) {
		line = `${line.slice(0, INJECT_CARD_MAX_BYTES - 3)}...`;
	}
	return line;
}

export function formatDelivery(ranked, {
	stage = 'cli',
	seenIds = null,
	sessionBytesUsed = 0,
	sessionCap = SESSION_CAP_BYTES,
} = {}) {
	if (!Array.isArray(ranked) || ranked.length === 0) {
		return { text: '', bytes: 0, delivered: [] };
	}
	const stageCap = STAGE_CAPS[stage] || STAGE_CAPS.cli;
	const remainingSession = Math.max(0, sessionCap - sessionBytesUsed);
	const budget = Math.min(stageCap, remainingSession);
	if (budget <= 0) return { text: '', bytes: 0, delivered: [] };

	const lines = [];
	const delivered = [];
	let used = 0;

	for (const entry of ranked) {
		const card = entry.card || entry;
		if (!card || !card.id) continue;
		if (seenIds && seenIds.has(card.id)) continue;
		const block = renderCardBlock(card);
		const blockBytes = Buffer.byteLength(block, 'utf8');
		if (blockBytes > INJECT_CARD_HARD_BYTES) continue;
		const sep = lines.length > 0 ? 1 : 0;
		if (used + sep + blockBytes > budget) continue;
		lines.push(block);
		used += sep + blockBytes;
		delivered.push({ id: card.id, bytes: blockBytes, score: entry.score ?? null });
		if (seenIds) seenIds.add(card.id);
	}

	if (lines.length === 0) return { text: '', bytes: 0, delivered: [] };
	const text = lines.join('\n');
	return { text, bytes: Buffer.byteLength(text, 'utf8'), delivered };
}

// P2 C2: mem:miss is LOG-ONLY telemetry (never auto-patches card files).
export function recordMemMiss({ commonDir, key, sessionId, files = [], stage = 'cli', kid = 'k1' } = {}) {
	const dir = path.join(path.resolve(commonDir), 'kit-memory');
	fs.mkdirSync(dir, { recursive: true });
	const logPath = path.join(dir, 'mem-miss.jsonl');
	assertSafeRegularFile(logPath, { maxBytes: L2_MAX_BYTES * 4, stopAt: path.resolve(commonDir) });
	const baseRow = {
		at: new Date().toISOString(),
		kind: 'mem:miss',
		sessionId: String(sessionId || 'unknown'),
		stage: String(stage || 'cli'),
		files: files.slice(0, 8).map(normRel),
	};
	const row = key ? signMemoryRow(baseRow, key, kid) : baseRow;
	fs.appendFileSync(logPath, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
	return { ok: true, patched: false, logPath, row };
}
