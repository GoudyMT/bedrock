// Read-only hub-bus agent feed reader (V270-DASHBOARD Unit U2, #242 Pt2).
// Reads <busDir>/events.jsonl through safe-read.mjs (512 KiB cap, O_NOFOLLOW,
// ancestor symlink/junction guard, lstat/fstat dev/ino + nlink===1).
// Pure ASCII, 0 writes, 0 network, 0 subprocesses, rollbackLatchPath: null.
import path from 'node:path';
import { readBoundedText, SafeReadError, SAFE_READ_MAX_BYTES, scrubText } from './safe-read.mjs';
import { validateBusEvent, BUS_CLASSES } from './hub-bus.mjs';

export const AGENT_FEED_MAX_ITEMS = 200;
export const AGENT_FEED_SCHEMA_VERSION = 1;

const DECISION_KEY_RE = /^(?:ask|gate|decision)(?:[:._/-]|$)/i;
const RESOLUTION_RE = /\b(?:resolved|approved|closed|done|cleared)\b/i;
const SUMMARY_MAX_LENGTH = 160;
const LINK_ERROR_CODES = new Set(['SYMLINK_REJECTED', 'HARDLINK_REJECTED']);

function emptyFeed(overrides = {}) {
	return {
		schemaVersion: AGENT_FEED_SCHEMA_VERSION,
		stream: 'agentFeed',
		readOnly: true,
		rollbackLatchPath: null,
		items: [],
		decisionsCount: 0,
		openDecisionsCount: 0,
		totalCount: 0,
		truncated: false,
		skippedMalformed: 0,
		readError: null,
		symlinkBlocked: false,
		...overrides,
	};
}

function resolveBusDir(common, opts) {
	if (typeof opts?.busDir === 'string' && opts.busDir.trim() !== '') {
		return opts.busDir.trim();
	}
	if (typeof common === 'string' && common.trim() !== '') {
		const trimmed = common.trim();
		return opts?.directBusDir ? trimmed : path.join(trimmed, 'kit-bus');
	}
	return null;
}

function clampLimit(rawLimit) {
	if (rawLimit === undefined || rawLimit === null || rawLimit === '' || typeof rawLimit === 'boolean') {
		return AGENT_FEED_MAX_ITEMS;
	}
	const n = Number(rawLimit);
	if (!Number.isFinite(n)) return AGENT_FEED_MAX_ITEMS;
	return Math.max(1, Math.min(Math.floor(n), AGENT_FEED_MAX_ITEMS));
}

function normalizeClassFilter(clsOpt) {
	if (clsOpt === undefined || clsOpt === null || clsOpt === '') return null;
	const list = Array.isArray(clsOpt) ? clsOpt : [clsOpt];
	const valid = new Set();
	for (const entry of list) {
		if (typeof entry === 'string' && BUS_CLASSES.includes(entry)) {
			valid.add(entry);
		}
	}
	return valid;
}

function classifyKind(row) {
	if (row.cls === 'C2') return 'urgent';
	if (row.cls === 'C1' && DECISION_KEY_RE.test(row.key)) return 'decision';
	if (row.cls === 'C1') return 'sync';
	return 'log';
}

function isResolvedLater(validRows, index) {
	const current = validRows[index].row;
	const hasReq = current.requestId !== undefined;
	for (let j = index + 1; j < validRows.length; j += 1) {
		const later = validRows[j].row;
		const sameTarget = (hasReq && later.requestId === current.requestId) || later.key === current.key;
		if (!sameTarget) continue;
		if (RESOLUTION_RE.test(later.msg) || RESOLUTION_RE.test(later.key)) {
			return true;
		}
	}
	return false;
}

/**
 * Reads and projects <busDir>/events.jsonl into a bounded, scrubbed, read-only agent feed snapshot.
 *
 * Args:
 *     common: git common dir (or direct bus dir when opts.directBusDir is true)
 *     opts: optional { busDir, directBusDir, cls, filter, limit, maxBytes, stopAt, platform, fs }
 *
 * Returns:
 *     Agent feed snapshot object with schemaVersion: 1 and readOnly: true
 */
