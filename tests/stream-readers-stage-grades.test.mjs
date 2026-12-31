// Unit U1 (#228 Pt2): read-only stageGrades reader/payload injection tests for stream-readers.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from './harness.mjs';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { readStageScorecard } from '../user/kit-tools/stage-scorecard.mjs';
import { buildStreamReadersSnapshot, readScorecardStream } from '../user/kit-tools/stream-readers.mjs';

function makeTempFixture(t) {
	const dir = fs.realpathSync.native(kitTemp.makeTemp('mk-stage-grades-'));
	t.after(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const common = path.join(dir, 'git-common');
	fs.mkdirSync(common, { recursive: true });
	return { dir, common };
}

// why: guards the owner's locked v2.7.0 contract: catches throws or reader invocation when common dir is omitted or missing
test('missing common returns stageGrades null and gaps.stageGrades true without throwing', (t) => {
	const dir = fs.realpathSync.native(kitTemp.makeTemp('mk-stage-grades-nocommon-'));
	t.after(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	let called = 0;
	const spyReader = (...args) => {
		called += 1;
		return readStageScorecard(...args);
	};

	const res = readScorecardStream({ root: dir, readStageScorecard: spyReader });
	assert.equal(called, 0);
	assert.equal(res.readOnly, true);
	assert.equal(res.rollbackLatchPath, null);
	assert.equal(res.stageGrades, null);
	assert.equal(res.gaps.stageGrades, true);
	assert.equal(readScorecardStream({ root: dir, stageGrades: { buildKey: 'v2.7.0' } }).stageGrades?.buildKey, 'v2.7.0');
});

// why: guards the owner's locked v2.7.0 contract: honest empty common fixture stageGrades null fallback
test('empty common fixture returns stageGrades null and gaps.stageGrades true', (t) => {
	const { dir, common } = makeTempFixture(t);

	const res = readScorecardStream({ root: dir, common, readStageScorecard });
	assert.equal(res.readOnly, true);
	assert.equal(res.rollbackLatchPath, null);
	assert.equal(res.stageGrades, null);
	assert.equal(res.gaps.stageGrades, true);
	assert.equal(readScorecardStream({ root: dir, common, stageGrades: { buildKey: 'v2.7.0' } }).stageGrades?.buildKey, 'v2.7.0');
});

// why: guards the owner's locked v2.7.0 contract: catches broken readStageScorecard wiring in both readScorecardStream and buildStreamReadersSnapshot
test('seeded build-stage JSONL fixture populates live stageGrades via readScorecardStream and buildStreamReadersSnapshot', (t) => {
	const { dir, common } = makeTempFixture(t);
	const eventsPath = path.join(common, 'kit-events.jsonl');
	fs.writeFileSync(eventsPath, [
		JSON.stringify({
			kind: 'build-stage',
			at: '2026-12-30T10:00:00Z',
			buildKey: 'v2.6.6',
			stage: 'unit-lock',
			src: 'unit',
			head: '198297d7',
		}),
		JSON.stringify({
			kind: 'build-stage',
			at: '2026-12-30T10:05:00Z',
			buildKey: 'v2.6.6',
			stage: 'pre-push',
			src: 'pre-push',
			head: '198297d7',
			detail: 'pass',
		}),
	].join('\n') + '\n', 'utf8');

	const direct = readScorecardStream({ root: dir, common, readStageScorecard });
	assert.equal(direct.readOnly, true);
	assert.equal(direct.rollbackLatchPath, null);
	assert.ok(direct.stageGrades && typeof direct.stageGrades === 'object');
	assert.equal(direct.stageGrades.buildKey, 'v2.6.6');
	assert.ok(direct.stageGrades.scorecardTab && typeof direct.stageGrades.scorecardTab === 'object');
	assert.equal(direct.stageGrades.scorecardTab.buildKey, 'v2.6.6');
	assert.ok(Array.isArray(direct.stageGrades.scorecardTab.stages));
	assert.ok(direct.stageGrades.topBarPill && typeof direct.stageGrades.topBarPill === 'object');
	assert.equal(direct.stageGrades.topBarPill.label, 'Stage Grade');
	assert.equal(direct.gaps.stageGrades, false);

	const snap = buildStreamReadersSnapshot({ root: dir, common, readStageScorecard });
	const sc = snap.streams.scorecard;
	assert.ok(sc.stageGrades && sc.stageGrades.buildKey === 'v2.6.6');
	assert.equal(sc.stageGrades.topBarPill.label, 'Stage Grade');
	assert.equal(sc.gaps.stageGrades, false);
});

// why: guards the owner's locked v2.7.0 contract: catches crashes on malformed JSONL rows alongside valid rows or in a fully corrupt file
test('corrupt JSONL lines alongside valid rows and fully corrupt file fail closed without crashing', (t) => {
	const { dir, common } = makeTempFixture(t);
	const eventsPath = path.join(common, 'kit-events.jsonl');

	// Mixed valid + corrupt lines: valid build-stage rows still parse without crashing.
	fs.writeFileSync(eventsPath, [
		'{not valid json',
		JSON.stringify({
			kind: 'build-stage',
			at: '2026-12-30T11:00:00Z',
			buildKey: 'v2.6.6',
			stage: 'unit-lock',
			src: 'unit',
			head: '198297d7',
		}),
		'{"kind":"stage-grade","broken":true',
		'42',
	].join('\n') + '\n', 'utf8');

	const mixed = readScorecardStream({ root: dir, common, readStageScorecard });
	assert.equal(mixed.readOnly, true);
	assert.ok(mixed.stageGrades && mixed.stageGrades.buildKey === 'v2.6.6');
	assert.equal(mixed.gaps.stageGrades, false);

	// Fully corrupt file: fails closed to stageGrades === null and gaps.stageGrades === true.
	fs.writeFileSync(eventsPath, '{corrupt line 1\nnot-json\n[1,2,3]\n', 'utf8');
	const allCorrupt = readScorecardStream({ root: dir, common, readStageScorecard });
	assert.equal(allCorrupt.readOnly, true);
	assert.equal(allCorrupt.stageGrades, null);
	assert.equal(allCorrupt.gaps.stageGrades, true);
});

// why: guards the owner's locked v2.7.0 contract: catches uncaught throws on symlinked/unreadable kit-events.jsonl or invalid/junction common dirs
test('symlinked or unreadable kit-events.jsonl and invalid common fail closed without throwing', (t) => {
	const { dir, common } = makeTempFixture(t);

	// 1. Non-existent common directory path.
	assert.equal(readScorecardStream({ root: dir, common, stageGrades: { buildKey: 'v2.7.0' } }).stageGrades?.buildKey, 'v2.7.0');
	const missingRes = readScorecardStream({
		root: dir,
		common: path.join(dir, 'does-not-exist'),
		readStageScorecard,
	});
	assert.equal(missingRes.stageGrades, null);
	assert.equal(missingRes.gaps.stageGrades, true);

	// 2. Directory junction / symlink for common dir.
	const outsideCommon = path.join(dir, 'outside-common');
	fs.mkdirSync(outsideCommon, { recursive: true });
	fs.writeFileSync(
		path.join(outsideCommon, 'kit-events.jsonl'),
		JSON.stringify({
			kind: 'build-stage',
			at: '2026-12-30T12:00:00Z',
			buildKey: 'v2.6.6',
			stage: 'unit-lock',
			src: 'unit',
			head: '198297d7',
		}) + '\n',
		'utf8',
	);
	const junctionCommon = path.join(dir, 'junction-common');
	fs.symlinkSync(outsideCommon, junctionCommon, process.platform === 'win32' ? 'junction' : 'dir');
	const juncRes = readScorecardStream({ root: dir, common: junctionCommon, readStageScorecard });
	assert.equal(juncRes.stageGrades, null);
	assert.equal(juncRes.gaps.stageGrades, true);

	// 3. Symlinked (or directory-substituted if unprivileged Windows) kit-events.jsonl.
	const target = path.join(dir, 'outside-events.jsonl');
	fs.writeFileSync(
		target,
		JSON.stringify({
			kind: 'build-stage',
			at: '2026-12-30T12:05:00Z',
			buildKey: 'v2.6.6',
			stage: 'unit-lock',
			src: 'unit',
			head: '198297d7',
		}) + '\n',
		'utf8',
	);
	const eventsPath = path.join(common, 'kit-events.jsonl');
	try {
		fs.symlinkSync(target, eventsPath, 'file');
	} catch (err) {
		if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
			// On unprivileged Windows, substitute a directory at kit-events.jsonl to exercise non-file rejection.
			fs.mkdirSync(eventsPath);
		} else {
			throw err;
		}
	}
	const symRes = readScorecardStream({ root: dir, common, readStageScorecard });
	assert.equal(symRes.stageGrades, null);
	assert.equal(symRes.gaps.stageGrades, true);
});

// why: guards the owner's locked v2.7.0 contract: catches broken direct opts.stageGrades injection, invalid buildKey handling, and snapshot forwarding
test('direct stageGrades injection populates scorecard without invoking reader and rejects empty buildKey', (t) => {
	const { dir, common } = makeTempFixture(t);

	const injected = {
		schemaVersion: 1,
		buildKey: 'v2.7.0',
		complete: false,
		scorecardTab: { buildKey: 'v2.7.0', stages: [] },
		topBarPill: { label: 'Stage Grade', activeGrade: 'A' },
	};

	let readerCalled = 0;
	const spyReader = () => {
		readerCalled += 1;
		throw new Error('should not be called when stageGrades is directly injected');
	};

	const direct = readScorecardStream({
		root: dir,
		common,
		stageGrades: injected,
		readStageScorecard: spyReader,
	});
	assert.equal(readerCalled, 0);
	assert.deepEqual(direct.stageGrades, injected);
	assert.equal(direct.gaps.stageGrades, false);

	const snap = buildStreamReadersSnapshot({
		root: dir,
		common,
		stageGrades: injected,
		readStageScorecard: spyReader,
	});
	assert.equal(readerCalled, 0);
	assert.deepEqual(snap.streams.scorecard.stageGrades, injected);
	assert.equal(snap.streams.scorecard.gaps.stageGrades, false);

	// Invalid injected stageGrades (empty buildKey) fails closed when no reader yields data.
	const badInjected = readScorecardStream({
		root: dir,
		common,
		stageGrades: { buildKey: '' },
	});
	assert.equal(badInjected.stageGrades, null);
	assert.equal(badInjected.gaps.stageGrades, true);
});
