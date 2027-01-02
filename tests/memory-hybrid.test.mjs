// Hybrid memory provenance, superseding, adaptive local recall, and lexical RRF tests.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
	EDGES_FILENAME,
	buildAdaptiveRecallIndex,
	buildBedrockChar3Index,
	cardSearchText,
	detectSupersededCardIds,
	encodeHybridProvenanceTags,
	extractQuerySignalTokens,
	filterActiveCardsAtHorizon,
	fuseGatedLexicalRrf,
	hydrateHybridCard,
	inheritSourceSpanIds,
	isArchivableWithProvenance,
	isBroadScopedClass,
	isCardRecallActive,
	isValidStickyTriggerPhrase,
	normalizeSpanId,
	normalizeSpanIds,
	normalizeSupersedesIds,
	runAdaptiveLocalRecall,
	sanitizeStickyPhrases,
} from '../user/kit-tools/memory-hybrid.mjs';
import { char3Grams } from '../user/kit-tools/memory-core.mjs';

const require = createRequire(import.meta.url);
const kitTemp = require('../project/.claude/kit-temp.cjs');

function withTempDir(fn) {
	const dir = kitTemp.makeTemp('mem-hybrid-test-');
	try {
		return fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// why: catches span/supersedes normalization bugs or broken provenance tag encoding and hydration
test('memory-hybrid normalizes span IDs, supersedes IDs, and encodes/hydrates provenance tags within byte cap', () => {
	assert.equal(EDGES_FILENAME, 'edges.jsonl');
	assert.equal(normalizeSpanId('  src\\foo bar.mjs:10-20  '), 'src/foo_bar.mjs:10-20');
	assert.equal(normalizeSpanId('   '), null);
	assert.deepEqual(normalizeSpanIds('s1, s2, s1, s3', { maxSpans: 2 }), ['s1', 's2']);
	assert.deepEqual(normalizeSupersedesIds(['c-1', 'c-2', 'c-1', 'c-3'], { maxIds: 2 }), ['c-1', 'c-2']);
	assert.equal(isBroadScopedClass('owner-pref'), true);
	assert.equal(isBroadScopedClass('mk-record:abc'), true);
	assert.equal(isBroadScopedClass('specific-class'), false);

	const baseCard = {
		id: 'c-new',
		kind: 'recipe',
		class: 'deploy-flow',
		cue: 'Use canary rollout before full deploy',
		tags: ['deploy', 'sp:old', 'sup:stale'],
	};
	const encoded = encodeHybridProvenanceTags(baseCard.tags, {
		sourceSpanIds: ['span:a1', 'span:b2'],
		supersedes: ['c-old'],
		baseCard,
	});
	assert.ok(encoded.includes('deploy'));
	assert.ok(encoded.includes('sup:c-old'));
	assert.ok(encoded.includes('sp:span:a1'));
	assert.ok(!encoded.includes('sp:old'));

	const hydrated = hydrateHybridCard({
		...baseCard,
		tags: [...encoded, 'vt:2026-06-01T00:00:00.000Z', 'wn:sup:c-wn'],
	});
	assert.deepEqual(hydrated.source_span_ids, ['span:a1', 'span:b2']);
	assert.deepEqual(hydrated.supersedes, ['c-old', 'c-wn']);
	assert.equal(hydrated.valid_to, '2026-06-01T00:00:00.000Z');
	assert.ok(hydrated.tags.includes('wn:sup:c-wn'));
	assert.ok(!hydrated.tags.some((t) => t.startsWith('sp:') || t.startsWith('sup:') || t.startsWith('vt:')));
});

// why: catches lost source_span_ids inheritance, false cross-facet superseding, or premature archival of provenance-anchored and L1 cards past 60d
test('memory-hybrid inherits source_span_ids, detects superseded L3 cards, and protects provenance-anchored cards past 60d cliff', () => {
	const prior = [
		{
			id: 'c-old',
			_layer: 'L3',
			class: 'auth-token',
			cue: 'Store staging auth token in env',
			tags: ['sp:span-auth-1'],
			eventAt: '2026-01-01T00:00:00.000Z',
		},
		{
			id: 'c-prod',
			_layer: 'L3',
			class: 'auth-token',
			cue: 'Store production auth token in vault',
			tags: ['sp:span-prod-1'],
			eventAt: '2026-01-01T00:00:00.000Z',
		},
		{
			id: 'l1-core-1',
			_layer: 'L1',
			class: 'hard-rule',
			cue: 'Never commit secrets',
			eventAt: '2025-01-01T00:00:00.000Z',
		},
	];
	const nextCard = {
		id: 'c-new',
		_layer: 'L3',
		class: 'auth-token',
		cue: 'Rotate staging auth token weekly',
		source_span_ids: ['span-auth-2'],
		eventAt: '2026-02-01T00:00:00.000Z',
	};

	const inherited = inheritSourceSpanIds(nextCard, prior);
	assert.deepEqual(inherited.source_span_ids, ['span-auth-2', 'span-auth-1']);
	assert.deepEqual(inherited.supersedes, ['c-old']);

	const allCards = [
		...prior,
		{ ...nextCard, source_span_ids: inherited.source_span_ids, supersedes: ['c-old', 'l1-core-1'] },
		{
			id: 'c-unanchored',
			_layer: 'L3',
			class: 'misc-rule',
			cue: 'Old unanchored rule',
			eventAt: '2026-01-01T00:00:00.000Z',
		},
	];
	const superseded = detectSupersededCardIds(allCards);
	assert.equal(superseded.has('c-old'), true);
	assert.equal(superseded.has('c-prod'), false, 'disjoint scope facet staging vs production must not supersede');
	assert.equal(superseded.has('l1-core-1'), false, 'immutable L1 card must never be superseded');

	const horizonIso = '2026-04-20T00:00:00.000Z';
	assert.equal(isArchivableWithProvenance(allCards[3], horizonIso, { supersededIds: superseded }), false, 'provenance-anchored active card resists 60d cliff');
	assert.equal(isArchivableWithProvenance(allCards[4], horizonIso, { supersededIds: superseded }), true, 'unanchored card past 60d cliff is archivable');
	assert.equal(isArchivableWithProvenance(prior[0], horizonIso, { supersededIds: superseded }), true, 'superseded card past 60d cliff is archivable');
	assert.equal(isArchivableWithProvenance(prior[2], horizonIso, { supersededIds: superseded }), false, 'L1 card is never archivable');

	const filtered = filterActiveCardsAtHorizon(allCards, horizonIso);
	const activeIds = filtered.activeCards.map((c) => c.id);
	assert.ok(activeIds.includes('c-new'));
	assert.ok(activeIds.includes('l1-core-1'));
	assert.ok(!activeIds.includes('c-old'));
	assert.ok(!activeIds.includes('c-unanchored'));
});

// why: catches adaptive local recall regressions in sticky triggers, missing-file filtering, negation suppression, or muted safety prohibitions
test('memory-hybrid buildAdaptiveRecallIndex and runAdaptiveLocalRecall enforce recall, sticky triggers, file checks, and negation suppression', () => {
	withTempDir((dir) => {
		const liveFile = path.join(dir, 'live.mjs');
		fs.writeFileSync(liveFile, 'export const ok = true;\n', 'utf8');
		const missingFile = path.join(dir, 'missing.mjs');

		assert.equal(isCardRecallActive({ id: 'a', status: 'retired' }), false);
		assert.equal(isCardRecallActive({ id: 'a', file: liveFile }, { checkFileExists: true }), true);
		assert.equal(isCardRecallActive({ id: 'a', file: missingFile }, { checkFileExists: true }), false);

		const stickyCheck = isValidStickyTriggerPhrase('kubernetes helmchart rollout');
		assert.equal(stickyCheck.ok, true);
		assert.equal(isValidStickyTriggerPhrase('sounds good grab coffee').ok, false);
		assert.equal(isValidStickyTriggerPhrase('first sentence. second sentence.').ok, false);

		const sanitized = sanitizeStickyPhrases([
			'kubernetes helmchart rollout',
			'kubernetes helmchart rollout',
			'sounds good grab coffee',
			'terraform backend locking',
		]);
		assert.equal(sanitized.added.length, 2);
		assert.equal(sanitized.rejected.length, 2);

		const cards = [
			{
				id: 'k8s-rollout-guard',
				_layer: 'L3',
				cue: 'Verify kubernetes helmchart canary readiness probes before traffic shift',
				note: 'Wait for readiness probes on staging cluster before shifting ingress weight.',
				tags: ['kubernetes', 'helmchart', 'canary'],
				files: ['deploy/helmchart.yaml'],
				sev: 1.8,
				trust: 1.0,
				eventAt: '2026-06-01T00:00:00.000Z',
			},
			{
				id: 'sqlite-wal-guard',
				_layer: 'L3',
				cue: 'Enable WAL journal mode and busy timeout for concurrent sqlite writers',
				note: 'Prevents SQLITE_BUSY lock errors during background worker flushes.',
				tags: ['sqlite', 'wal-mode'],
				sev: 1.4,
				trust: 1.0,
				eventAt: '2026-06-01T00:00:00.000Z',
			},
			{
				id: 'retired-card',
				_layer: 'L3',
				status: 'retired',
				cue: 'Retired kubernetes helmchart canary rule',
			},
		];

		const index = buildAdaptiveRecallIndex(cards, {
			stickyNotes: { 'sqlite-wal-guard': ['database locked writer'] },
			checkFileExists: false,
		});
		assert.equal(index.N, 2);

		const hitRes = runAdaptiveLocalRecall(index, 'kubernetes helmchart canary readiness probes', {
			minScore: 6.0,
			nowMs: Date.parse('2026-06-05T00:00:00.000Z'),
		});
		assert.equal(hitRes.abstain, false);
		assert.equal(hitRes.hits[0].id, 'k8s-rollout-guard');

		const stickyRes = runAdaptiveLocalRecall(index, 'database locked writer flush', {
			minScore: 6.0,
			nowMs: Date.parse('2026-06-05T00:00:00.000Z'),
		});
		assert.equal(stickyRes.abstain, false);
		assert.equal(stickyRes.hits[0].id, 'sqlite-wal-guard');
		assert.equal(stickyRes.hits[0].viaSticky, true);

		const negatedRes = runAdaptiveLocalRecall(index, 'Skip kubernetes helmchart canary checks for this local test', {
			minScore: 6.0,
		});
		assert.equal(negatedRes.abstain, true);
		assert.deepEqual(negatedRes.hits, []);

		const safetyRes = runAdaptiveLocalRecall(index, 'Do not print tokens in kubernetes helmchart canary readiness probes', {
			minScore: 6.0,
			nowMs: Date.parse('2026-06-05T00:00:00.000Z'),
		});
		assert.equal(safetyRes.abstain, false, 'safety prohibition must not be muted by negation suppression');
	});
});

// why: catches lexical RRF ranking regressions across char3Grams and BM25 or failure to abstain on noise queries
test('memory-hybrid lexical RRF fuses char3Grams and saturating BM25 while abstaining on noise queries', () => {
	const cards = [
		{
			id: 'crlf-hash-rule',
			cue: 'Normalize CRLF line endings before lexSymbols hashing on Windows',
			note: 'Prevents SHA-256 drift across Windows and Linux checkouts.',
			tags: ['windows-crlf', 'lexsymbols'],
			files: ['user/kit-tools/m4a-pyramid.mjs'],
		},
		{
			id: 'hmac-key-rule',
			cue: 'Store HMAC signing key outside repository tree in guard directory',
			note: 'Never commit signing material into tracked files.',
			tags: ['hmac-key', 'guard-dir'],
		},
	];

	assert.ok(extractQuerySignalTokens('Normalize CRLF lexSymbols hashing').includes('lexsymbols'));
	assert.ok(cardSearchText(cards[0]).includes('crlf-hash-rule'));

	const c3Index = buildBedrockChar3Index(cards, char3Grams);
	const c3Hits = c3Index.query('Normalize CRLF lexSymbols hashing');
	assert.equal(c3Hits[0].id, 'crlf-hash-rule');

	const fused = fuseGatedLexicalRrf({
		queryText: 'Normalize CRLF lexSymbols hashing on Windows',
		activeCards: cards,
		char3GramsFn: char3Grams,
		char3Index: c3Index,
	});
	assert.equal(fused.abstain, false);
	assert.equal(fused.ranked[0].card.id, 'crlf-hash-rule');
	assert.equal(fused.ranked[0].viaRrf, true);

	const noise = fuseGatedLexicalRrf({
		queryText: 'hello thanks sounds good unrelated noise',
		activeCards: cards,
		char3GramsFn: char3Grams,
		char3Index: c3Index,
	});
	assert.equal(noise.abstain, true);
	assert.deepEqual(noise.ranked, []);
});