export function readAgentFeed(common, opts = {}) {
	const safeOpts = opts && typeof opts === 'object' ? opts : {};
	const busDir = resolveBusDir(common, safeOpts);
	if (!busDir) return emptyFeed();

	const eventsPath = path.join(busDir, 'events.jsonl');
	let rawText;
	try {
		rawText = readBoundedText(eventsPath, {
			maxBytes: safeOpts.maxBytes,
			stopAt: safeOpts.stopAt,
			platform: safeOpts.platform,
			fs: safeOpts.fs,
		});
	} catch (err) {
		if (err instanceof SafeReadError) {
			if (err.code === 'MISSING_FILE') return emptyFeed();
			if (LINK_ERROR_CODES.has(err.code)) {
				return emptyFeed({ symlinkBlocked: true, readError: err.code });
			}
			return emptyFeed({
				readError: err.code,
				truncated: err.code === 'FILE_OVERSIZE',
			});
		}
		return emptyFeed({ readError: 'READ_FAULT' });
	}

	const lines = rawText.split(/\r?\n/);
	const validRows = [];
	let skippedMalformed = 0;

	for (const line of lines) {
		if (line.trim() === '') continue;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			skippedMalformed += 1;
			continue;
		}
		if (!validateBusEvent(parsed).ok) {
			skippedMalformed += 1;
			continue;
		}
		validRows.push({ seq: validRows.length + 1, row: parsed });
	}

	const projected = validRows.map((entry, idx) => {
		const { row, seq } = entry;
		const kind = classifyKind(row);
		const isDecisionKind = kind === 'urgent' || kind === 'decision';
		const decisionState = isDecisionKind
			? (isResolvedLater(validRows, idx) ? 'resolved' : 'open')
			: null;
		return {
			seq,
			id: scrubText(row.id),
			cls: row.cls,
			at: row.at,
			from: scrubText(row.from),
			to: scrubText(row.to),
			groupKey: scrubText(row.key),
			kind,
			summary: scrubText(row.msg, { maxLength: SUMMARY_MAX_LENGTH }),
			decisionState,
			requestId: row.requestId !== undefined ? scrubText(row.requestId) : null,
			threadId: row.threadId !== undefined ? scrubText(row.threadId) : null,
		};
	});

	const clsSet = normalizeClassFilter(safeOpts.cls);
	const filterMode = safeOpts.filter === 'decisions' ? 'decisions' : 'all';

	const filtered = projected.filter((item) => {
		if (clsSet !== null && !clsSet.has(item.cls)) return false;
		if (filterMode === 'decisions' && item.kind !== 'decision' && item.kind !== 'urgent') return false;
		return true;
	});

	const limit = clampLimit(safeOpts.limit);
	const truncated = filtered.length > limit;
	const items = truncated ? filtered.slice(-limit) : filtered;

	let decisionsCount = 0;
	let openDecisionsCount = 0;
	for (const item of items) {
		if (item.kind === 'decision' || item.kind === 'urgent') {
			decisionsCount += 1;
			if (item.decisionState === 'open') openDecisionsCount += 1;
		}
	}

	return {
		schemaVersion: AGENT_FEED_SCHEMA_VERSION,
		stream: 'agentFeed',
		readOnly: true,
		rollbackLatchPath: null,
		items,
		decisionsCount,
		openDecisionsCount,
		totalCount: filtered.length,
		truncated,
		skippedMalformed,
		readError: null,
		symlinkBlocked: false,
	};
}

export const AGENT_FEED_STREAM_DESCRIPTOR = Object.freeze({
	id: 'agentFeed',
	key: 'agentFeed',
	stream: 'agentFeed',
	schemaVersion: AGENT_FEED_SCHEMA_VERSION,
	readOnly: true,
	method: 'GET',
	maxBytes: SAFE_READ_MAX_BYTES,
	readSnapshot: (common, opts) => readAgentFeed(common, opts),
});
