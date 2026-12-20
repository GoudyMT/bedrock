// K182 (build 22): the one price table the call-cap hook and approve.mjs read, so a reviewer's spend is counted in
// list-price dollars. A token count weighs a cache re-read like new work: on the kit's own sweep log re-reads were 84%
// of reviewer tokens and 12% of the dollars (2026-11-21), so a token ceiling stopped big-diff reviewers early.
// $ per million tokens: input, output, cache write (5 min), cache read, cache write (1 hour, 2x input). List prices.
const PRICE = {
	'fable-5-2': [8, 40, 10, 0.2, 16],
	'opus-5-5': [4, 20, 5, 0.2, 8],
	'sonnet-5-5': [2, 10, 2.5, 0.1, 4],
	'haiku-5-5': [0.1, 0.5, 0.125, 0.01, 0.2],
	'opus-5': [5, 25, 6.25, 0.5, 10],
	'sonnet-5': [2, 10, 2.5, 0.2, 4],
	'opus-4': [5, 25, 6.25, 0.5, 10],
	'gemini-pro-orchestrator-neon': [3, 15, 3.75, 0.15, 6],
	'gemini-pro-orchestrator-argon': [4, 20, 5, 0.2, 8],
	'gemini-pro-orchestrator': [4, 20, 5, 0.2, 8],
	'gemini-4-carbon': [4, 20, 5, 0.2, 8],
	'gemini-4-argon': [4, 20, 5, 0.2, 8],
	'gemini-4-neon': [3, 15, 3.75, 0.15, 6],
	'gemini-4-hydrogen': [1.5, 7.5, 1.875, 0.075, 3],
	'gemini-helium': [2, 10, 2.5, 0.1, 4],
	'gemini-3.8-flash': [0.75, 3.75, 0.9375, 0.075, 1.5],
	'grok-4.7-build-fast': [4, 13.2, 5, 1.1, 8],
	'grok-4.7': [2, 6, 2.5, 0.5, 4],
	'grok-4.6': [2, 6, 2.5, 0.5, 4],
	'grok-4.5': [2, 6, 2.5, 0.3, 4],
	'gpt-5.4': [2.5, 15, 3.125, 0.25, 5],
	'gpt-5.4-mini': [0.75, 4.5, 0.9375, 0.08, 1.5],
	'codex-mini': [1.5, 6, 1.875, 0.375, 3],
};
// An unknown model is priced at the dearest row of each column (no one row is dearest in all five), so a ceiling never
// lets a run go on cheaper than it is. DEAREST is only the table key its past roles are grouped under.
const DEAREST = 'fable-5-2';
const MAX_PRICE = [0, 1, 2, 3, 4].map((i) => Math.max(...Object.values(PRICE).map((p) => p[i])));

// A bare family name is its current model.
const ALIAS = { fable: 'fable-5-2', opus: 'opus-5-5', sonnet: 'sonnet-5-5', haiku: 'haiku-5-5' };
// Older Claude generations priced under their family row (claude-opus-4-1 is opus-4, claude-opus-5-4 is opus-5).
const LEGACY = /^(opus-4|opus-5|sonnet-5)(?:-\d+)?$/;

// An effort, agy or build suffix names the model under it (#47). One, at the end, never from the middle.
const RUN_SUFFIX = /-(?:low|medium|high|xhigh|agy|build)$/;
// A worker alias that is not the model's own name.
const WORKERS = { 'gemini-flash-worker': 'gemini-3.8-flash' };

/**
 * The prices for a model id, matched whole: a provider prefix, a run suffix, a [context] suffix, a -YYYYMMDD date and
 * a leading claude- are dropped, then the id must be a table key, a bare family name, a worker alias or an older Claude
 * generation. A substring never matches (claude-opus-5-5-haiku-5-5 is not haiku), so an unknown id is priced at the dearest row.
 *
 * Args:
 *     model: a model id as a transcript or a contract writes it (claude-opus-5-5, sonnet, ...)
 *
 * Returns:
 *     { input, output, cacheWrite, cacheRead, cacheWrite1h } in $ per million tokens, whether the model was known, and its table key
 */
function price(model) {
	let m = String(model || '').trim().toLowerCase();
	m = m.slice(m.lastIndexOf('/') + 1).replace(RUN_SUFFIX, '').replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '').replace(/^claude-/, '');
	if (Object.hasOwn(WORKERS, m)) m = WORKERS[m];
	const legacy = LEGACY.exec(m);
	const key = Object.hasOwn(PRICE, m) ? m : Object.hasOwn(ALIAS, m) ? ALIAS[m] : legacy ? legacy[1] : null;
	const [input, output, cacheWrite, cacheRead, cacheWrite1h] = key ? PRICE[key] : MAX_PRICE;
	return { input, output, cacheWrite, cacheRead, cacheWrite1h, known: Boolean(key), key: key || DEAREST };
}

/**
 * The list-price dollars of one call's usage (a transcript's usage block) or of a role's split.
 *
 * Args:
 *     usage: { input_tokens, output_tokens, cache_creation_input_tokens, cache_creation, cache_read_input_tokens } or
 *         { input, output, cacheWrite, cacheWrite1h, cacheRead }
 *     model: the model id
 *
 * Returns:
 *     dollars, a number
 */
function dollars(usage, model) {
	const u = usage || {};
	const p = price(model);
	// A negative count is zero: it never lowers the spend a dollar ceiling reads.
	const n = (a, b) => Math.max(0, Number(u[a] ?? u[b]) || 0);
	const totalCreate = Math.max(0, n('cache_creation_input_tokens', 'cacheWrite'));
	let write1h = 0;
	let write5m = totalCreate;
	if (u.cache_creation && typeof u.cache_creation === 'object') {
		const raw1h = Number(u.cache_creation.ephemeral_1h_input_tokens) || 0;
		write1h = Math.min(totalCreate, Math.max(0, raw1h));
		write5m = totalCreate - write1h;
	} else if (u.cache_creation_input_tokens === undefined && u.cacheWrite1h !== undefined) {
		write1h = Math.max(0, Number(u.cacheWrite1h) || 0);
	}
	return (n('input_tokens', 'input') * p.input + n('output_tokens', 'output') * p.output
		+ write5m * p.cacheWrite + write1h * p.cacheWrite1h + n('cache_read_input_tokens', 'cacheRead') * p.cacheRead) / 1e6;
}

// Room for a reviewer's report after its last tool call: 5,000 output tokens, as the token ceiling kept.
const REPORT_TOKENS = 5000;
const reportDollars = (model) => (REPORT_TOKENS * price(model).output) / 1e6;

module.exports = { PRICE, MAX_PRICE, price, dollars, reportDollars };
