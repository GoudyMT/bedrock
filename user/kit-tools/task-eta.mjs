// Intake #193 (v2.6.0 U10): the recall ETA estimator. Pure Node, node:* only, pure ASCII, rollbackLatchPath: null.
//
// What it answers: how many minutes a recall (or any seat-bound pool run) has left, as a range, from the runs measured on the
// SAME seat. It never guesses from another seat: a cold non-Opus seat (no measured run of its own) is UNMEASURED, never
// CALIBRATED from an Opus C=4 history (P1-2). No stall filter: a stalled run stays in the sample, so the range is never
// optimistic (v232 120.0 m, v240 180.7 m, v241 40.1 m, v242 10.7 m all count).
//
// The math, in the order it runs:
//   1. keep the measured runs whose seat8 is the expected seat's (the first 8 hex of its seatHash) and whose minutes are finite
//   2. Amdahl: a run taken at C0 slots is moved to the live C by  t * (s + (1 - s) / C) / (s + (1 - s) / C0),  s = SERIAL_FRACTION
//   3. base = the median (p50); worst = the 95th percentile * mult (1.15 for a quota meter, 1.20 for a session clock)
//   4. rem is the share of a whole run still to do; no run is added when rem is 1 (no "rem + 1")
import crypto from 'node:crypto';

export const ETA_SCHEMA = 1;
// The part of a recall that does not shrink with more slots (the quota ledger, the scorers, the closeout). One number, kept
// here so a calibration is one edit and one test.
export const SERIAL_FRACTION = 0.2;
export const MIN_SAMPLES = 3;
export const MULT_QUOTA = 1.15;
export const MULT_SESSION = 1.2;
export const C_MIN = 1;
export const C_MAX = 16;
export const ETA_NOTICE_MAX_BYTES = 400;
const SEAT8_RE = /^[0-9a-f]{8}$/;
// Tier-0: recall* holds no Opus, Carbon or Claude 5.6 seat, so an ETA is never given for one.
const BANNED_SEAT_RE = /opus|carbon|gemini-pro-orchestrator(?![-_](?:neon|argon))|(?:claude[-_]?)?(?:haiku|sonnet|opus|fable)[-_]?5[._-]6(?:$|[^0-9])/i;

/**
 * Amdahl scaling factor of a run at c slots: the serial share plus the parallel share divided by c.
 *
 * Args:
 *     c: slots, an integer from C_MIN to C_MAX
 *     s: the serial fraction, 0 to 1 (SERIAL_FRACTION by default)
 *
 * Returns:
 *     the relative time at c slots (1 at c = 1)
 */
export function amdahl(c, s = SERIAL_FRACTION) {
	if (!Number.isInteger(c) || c < C_MIN || c > C_MAX) throw new RangeError(`c must be an integer from ${C_MIN} to ${C_MAX}`);
	if (!Number.isFinite(s) || s < 0 || s > 1) throw new RangeError('s must be from 0 to 1');
	return s + (1 - s) / c;
}

/** Moves a measured time from c0 slots to c slots by the Amdahl ratio. */
export function scaleToC(minutes, c0, c, s = SERIAL_FRACTION) {
	return minutes * (amdahl(c, s) / amdahl(c0, s));
}

/**
 * The q-quantile by linear interpolation between the closest ranks (q from 0 to 1); NaN for an empty list.
 *
 * Args:
 *     values: finite numbers
 *     q: the quantile
 */
