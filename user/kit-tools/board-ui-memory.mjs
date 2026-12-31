// V270-DASHBOARD (v2.7.0) Unit U9: Tab 7 Memory renderer (Owner-locked v2.6.6 parity + #230 C1).
// Pure ASCII, read-only HTML rendering, zero external URLs, zero mutation elements.

import { escHtml } from './board-ui-shell.mjs';

export const rollbackLatchPath = null;

const SCORE_FLOOR = 4.0;
const DEFAULT_RING_CAP_KB = 512;

const SKIP_REASONS = Object.freeze({
	low_score: 'Score below 4.0',
	no_match: 'No matching notes',
	budget_cap: 'Turn budget reached',
	killed: 'Memory paused',
});

function toAscii(value) {
	return String(value ?? '').replace(/[^\x20-\x7E]/g, ' ');
}

function safeText(value, fallback = '') {
	if (value === null || value === undefined || value === '') return escHtml(fallback);
	return escHtml(toAscii(value));
}

function toFiniteNum(value) {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function formatKb(bytes) {
	const n = toFiniteNum(bytes);
	if (n === null || n < 0) return null;
	return Math.round(n / 1024);
}

function clampPct(value, cap) {
	const v = toFiniteNum(value);
	const c = toFiniteNum(cap);
	if (v === null || c === null || c <= 0) return 0;
	return Math.max(0, Math.min(100, Math.round((v / c) * 100)));
}

function plainSkipReason(reason) {
	if (!reason) return '';
	const key = String(reason).trim().toLowerCase();
	if (Object.prototype.hasOwnProperty.call(SKIP_REASONS, key)) {
		return SKIP_REASONS[key];
	}
	return toAscii(reason);
}

function resolveSavedCount(contributions) {
	const raw = contributions?.totals?.saved ?? contributions?.totals?.contributed ?? 0;
	const n = toFiniteNum(raw);
	if (n === null || n < 0) return 0;
	return Math.floor(n);
}

function renderTip(label, tooltip) {
	return (
		`<span class="tip-dotted" data-tooltip="${escHtml(toAscii(tooltip))}" ` +
		`data-tip-delay="350" data-tip-sibling-delay="0">${escHtml(toAscii(label))}</span>`
	);
}

function renderCritAlert(mem) {
	const reasons = [];
	if (mem.killState === 'killed') reasons.push('Kill switch active (memory paused)');
	if (mem.hmacOk === false) reasons.push('HMAC tamper check failed');
	if (mem.streamFault) reasons.push('Event stream fault detected');
	const drops = toFiniteNum(mem.drops);
	if (drops !== null && drops > 0) reasons.push(`${Math.floor(drops)} dropped event(s)`);
	if (reasons.length === 0) return '';
	return (
		`<div class="mem-alert-crit" role="alert">` +
		`<span class="mem-alert-dot" aria-hidden="true"></span>` +
		`<strong>Memory attention required</strong>` +
		`<span class="mem-alert-msg">${safeText(reasons.join(' | '))}</span>` +
		`</div>`
	);
}

function renderTopHeader(snapshot) {
	const pr = snapshot?.pr ?? {};
	const prNum = toFiniteNum(pr.number ?? snapshot?.streams?.ci?.prNumber);
	const prTitle = pr.title ? toAscii(pr.title) : 'Live Board';
	const version = pr.version ? ` (${toAscii(pr.version)})` : '';
	const leftLabel = prNum !== null ? `PR #${Math.floor(prNum)} ${prTitle}${version}` : `${prTitle}${version}`;
	const baseLabel = pr.baseVersion ? `Base ${toAscii(pr.baseVersion)}` : 'Memory';
	return (
		`<div class="col-h mem-pr-head">` +
		`<span>${escHtml(leftLabel)}</span>` +
		`<span class="num">${escHtml(baseLabel)}</span>` +
		`</div>`
	);
}

function renderEventBadge(ev) {
	const kind = String(ev?.kind || '');
	if (kind === 'mem:use') {
		return `<span class="mem-kind mem-kind-use">OK Used</span>`;
	}
	if (kind === 'mem:update' || kind === 'mem:promote') {
		return `<span class="mem-kind mem-kind-upd">Promoted</span>`;
	}
	if (kind === 'mem:miss') {
		return `<span class="ex-badge gold">Miss</span>`;
	}
	if (kind === 'mem:abstain') {
		return `<span class="ex-badge gold">Skipped</span>`;
	}
	if (kind === 'mem:dream_start' || kind === 'mem:dream_done') {
		return `<span class="mem-kind mem-kind-dream">Cleanup</span>`;
	}
	return `<span class="mem-kind">${safeText(kind || 'Event')}</span>`;
}

function renderLiveStream(events, expRow) {
	if (!Array.isArray(events) || events.length === 0) {
		return `<div class="mem-empty">No memory events recorded yet</div>`;
	}
	return events
		.map((ev, idx) => {
			const rowId = String(ev?.id ?? `ev-${idx}`);
			const exp = expRow !== null && expRow === rowId;
			const score = toFiniteNum(ev?.score);
			const bytes = toFiniteNum(ev?.bytes);
			const reasonTxt = plainSkipReason(ev?.reason);
			const whoParts = [ev?.role, ev?.layer ? `(${ev.layer})` : ''].filter(Boolean).join(' ');
			const scoreLabel =
				score !== null ? `${score.toFixed(1)} (min ${SCORE_FLOOR.toFixed(1)})` : `min ${SCORE_FLOOR.toFixed(1)}`;
			const titleText = ev?.title ? toAscii(ev.title) : reasonTxt || 'Memory lookup';
			const detailCol1Label = reasonTxt ? 'Why skipped' : 'Shelf';
			const detailCol1Val = reasonTxt
				? reasonTxt
				: ev?.layer
					? `${toAscii(ev.layer)} shelf`
					: 'Not measured';
			const detailCol2Label = 'Match score';
			const detailCol2Val = bytes !== null ? `${scoreLabel}, ${Math.floor(bytes)} B` : scoreLabel;
			const detailCol3Label = 'Provider';
			const detailCol3Val = ev?.provider ? toAscii(ev.provider) : 'Not measured';
			const rowMeta = reasonTxt
				? reasonTxt
				: score !== null
					? `${score.toFixed(1)} / ${SCORE_FLOOR.toFixed(1)}`
					: '';
			return (
				`<button type="button" class="m-row${exp ? ' is-exp' : ''}" data-row="${escHtml(toAscii(rowId))}">` +
				`<div class="m-main">` +
				`<span>${renderEventBadge(ev)}</span>` +
				`<span class="m-title">${escHtml(titleText)}${rowMeta ? ` <span class="m-meta num">${escHtml(rowMeta)}</span>` : ''}</span>` +
				`<span class="m-who">${safeText(whoParts, '--')}</span>` +
				`<span class="num m-ago">${safeText(ev?.ago, '--')}</span>` +
				`</div>` +
				(exp
					? `<div class="m-exp">` +
						`<div>${escHtml(detailCol1Label)}<strong>${escHtml(detailCol1Val)}</strong></div>` +
						`<div>${escHtml(detailCol2Label)}<strong>${escHtml(detailCol2Val)}</strong></div>` +
						`<div>${escHtml(detailCol3Label)}<strong>${escHtml(detailCol3Val)}</strong></div>` +
						`</div>`
					: '') +
				`</button>`
			);
		})
		.join('');
}

function renderHitRates(contributions, dream, dreamingActive, savedCount) {
	const byRoleRaw = contributions?.byRole;
	const rawRows = Array.isArray(byRoleRaw)
		? byRoleRaw
		: byRoleRaw && typeof byRoleRaw === 'object'
			? Object.entries(byRoleRaw).map(([k, v]) => ({
					role: (v && typeof v === 'object' && v.role) || k,
					...(v && typeof v === 'object' ? v : {}),
				}))
			: [];
	const header =
		`<div class="mat-row mat-head">` +
		`<span>Role</span>` +
		`<span>Access</span>` +
		`<span>${renderTip('Pulled', 'Notes fetched during memory checks')}</span>` +
		`<span>${renderTip('Used', 'Fetched notes applied by the agent')}</span>` +
		`<span>${renderTip('Contributed', 'New lessons authored by this role')}</span>` +
		`<span>${renderTip('Reused', 'Times other agents reused this role lessons')}</span>` +
		`<span>${renderTip('Effectiveness', 'Used divided by Pulled')}</span>` +
		`</div>`;

	const roleRows =
		rawRows.length > 0
			? rawRows
					.map((r) => {
						const role = safeText(r?.role, '--');
						const access = r?.access ? toAscii(r.access) : 'Read-only';
						const isWriter = access.toLowerCase().startsWith('write');
						const pulled = toFiniteNum(r?.pulled);
						const used = toFiniteNum(r?.used);
						const contrib = toFiniteNum(r?.contributed);
						const reused = toFiniteNum(r?.reused);
						let effTxt = '--';
						let effColor = 'var(--dim)';
						if (pulled !== null && pulled > 0 && used !== null) {
							const pct = Math.round((used / pulled) * 100);
							effTxt = `${pct}% helped`;
							effColor = pct >= 70 ? 'var(--green)' : 'var(--gold)';
						}
						return (
							`<div class="mat-row">` +
							`<span class="mat-role${isWriter ? ' is-writer' : ''}">${role}</span>` +
							`<span class="mat-acc${isWriter ? ' is-writer' : ''}">${escHtml(access)}</span>` +
							`<span class="num">${pulled !== null ? Math.floor(pulled) : '--'}</span>` +
							`<span class="num">${used !== null ? Math.floor(used) : '--'}</span>` +
							`<span class="num mat-contrib">${contrib !== null ? Math.floor(contrib) : '--'}</span>` +
							`<span class="num mat-reused">${reused !== null ? Math.floor(reused) : '--'}</span>` +
							`<span class="num" style="color:${effColor};">${escHtml(effTxt)}</span>` +
							`</div>`
						);
					})
					.join('')
			: `<div class="mat-row">` +
				`<span class="mat-role">--</span>` +
				`<span class="mat-acc">Read-only</span>` +
				`<span class="num">--</span>` +
				`<span class="num">--</span>` +
				`<span class="num mat-contrib">--</span>` +
				`<span class="num mat-reused">--</span>` +
				`<span class="num" style="color:var(--dim);">--</span>` +
				`</div>`;

	const merged = toFiniteNum(dream?.merged);
	const curatorEff = dreamingActive
		? 'Dreaming now...'
		: merged !== null
			? `${Math.floor(merged)} merged ($0 idle)`
			: '$0 idle';
	const curatorRow =
		`<div class="mat-row">` +
		`<span class="mat-role is-writer">Curator</span>` +
		`<span class="mat-acc is-writer">Writes L3 only</span>` +
		`<span class="num">--</span>` +
		`<span class="num">--</span>` +
		`<span class="num mat-contrib">${savedCount} saved</span>` +
		`<span class="num mat-reused">--</span>` +
		`<span class="num" style="color:var(--purple);">${escHtml(curatorEff)}</span>` +
		`</div>`;

	return header + roleRows + curatorRow;
}

export function renderMemoryTab(snapshot, opts = {}) {
	const mem = snapshot?.memory ?? {};
	const openPanel = opts.openPanel ?? null;
	const view = opts.view === 'stream' ? 'stream' : 'rates';
	const expRow = opts.expRow !== undefined && opts.expRow !== null ? String(opts.expRow) : null;

	const dreamingActive = Boolean(mem.dreamingActive);
	const killState = mem.killState ? toAscii(mem.killState) : 'armed';
	const hmacOk = mem.hmacOk !== false;
	const streamFault = Boolean(mem.streamFault);
	const dropsVal = toFiniteNum(mem.drops);
	const dropsLabel = dropsVal !== null ? String(Math.floor(dropsVal)) : 'Not measured';
	const verifiedVal = toFiniteNum(mem.totalVerified);
	const rejectedVal = toFiniteNum(mem.totalRejected);
	const ringKb = formatKb(mem.ringBytes);
	const ringCapKb = formatKb(mem.ringCapBytes) ?? DEFAULT_RING_CAP_KB;
	const ringLabel = ringKb !== null ? `${ringKb} of ${ringCapKb} KB` : 'Not measured';

	const isCrit =
		killState === 'killed' || hmacOk === false || streamFault || (dropsVal !== null && dropsVal > 0);
	const healthLabel = isCrit ? 'Needs attention' : 'Active, verified';
	const healthColor = isCrit ? 'var(--red)' : 'var(--green)';

	const dream = mem.dream ?? {};
	const mergedVal = toFiniteNum(dream.merged) ?? 0;
	const prunedVal = toFiniteNum(dream.pruned) ?? 0;
	const freedKb = formatKb(dream.freedBytes);
	const freedLabel = freedKb !== null ? `${freedKb} KB freed` : '0 KB freed';
	const lastDreamLabel = mem.lastDreamAt ? ` (${toAscii(mem.lastDreamAt)})` : '';
	const cleanupTopText = dreamingActive ? 'Dreaming now...' : `Idle${lastDreamLabel}`;

	const byKind = mem.counts?.byKind ?? {};
	const checks = toFiniteNum(byKind['mem:check']) ?? 0;
	const pulled = toFiniteNum(byKind['mem:pull']) ?? 0;
	const used = toFiniteNum(byKind['mem:use']) ?? 0;
	const missed = toFiniteNum(byKind['mem:miss']) ?? 0;
	const abstained = toFiniteNum(byKind['mem:abstain']) ?? 0;
	const skipped = missed + abstained;
	const helpedPct = pulled > 0 ? Math.round((used / pulled) * 100) : null;
	const usefulnessTopText = helpedPct !== null ? `${helpedPct}% helped` : 'Not measured';

	const shelf = mem.shelf ?? {};
	const l1 = toFiniteNum(shelf.l1);
	const l1Cap = toFiniteNum(shelf.l1Cap);
	const l1BytesCapKb = formatKb(shelf.l1BytesCap);
	const l2Kb = formatKb(shelf.l2Bytes);
	const l2CapKb = formatKb(shelf.l2CapBytes);
	const l2Notes = toFiniteNum(shelf.l2Notes);
	const l3Sessions = toFiniteNum(shelf.l3Sessions);
	const l3SessionsCap = toFiniteNum(shelf.l3SessionsCap);
	const l3Notes = toFiniteNum(shelf.l3Notes);

	const l1Text = l1 !== null && l1Cap !== null ? `${Math.floor(l1)} / ${Math.floor(l1Cap)}` : '--';
	const l1Pct = clampPct(l1, l1Cap);
	const l2Text = l2Kb !== null && l2CapKb !== null ? `${l2Kb} / ${l2CapKb} KB` : '--';
	const l2Pct = clampPct(l2Kb, l2CapKb);
	const l3Text =
		l3Sessions !== null && l3SessionsCap !== null
			? `${Math.floor(l3Sessions)} / ${Math.floor(l3SessionsCap)} sessions`
			: '-- sessions';
	const l3Pct = clampPct(l3Sessions, l3SessionsCap);
	const l3SubText = dreamingActive
		? 'Merging pairs...'
		: l3Notes !== null
			? `${Math.floor(l3Notes)} local notes`
			: '0 local notes';

	const savedCount = resolveSavedCount(mem.contributions);
	const events = Array.isArray(mem.events) ? mem.events : [];

	const styleBlock =
		`<style>` +
		`@media (prefers-reduced-motion: reduce) { .mem-tab *, .mem-tab *::before, .mem-tab *::after { animation: none !important; transition: none !important; } }` +
		`.tip-dotted { border-bottom: 1px dotted var(--dim); cursor: help; }` +
		`</style>`;

	const critBanner = renderCritAlert(mem);

	const topCards =
		`<div class="top-strip">` +
		`<button type="button" class="stat-btn${openPanel === 'health' ? ' is-exp' : ''}" data-mem-panel="health">` +
		`<div class="st-k"><span>Memory health</span></div>` +
		`<div class="st-v" style="color:${healthColor};">${escHtml(healthLabel)}</div>` +
		`</button>` +
		`<button type="button" class="stat-btn${openPanel === 'dream' ? ' is-exp' : ''}${dreamingActive ? ' is-dream' : ''}" data-mem-panel="dream">` +
		`<div class="st-k"><span>Background cleanup</span></div>` +
		`<div class="st-v num" style="color:var(--purple);">${escHtml(cleanupTopText)}</div>` +
		`</button>` +
		`<button type="button" class="stat-btn${openPanel === 'use' ? ' is-exp' : ''}" data-mem-panel="use">` +
		`<div class="st-k"><span>Recall usefulness</span></div>` +
		`<div class="st-v num">${escHtml(usefulnessTopText)}</div>` +
		`</button>` +
		`</div>`;

	const healthPanel =
		`<div class="inline-panel${openPanel === 'health' ? '' : ' hidden'}" data-mem-detail="health">` +
		`<div class="chk-item">Kill switch: ${escHtml(killState)}</div>` +
		`<div class="chk-item">HMAC tamper check: ${hmacOk ? 'OK' : 'Failed'}${verifiedVal !== null ? ` (${Math.floor(verifiedVal)} verified, ${Math.floor(rejectedVal ?? 0)} rejected)` : ''}</div>` +
		`<div class="chk-item">Event ring: ${escHtml(ringLabel)}</div>` +
		`<div class="chk-item">Drops: ${escHtml(dropsLabel)}</div>` +
		`</div>`;

	const dreamPanel =
		`<div class="inline-panel${openPanel === 'dream' ? '' : ' hidden'}" data-mem-detail="dream">` +
		`<div class="chk-item">${Math.floor(mergedVal)} merged, ${Math.floor(prunedVal)} pruned</div>` +
		`<div class="chk-item">${escHtml(freedLabel)}</div>` +
		`<div class="chk-item">Haiku 5.5 $0 when idle</div>` +
		`<div class="chk-item">${dreamingActive ? 'Dreaming now...' : 'Click Local L3 shelf to preview cleanup'}</div>` +
		`</div>`;

	const usePanel =
		`<div class="inline-panel${openPanel === 'use' ? '' : ' hidden'}" data-mem-detail="use">` +
		`<div class="chk-item">${Math.floor(checks)} total memory checks</div>` +
		`<div class="chk-item">${Math.floor(pulled)} notes pulled</div>` +
		`<div class="chk-item">${Math.floor(used)} actually helped (${escHtml(usefulnessTopText)})</div>` +
		`<div class="chk-item">${Math.floor(skipped)} missed or skipped</div>` +
		`</div>`;

	const flowCard =
		`<div class="flow-card${dreamingActive ? ' is-dream' : ''}">` +
		`<div class="zone-labels">` +
		`<span>Read-only, git-pinned</span>` +
		`<span></span>` +
		`<span style="color:var(--green);">Writable &amp; cleanup</span>` +
		`</div>` +
		`<div class="shelves-split">` +
		`<div class="ro-trio">` +
		`<div class="shelf">` +
		`<div class="sh-top"><span>Core L1</span><span class="num" style="color:var(--green);">${escHtml(l1Text)}</span></div>` +
		`<div class="sh-bar"><i style="width:${l1Pct}%;background:var(--green);"></i></div>` +
		`<div class="sh-meta"><span>Read-only</span><span>${l1BytesCapKb !== null ? `${l1BytesCapKb} KB cap` : '64 KB cap'}</span></div>` +
		`</div>` +
		`<div class="shelf">` +
		`<div class="sh-top"><span>Project L2</span><span class="num" style="color:var(--blue);">${escHtml(l2Text)}</span></div>` +
		`<div class="sh-bar"><i style="width:${l2Pct}%;background:var(--blue);"></i></div>` +
		`<div class="sh-meta"><span>Read-only</span><span>${l2Notes !== null ? `${Math.floor(l2Notes)} shared notes` : '-- notes'}</span></div>` +
		`</div>` +
		`</div>` +
		`<div class="v-div" aria-hidden="true"></div>` +
		`<button type="button" class="shelf is-l3" data-mem-l3="toggle">` +
		`<div class="sh-top"><span>Local L3</span><span class="num" style="color:var(--purple);">${escHtml(l3Text)}</span></div>` +
		`<div class="sh-bar"><i style="width:${l3Pct}%;background:var(--purple);"></i></div>` +
		`<div class="sh-meta"><span>${escHtml(l3SubText)}</span><span>${dreamingActive ? 'Dreaming' : 'Ready'}</span></div>` +
		`<div class="dream-bars${dreamingActive ? ' is-active' : ''}" aria-hidden="true"><span></span><span></span><span></span><span></span></div>` +
		`</button>` +
		`</div>` +
		`<svg class="conduit-svg" viewBox="0 0 460 22" data-conduit-speed="180" data-burst-pool="4" data-reduced-motion="respect" aria-hidden="true">` +
		`<path d="M 76 0 L 76 11 L 152 11 L 152 22" fill="none" stroke="#222a38" stroke-width="1.3"/>` +
		`<path d="M 232 0 L 232 11 L 152 11" fill="none" stroke="#222a38" stroke-width="1.3"/>` +
		`<path d="M 390 0 L 390 22" fill="none" stroke="#222a38" stroke-width="1.3"/>` +
		`<circle cx="152" cy="11" r="2.6" fill="#5b9bf8"/>` +
		`<circle cx="390" cy="11" r="2.6" fill="#5aa882"/>` +
		`<text x="152" y="7.5" fill="#68758a" font-size="6.8" text-anchor="middle">Lock-free read pulls</text>` +
		`<text x="380" y="13" fill="#68758a" font-size="6.8" text-anchor="end">Atomic L3 writes</text>` +
		`</svg>` +
		`<div class="end-strip">` +
		`<div class="end-chip"><span>Active agents (read-only)</span><strong class="num" style="color:var(--blue);">${Math.floor(used)} used / ${Math.floor(pulled)} pulled</strong></div>` +
		`<span></span>` +
		`<div class="end-chip is-cur"><span>Curator</span><strong class="num" style="color:var(--green);">Writes L3 only (${savedCount} saved)</strong></div>` +
		`</div>` +
		`</div>`;

	const bottomTitle =
		view === 'stream' ? 'Live turn-by-turn activity' : 'Agent access, hit rate and reuse (#230 C1)';
	const bottomBody =
		view === 'stream'
			? renderLiveStream(events, expRow)
			: renderHitRates(mem.contributions, dream, dreamingActive, savedCount);

	const bottomBox =
		`<div class="feed-box">` +
		`<div class="feed-head">` +
		`<span>${escHtml(bottomTitle)}</span>` +
		`<div class="view-tabs">` +
		`<button type="button" class="f-btn${view === 'stream' ? ' is-on' : ''}" data-mem-view="stream">Live stream</button>` +
		`<button type="button" class="f-btn${view === 'rates' ? ' is-on' : ''}" data-mem-view="rates">Agent hit rates</button>` +
		`</div>` +
		`</div>` +
		`<div class="scroll-wrap"><div class="scroll-y">${bottomBody}</div></div>` +
		`</div>`;

	return (
		`<section class="mem-tab" data-tab="memory" data-tip-delay="350" data-tip-sibling-delay="0">` +
		styleBlock +
		renderTopHeader(snapshot) +
		critBanner +
		topCards +
		healthPanel +
		dreamPanel +
		usePanel +
		flowCard +
		bottomBox +
		`</section>`
	);
}
