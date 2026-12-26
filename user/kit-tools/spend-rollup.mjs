// Intake #194 Stage 1: one rollup of model spend over rows from any ledger (recall-spend, kit-events). Money is summed in
// whole micro-dollars so a long ledger never drifts; a row with no measured cost is counted and shown apart, never as $0
// in the total. Pure Node, no spawn, no network, no file read: the caller hands the rows in.
const MICRO = 1e6;

const toMicro = (usd) => Math.round(Number(usd) * MICRO);

/**
 * Totals spend rows.
 *
 * Args:
 *     rows: [{ source, model, usd, measured }]; usd is a number >= 0; measured false marks an estimate or a missing cost
 *
 * Returns:
 *     { rows, measuredUsd, unmeasuredRows, unmeasuredUsd, bySource, byModel, bad }; bad counts rows with no usable usd
 */
export function rollupSpend(rows) {
	const out = { rows: 0, measuredMicro: 0, unmeasuredRows: 0, unmeasuredMicro: 0, bySourceMicro: {}, byModelMicro: {}, bad: 0 };
	for (const r of Array.isArray(rows) ? rows : []) {
		out.rows += 1;
		const usd = Number(r?.usd);
		if (!r || typeof r !== 'object' || !Number.isFinite(usd) || usd < 0) { out.bad += 1; continue; }
		const micro = toMicro(usd);
		if (r.measured === false) {
			out.unmeasuredRows += 1;
			out.unmeasuredMicro += micro;
			continue;
		}
		out.measuredMicro += micro;
		const src = String(r.source || 'unknown');
		const model = String(r.model || 'unknown');
		out.bySourceMicro[src] = (out.bySourceMicro[src] || 0) + micro;
		out.byModelMicro[model] = (out.byModelMicro[model] || 0) + micro;
	}
	const usdOf = (m) => m / MICRO;
	const map = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, usdOf(v)]));
	return {
		rows: out.rows,
		measuredUsd: usdOf(out.measuredMicro),
		unmeasuredRows: out.unmeasuredRows,
		unmeasuredUsd: usdOf(out.unmeasuredMicro),
		bySource: map(out.bySourceMicro),
		byModel: map(out.byModelMicro),
		bad: out.bad,
	};
}
