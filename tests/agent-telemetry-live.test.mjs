import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import {
	DISCOVER_MAX_BYTES,
	discoverAgentTelemetry,
	discoverContextSources,
	parseContextJsonl,
} from '../user/kit-tools/agent-telemetry-discover.mjs';
import { readAgentsStream } from '../user/kit-tools/stream-readers.mjs';

kitTemp.sessionRoot();

function makeTempDir(prefix = 'agent-telemetry-live-') {
	return kitTemp.makeTemp(prefix);
}

function writeSessionJsonl(dir, filename, lines) {
	const file = path.join(dir, filename);
	fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n', 'utf8');
	return file;
}

// why: catches regressions in parsing live session JSONL context and cache telemetry fields
test('discoverAgentTelemetry extracts contextPct, cacheHitPct, model, and contextTokens from session JSONL', () => {
	const dir = makeTempDir();
	try {
		const sessionDir = path.join(dir, 'kit-agent-sessions');
		fs.mkdirSync(sessionDir, { recursive: true });
		writeSessionJsonl(sessionDir, 'builder-u10.jsonl', [
			{
				type: 'assistant',
				sessionId: 'builder-u10',
				timestamp: '2026-12-31T10:00:00.000Z',
				message: {
					model: 'claude-sonnet-4-5',
					usage: {
						input_tokens: 10000,
						cache_read_input_tokens: 40000,
						cache_creation_input_tokens: 10000,
						output_tokens: 500,
					},
				},
			},
			{
				type: 'assistant',
				sessionId: 'builder-u10',
				timestamp: '2026-12-31T10:05:00.000Z',
				message: {
					model: 'claude-sonnet-4-5',
					usage: {
						input_tokens: 20000,
						cache_read_input_tokens: 60000,
						cache_creation_input_tokens: 20000,
						output_tokens: 1200,
					},
				},
			},
		]);

		const found = discoverAgentTelemetry({ dirs: [sessionDir], contextCapTokens: 200000 });
		assert.equal(found.length, 1);
		const rec = found[0];
		assert.equal(rec.id, 'builder-u10');
		assert.equal(rec.model, 'claude-sonnet-4-5');
		assert.equal(rec.contextTokens, 100000);
		assert.equal(rec.contextPct, 50);
		assert.equal(rec.cacheHitPct, 60);
		assert.equal(rec.updatedAt, '2026-12-31T10:05:00.000Z');

		const ctx = discoverContextSources({ dirs: [sessionDir], contextCapTokens: 200000 });
		assert.ok(ctx.contextSources && typeof ctx.contextSources === 'object');
		assert.equal(ctx.entries.length, 1);
		assert.ok(ctx.contextSources['builder-u10']);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches crashes or fabricated telemetry when session directories are absent
test('discoverAgentTelemetry returns empty array cleanly when nothing exists', () => {
	const dir = makeTempDir();
	try {
		const missing = path.join(dir, 'does-not-exist');
		const found = discoverAgentTelemetry({ dirs: [missing] });
		assert.deepEqual(found, []);
		const ctx = discoverContextSources({ dirs: [missing] });
		assert.equal(ctx.contextSources, null);
		assert.deepEqual(ctx.entries, []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches symlink escape reads and oversized JSONL memory spikes in telemetry discovery
test('discoverAgentTelemetry rejects symlinks and enforces 512 KiB cap', () => {
	const dir = makeTempDir();
	try {
		const sessionDir = path.join(dir, 'sessions');
		fs.mkdirSync(sessionDir, { recursive: true });

		// Oversized file (> 512 KiB) must be skipped.
		const bigFile = path.join(sessionDir, 'oversize.jsonl');
		const bigPayload = JSON.stringify({
			sessionId: 'oversize',
			model: 'claude-sonnet-4-5',
			usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			pad: 'x'.repeat(DISCOVER_MAX_BYTES + 1024),
		}) + '\n';
		fs.writeFileSync(bigFile, bigPayload, 'utf8');

		// Valid small file to link to via symlink.
		const outsideDir = path.join(dir, 'outside');
		fs.mkdirSync(outsideDir, { recursive: true });
		const targetFile = writeSessionJsonl(outsideDir, 'secret-target.jsonl', [
			{
				sessionId: 'symlinked',
				model: 'claude-sonnet-4-5',
				usage: { input_tokens: 5000, cache_read_input_tokens: 5000 },
			},
		]);
		const linkPath = path.join(sessionDir, 'linked.jsonl');
		let symlinkCreated = false;
		try {
			fs.symlinkSync(targetFile, linkPath, 'file');
			symlinkCreated = true;
		} catch {
			// Windows without symlink privilege: skip symlink creation only, oversize still asserted.
		}

		const found = discoverAgentTelemetry({ dirs: [sessionDir] });
		assert.deepEqual(found, []);
		if (symlinkCreated) {
			assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches secret token leaks into dashboard telemetry string fields
test('parseContextJsonl redacts secret shapes in string fields', () => {
	const fakeKey = 'sk-ant-' + 'A'.repeat(28);
	const text = JSON.stringify({
		sessionId: `sess-${fakeKey}`,
		model: `model-${fakeKey}`,
		usage: { input_tokens: 12000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 0 },
	}) + '\n';
	const parsed = parseContextJsonl(text, { contextCapTokens: 100000 });
	assert.ok(parsed);
	assert.ok(!parsed.model.includes(fakeKey), 'model must redact secret');
	assert.ok(!String(parsed.id || '').includes(fakeKey), 'id must redact secret');
	assert.equal(parsed.contextTokens, 20000);
	assert.equal(parsed.contextPct, 20);
	assert.equal(parsed.cacheHitPct, 40);
});

// why: catches stale perAgentTelemetry gap flags when live session telemetry is present
test('stream-readers readAgentsStream clears gaps.perAgentTelemetry when live sources populate', () => {
	const dir = makeTempDir();
	const common = path.join(dir, '.git');
	const sessionDir = path.join(common, 'kit-agent-sessions');
	try {
		fs.mkdirSync(sessionDir, { recursive: true });
		// Empty first -> gap remains true.
		const emptyAgents = readAgentsStream({ root: dir, common });
		assert.equal(emptyAgents.gaps.perAgentTelemetry, true);

		// Populate a live session JSONL inside <common>/kit-agent-sessions.
		writeSessionJsonl(sessionDir, 'lead.jsonl', [
			{
				sessionId: 'lead',
				timestamp: '2026-12-31T12:00:00.000Z',
				message: {
					model: 'claude-opus-4-5',
					usage: {
						input_tokens: 30000,
						cache_read_input_tokens: 50000,
						cache_creation_input_tokens: 20000,
					},
				},
			},
		]);

		const liveAgents = readAgentsStream({ root: dir, common });
		assert.equal(liveAgents.gaps.perAgentTelemetry, false);
		assert.ok(liveAgents.agents.length >= 1 || (Array.isArray(liveAgents.telemetry) && liveAgents.telemetry.length >= 1));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
