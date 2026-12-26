// Intake #194 Stage 1: renders a PR body from data, so the body is the same shape every time and never holds a line the
// kit bans (a "Requested by" line, an AI attribution line, non-ASCII text, an arrow glyph). Pure Node, no spawn, no network.
const ASCII_RE = /^[\x09\x0a\x0d\x20-\x7e]*$/;
const BANNED_LINE = /^\s*(requested by\b|generated with\b|co-authored-by:\s*claude)/i;

const clean = (s, what) => {
	const t = String(s ?? '').replace(/\r\n?/g, '\n').trim();
	if (!ASCII_RE.test(t)) throw new Error(`pr-body-render: ${what} is not pure ASCII`);
	for (const line of t.split('\n')) if (BANNED_LINE.test(line)) throw new Error(`pr-body-render: ${what} holds a banned line`);
	return t;
};
const list = (items, what) => {
	if (!Array.isArray(items)) return [];
	return items.map((i, n) => clean(i, `${what}[${n}]`)).filter(Boolean);
};

/**
 * One PR body in the Lean shape: Why, Changes, Tests, Risks. Empty sections are left out except Why and Changes.
 *
 * Args:
 *     facts: { why, changes: [string], tests: [string], risks: [string] }
 *
 * Returns:
 *     the Markdown body, pure ASCII, one trailing newline
 */
export function renderPrBody(facts = {}) {
	const why = clean(facts.why, 'why');
	const changes = list(facts.changes, 'changes');
	if (!why) throw new Error('pr-body-render: why is required');
	if (changes.length === 0) throw new Error('pr-body-render: changes needs at least one line');
	const out = ['## Why', '', why, '', '## Changes', '', ...changes.map((c) => `- ${c}`)];
	const tests = list(facts.tests, 'tests');
	if (tests.length) out.push('', '## Tests', '', ...tests.map((c) => `- ${c}`));
	const risks = list(facts.risks, 'risks');
	if (risks.length) out.push('', '## Risks', '', ...risks.map((c) => `- ${c}`));
	return `${out.join('\n')}\n`;
}