export function quantile(values, q) {
	const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	if (!xs.length || !Number.isFinite(q) || q < 0 || q > 1) return NaN;
	const pos = (xs.length - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}

/**
 * Estimates the minutes left for rem (a share of a whole run) at c slots on one seat.
 *
 * Args:
 *     opts: { history, expectedSeat, c, rem, kind }
 *         history: [{ seat8, c, minutes }] the measured runs, of any seat
 *         expectedSeat: the seat8 this run is on (8 hex); required, there is no wildcard
 *         c: the live slots; rem: the share of a run left (default 1); kind: 'quota' or 'sess'
 *
 * Returns:
 *     { schema, status, seat8, c, rem, n, baseMin, lowMin, highMin, reason }; status is CALIBRATED or UNMEASURED
 */
export function estimateEta({ history = [], expectedSeat, c = 4, rem = 1, kind = 'quota' } = {}) {
	const unmeasured = (reason, extra = {}) => ({ schema: ETA_SCHEMA, status: 'UNMEASURED', seat8: String(expectedSeat ?? ''), c, rem, n: 0, baseMin: null, lowMin: null, highMin: null, reason, ...extra });
	if (typeof expectedSeat !== 'string' || !SEAT8_RE.test(expectedSeat)) return unmeasured('expectedSeat must be the 8 hex characters of a seatHash');
	if (!Number.isInteger(c) || c < C_MIN || c > C_MAX) return unmeasured(`c must be an integer from ${C_MIN} to ${C_MAX}`);
	if (!Number.isFinite(rem) || rem <= 0 || rem > 1) return unmeasured('rem must be a share of a run, above 0 and at most 1');
	if (kind !== 'quota' && kind !== 'sess') return unmeasured("kind must be 'quota' or 'sess'");
	const mine = (Array.isArray(history) ? history : []).filter((h) => h && h.seat8 === expectedSeat && Number.isFinite(h.minutes) && h.minutes > 0 && Number.isInteger(h.c) && h.c >= C_MIN && h.c <= C_MAX);
	if (mine.length < MIN_SAMPLES) return unmeasured(`only ${mine.length} measured run(s) on seat ${expectedSeat}; ${MIN_SAMPLES} are needed`, { n: mine.length });
	const scaled = mine.map((h) => scaleToC(h.minutes, h.c, c));
	const mult = kind === 'sess' ? MULT_SESSION : MULT_QUOTA;
	const base = quantile(scaled, 0.5);
	const worst = quantile(scaled, 0.95) * mult;
	const round1 = (v) => Math.round(v * 10) / 10;
	const lowMin = Math.max(0.1, round1(base * rem));
	const highMin = Math.max(lowMin, round1(worst * rem));
	return { schema: ETA_SCHEMA, status: 'CALIBRATED', seat8: expectedSeat, c, rem, n: mine.length, baseMin: lowMin, lowMin, highMin, reason: '' };
}

/**
 * Checks an ETA notice against the live seat, slots and share left (P1-2). A notice is CALIBRATED only when it names the
 * expected seat, the live c and the live rem, and it carries a measured range; a wildcard or cold seat is UNMEASURED; a banned
 * model seat is REFUSED.
 *
 * Args:
 *     notice: { status, seat8, c, rem, lowMin, highMin }
 *     live: { expectedSeat, c, rem, model } what the run is on right now
 *
 * Returns:
 *     { ok, status, reason }
 */
export function verifyUniversalEtaNotice(notice, { expectedSeat, c, rem, model = '' } = {}) {
	const no = (status, reason) => ({ ok: false, status, reason });
	if (BANNED_SEAT_RE.test(String(model))) return no('REFUSED', 'recall* gives no ETA for an Opus, Carbon or Claude 5.6 seat');
	if (!notice || typeof notice !== 'object' || Array.isArray(notice)) return no('REFUSED', 'the notice is not an object');
	if (typeof expectedSeat !== 'string' || !SEAT8_RE.test(expectedSeat)) return no('UNMEASURED', 'no expected seat to bind the notice to');
	if (notice.seat8 === '*' || notice.seat8 === undefined || notice.seat8 === null || notice.seat8 === '') return no('UNMEASURED', 'a wildcard notice is never calibrated');
	if (notice.seat8 !== expectedSeat) return no('UNMEASURED', `the notice is for seat ${String(notice.seat8).slice(0, 8)}, the run is on ${expectedSeat}`);
	if (notice.status !== 'CALIBRATED') return no('UNMEASURED', 'the notice itself is not calibrated');
	if (!Number.isInteger(c) || c < C_MIN || c > C_MAX) return no('REFUSED', `live c=${c} must be an integer from ${C_MIN} to ${C_MAX}`);
	if (!Number.isFinite(rem) || rem <= 0 || rem > 1) return no('REFUSED', `live rem=${rem} must be above 0 and at most 1`);
	if (notice.c !== c) return no('REFUSED', `the notice is for C=${notice.c}, the run is at C=${c}`);
	if (notice.rem !== rem) return no('REFUSED', `the notice is for rem=${notice.rem}, the run has rem=${rem}`);
	if (!Number.isFinite(notice.lowMin) || !Number.isFinite(notice.highMin) || notice.lowMin <= 0 || notice.highMin < notice.lowMin) return no('REFUSED', 'the notice has no measured range');
	return { ok: true, status: 'CALIBRATED', reason: '' };
}

/**
 * One soak row (kit-shadow-intake-193-eta-gate.jsonl): at most 400 bytes of ASCII, bound by rowSha256, rollbackLatchPath null.
 * Whoever appends it checks lstat (a plain file, nlink 1) first; this only builds the line.
 *
 * Args:
 *     fields: { at, label, seat8, c, status, flagged, labeller } flagged = a false positive or negative the labeller found
 *
 * Returns:
 *     { ok, line, bytes, error }
 */
export function buildEtaGateRow({ at = new Date().toISOString(), label = '', seat8 = '', c = 0, status = '', flagged = false, labeller = '' } = {}) {
	const clean = (v, n) => String(v ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, n);
	const body = { at: clean(at, 32), label: clean(label, 40), seat8: clean(seat8, 8), c: Number(c) || 0, status: clean(status, 12), flagged: Boolean(flagged), labeller: clean(labeller, 24), rollbackLatchPath: null };
	const rowSha256 = crypto.createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
	const line = JSON.stringify({ ...body, rowSha256 });
	const bytes = Buffer.byteLength(`${line}\n`, 'utf8');
	if (bytes > ETA_NOTICE_MAX_BYTES) return { ok: false, line: '', bytes, error: `the row is ${bytes} bytes, over ${ETA_NOTICE_MAX_BYTES}` };
	return { ok: true, line, bytes, error: null };
}
