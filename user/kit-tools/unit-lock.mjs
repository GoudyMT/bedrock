#!/usr/bin/env node
// U4 (build 24, K308): the lead's lock for a unit. Run once the red commit has landed: it writes kit-unit-files.txt at
// `git rev-parse --git-path kit-unit-files.txt` (the worktree's own git folder, never committed), first line "# red <sha>",
// then the source files the unit may change. The builder's edit fence then keeps it to those files. Usage:
// node unit-lock.mjs <red sha> --files a.js,b.js. Exit 0 and print the list; exit 1 naming each test file given (a lock
// takes source files only, and writes nothing); exit 2 when the red point is not a commit, or the arguments are wrong.
// node unit-lock.mjs --tester --files a.test.mjs,... writes the tester's list: the test files only, with no red line,
// since the tester writes the red commit's tests before any lock exists. A source file is refused, naming it (exit 1).
// node unit-lock.mjs --writer --files reports/pr-body.md writes the writer's list: plain repo-relative paths only, no red line.
// The lead may widen a lock later: node unit-lock.mjs [--tester] --expand <file> --unit <id> --plan <plan.md> --reason <why>
// adds one source file (a test file with --tester) when no other unit, lease or worktree holds it, and logs a fence-expand
// event first; a log or plan lock that cannot be read or written refuses the expansion and leaves the list alone.
// node unit-lock.mjs --stage <unit> <red sha> --files a.js (or --tester / --writer --files ...) writes the list to
// <git common dir>/kit-unit-locks/staged-<role>-<unit>.txt instead, whole or not at all, and leaves the default list alone.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendEvent, appendEventBestEffort } from './event-log.mjs';
import { readSharedBuilds, resolveBuildKey } from './build-key.mjs';
import { buildSeatTuple, readRedRunKey } from './contracts.mjs';
import { formatDelivery, loadShelf, MemorySecurityError, rankCards } from './memory-core.mjs';
import { checkCuratorGraduation, writeCuratedCard } from './memory-curator.mjs';
import { deriveCanonicalSessionKey, normalizeProvider } from './memory-contrib.mjs';
import { callerProvFromEnv } from './memory-episodes.mjs';
import { isMemoryKilled } from './memory-kill.mjs';
import { verifyLifecycleGuards } from './memory-lifecycle.mjs';
import { loadShardsConfig, routeCardsOverCliff, routeShardsC1, SHARD_CARD_CLIFF } from './memory-shards.mjs';
import { runDirectly as runDirectlyOf } from './tool-helpers.cjs';

const LIST = 'kit-unit-files.txt';
const UNIT_NAME = /^[A-Za-z0-9._-]{1,64}$/;
// Files no expansion may ever add, and the top folders a writer never edits.
const FROZEN = new Set(['scripts/test-integrity.mjs', 'scripts/test-check.mjs', 'scripts/test-run.mjs', 'user/kit-hooks/holds.json']);
const WRITER_BARRED = new Set(['.git', '.githooks', '.github', '.claude', 'node_modules', 'scripts']);
// The kit's guard and tool folders, in lower case: a writer's file is never in one (the FROZEN names are lower case too).
const WRITER_GUARDED = ['user/kit-hooks/', 'user/kit-tools/', 'project/.claude/', 'project/.githooks/', 'user/skills/pre-pr-sweep/approve.mjs'];
const REASON_MAX = 120;
// The files the recall and behaviour scores grade (the same pattern as GRADED in scripts/recall.mjs) and the ruler files among them.
const GRADED = /^(rules\/|project\/.*\.md$|memory\/|user\/CLAUDE\.md$|scripts\/(kit|recall|recall-score|recall-behave)\.mjs$|docs\/evals\/(recall-(questions|scorer-brief)\.md|behaviour-scenarios\.json)$)/i;
const RULER = /^(scripts\/(recall|recall-score|recall-behave)\.mjs$|docs\/evals\/(recall-(questions|scorer-brief)\.md|behaviour-scenarios\.json)$)/i;
// The guard and gate files no unit widens into: each name, or a folder (a name and a slash before the rest of the path).
const FROZEN_U0A = ['.github/workflows', 'user/kit-hooks/holds.json', 'scripts/test-run.mjs', 'scripts/test-integrity.mjs', 'scripts/test-check.mjs', 'scripts/round-zero.mjs', 'user/kit-tools/merge-gate.mjs', 'user/kit-hooks/edit-fence.cjs', 'project/.claude/pr-body-audit.mjs', 'project/.claude/pr-body-audit-lean.mjs', 'project/.claude/kit-temp.cjs'];
// A test file, as unit-check counts it: in a test, tests, __tests__ or spec folder, or named *.test.* or *.spec.*.
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec']);
const isTestFile = (rel) => {
	const parts = rel.split('/');
	return parts.slice(0, -1).some((d) => TEST_DIRS.has(d)) || /\.(test|spec)\./.test(parts[parts.length - 1]);
};

// git in the current folder, started from node's own folder with the lookup switched off, as pr-size.mjs starts it.
const gitAt = (dir, args) => spawnSync('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], {
	encoding: 'utf8',
	timeout: 60000,
	windowsHide: true,
	cwd: path.dirname(process.execPath),
	env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' },
});
const git = (args) => gitAt(process.cwd(), args);

// The file list's path in this worktree's git folder, written in full; 0 on success, 2 when git cannot name the path.
// When lane binding options are passed, enforces 1 list per worktree and embeds # lane / # role / # epoch / # worktree
// headers (keeping # red <sha> on line 1 for builders).
function writeList(text, bind = null) {
	const where = git(['rev-parse', '--path-format=absolute', '--git-path', LIST]);
	if (where.status !== 0) {
		console.error(`unit-lock: cannot find ${LIST}: ${String(where.stderr).trim()}`);
		return 2;
	}
	const listFile = where.stdout.trim();
	let finalText = text;
	if (bind && bind.lane) {
		if (!/^[A-Za-z0-9._-]{1,32}$/.test(bind.lane)) {
			console.error(`unit-lock: invalid --lane ${JSON.stringify(bind.lane)}`);
			return 2;
		}
		if (bind.epoch !== undefined && (!/^\d+$/.test(String(bind.epoch)) || Number(bind.epoch) < 0)) {
			console.error(`unit-lock: invalid --epoch ${JSON.stringify(bind.epoch)}`);
			return 2;
		}
		const top = git(['rev-parse', '--show-toplevel']);
		if (top.status !== 0) {
			console.error('unit-lock: not inside a git worktree');
			return 2;
		}
		const root = path.resolve(top.stdout.trim());
		// Enforce 1 list/WT: refuse rebinding an existing list to a different lane unless --force-rebind is given.
		if (fs.existsSync(listFile) && !bind.forceRebind) {
			const existing = fs.readFileSync(listFile, 'utf8');
			const m = /^#\s*lane\s+(\S+)/m.exec(existing);
			if (m && m[1] !== bind.lane) {
				console.error(`unit-lock: worktree already bound to lane ${m[1]}; pass --force-rebind to switch to ${bind.lane}`);
				return 1;
			}
		}
		// Refuse binding two worktrees to the same lane and role at once.
		const own = process.platform === 'win32' ? root.toLowerCase() : root;
		const trees = gitAt(root, ['worktree', 'list', '--porcelain']).stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => path.resolve(l.slice(9)));
		for (const t of trees) {
			if ((process.platform === 'win32' ? t.toLowerCase() : t) === own) continue;
			const there = gitAt(t, ['rev-parse', '--path-format=absolute', '--git-path', LIST]);
			if (there.status !== 0 || !fs.existsSync(there.stdout.trim())) continue;
			const body = fs.readFileSync(there.stdout.trim(), 'utf8');
			const lm = /^#\s*lane\s+(\S+)/m.exec(body);
			const rm = /^#\s*role\s+(\S+)/m.exec(body);
			if (lm && lm[1] === bind.lane && (!rm || rm[1] === bind.role)) {
				console.error(`unit-lock: worktree ${t} already holds lane ${bind.lane} (${bind.role})`);
				return 1;
			}
		}
		let epochVal = bind.epoch !== undefined ? Number(bind.epoch) : 0;
		if (bind.epoch === undefined) {
			const common = commonDir();
			if (common) {
				try {
					const st = JSON.parse(fs.readFileSync(path.join(common, 'kit-lane-state.json'), 'utf8'));
					if (st && st.lanes && st.lanes[bind.lane] && Number.isInteger(st.lanes[bind.lane].epoch)) {
						epochVal = st.lanes[bind.lane].epoch;
					} else if (st && Number.isInteger(st.epoch)) {
						epochVal = st.epoch;
					}
				} catch { /* default 0 */ }
			}
		}
		const headers = [`# lane ${bind.lane}`, `# role ${bind.role}`, `# epoch ${epochVal}`, `# worktree ${root}`];
		const lines = text.split('\n');
		if (lines[0] && lines[0].startsWith('# red ')) {
			finalText = [lines[0], ...headers, ...lines.slice(1)].join('\n');
		} else {
			finalText = [...headers, ...lines].join('\n');
		}
	}
	fs.writeFileSync(listFile, finalText);
	process.stdout.write(finalText);
	const lockedFiles = finalText.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
	emitUnitLockStage(bind && bind.role ? `lock ${bind.role}` : 'lock', {
		role: bind && bind.role ? bind.role : '',
		files: lockedFiles,
	});
	startBoardWave0();
	return 0;
}

// --no-board on the command line: this lock starts no dashboard.
let noBoard = false;

// #162 M5: the first lock of a build starts the dashboard (board.mjs ensure --wave0), also for a one-unit fix that plan-check
// skips. It is detached with no pipes and fail-open: nothing here changes the lock's output or exit code (NG #339). KIT_NO_DASHBOARD=1,
// KIT_UNIT_LOCK_NO_BOARD=1, --no-board, a CI run and a test run start nothing; a build whose page is already open starts nothing more.
function startBoardWave0() {
	try {
		const env = process.env;
		if (noBoard || env.CI || env.GITHUB_ACTIONS || env.NODE_TEST_CONTEXT || env.KIT_NO_DASHBOARD === '1' || env.KIT_UNIT_LOCK_NO_BOARD === '1') return;
		const top = git(['rev-parse', '--show-toplevel']);
		const common = commonDir();
		if (top.status !== 0 || !common) return;
		const root = path.resolve(top.stdout.trim());
		const b = git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
		const { key } = resolveBuildKey({ root, branch: b.status === 0 ? b.stdout.trim() : null, fallback: 'build', common });
		if (readSharedBuilds(common).builds[key]?.openedAt) return;
		const board = fileURLToPath(new URL('./board.mjs', import.meta.url));
		if (!fs.existsSync(board)) return;
		const child = spawn(process.execPath, [board, 'ensure', '--wave0', '--build-key', key, '--root', root], { cwd: root, detached: true, stdio: 'ignore', windowsHide: true });
		child.on('error', () => {});
		child.unref();
	} catch { /* fail-open: a dashboard that cannot start never touches the lock */ }
}

function stripBindFlags(argv) {
	const rest = [];
	const bind = {};
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === '--no-board') { noBoard = true; continue; }
		if (argv[i] === '--lane' && argv[i + 1] !== undefined) { bind.lane = argv[++i]; continue; }
		if (argv[i] === '--epoch' && argv[i + 1] !== undefined) { bind.epoch = argv[++i]; continue; }
		if (argv[i] === '--force-rebind') { bind.forceRebind = true; continue; }
		rest.push(argv[i]);
	}
	return { rest, bind };
}

const cleanList = (list) => list.split(',').map((f) => f.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '')).filter(Boolean);

// Each role's list text: { text } to write, or { code } once the reason has been printed.
function testerList(argv) {
	const [flag, list] = argv;
	if (flag !== '--files' || list === undefined) {
		console.error('usage: node unit-lock.mjs --tester --files a.test.mjs,b.test.mjs');
		return { code: 2 };
	}
	const files = cleanList(list);
	if (files.length === 0) {
		console.error('unit-lock: --files names no test file');
		return { code: 2 };
	}
	const source = files.filter((f) => !isTestFile(f));
	if (source.length > 0) {
		for (const s of source) console.error(`unit-lock: ${s} is not a test file; the tester's list takes test files only, and nothing was written`);
		return { code: 1 };
	}
	return { text: `${files.join('\n')}\n` };
}

// Why a writer's path is refused, or null. A writer takes plain repo-relative paths: no ./ prefix, no spaces at the ends, no
// .. part, nothing under .git or the kit's protected folders, and no test path in any letter case.
function writerProblem(f) {
	if (f === '' || f !== f.trim()) return 'is empty or has a space at an end';
	if (f.includes('\\') || f.startsWith('/') || /^[A-Za-z]:/.test(f) || f.startsWith('./')) return 'is not a plain repo-relative path';
	const parts = f.split('/');
	if (parts.some((p) => p === '' || p === '.' || p === '..')) return 'has an empty, . or .. part';
	if (parts.some((p) => p.toLowerCase() === '.git') || WRITER_BARRED.has(parts[0].toLowerCase())) return `is under ${parts[0]}/, which a writer never edits`;
	if (isTestFile(f.toLowerCase())) return 'is a test path';
	const lower = f.toLowerCase();
	if (FROZEN.has(lower) || WRITER_GUARDED.some((d) => lower.startsWith(d))) return 'is a guard or gate file';
	return null;
}

function writerList(argv) {
	const [flag, list] = argv;
	if (flag !== '--files' || list === undefined) {
		console.error('usage: node unit-lock.mjs --writer --files reports/pr-body.md');
		return { code: 2 };
	}
	const files = [...new Set(list.split(','))];
	const refused = files.flatMap((f) => { const why = writerProblem(f); return why ? [`unit-lock: ${JSON.stringify(f)} ${why}, and nothing was written`] : []; });
	if (refused.length > 0) {
		for (const r of refused) console.error(r);
		return { code: 1 };
	}
	return { text: `${files.join('\n')}\n` };
}

// The builder's list: the red line, then the source files; the red point must be a commit.
function builderList(sha, flag, list) {
	if (!sha || sha.startsWith('-') || flag !== '--files' || list === undefined) {
		console.error('usage: node unit-lock.mjs <red sha> --files a.js,b.js');
		return { code: 2 };
	}
	const inside = git(['rev-parse', '--is-inside-work-tree']);
	if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
		console.error('unit-lock: not inside a git repository');
		return { code: 2 };
	}
	const red = git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
	if (red.status !== 0) {
		console.error(`unit-lock: ${sha} is not a commit, so the unit cannot be locked to it`);
		return { code: 2 };
	}
	const files = cleanList(list);
	if (files.length === 0) {
		console.error('unit-lock: --files names no source file');
		return { code: 2 };
	}
	const tests = files.filter(isTestFile);
	if (tests.length > 0) {
		for (const t of tests) console.error(`unit-lock: ${t} is a test file; a unit lock takes source files only, and nothing was written`);
		return { code: 1 };
	}
	return { text: [`# red ${red.stdout.trim()}`, ...files].join('\n') + '\n' };
}

// The list a role's arguments name: (--tester | --writer) --files ... or <red sha> --files ...
function listFor(argv) {
	if (argv[0] === '--tester') return { role: 'tester', ...testerList(argv.slice(1)) };
	if (argv[0] === '--writer') return { role: 'writer', ...writerList(argv.slice(1)) };
	return { role: 'builder', ...builderList(argv[0], argv[1], argv[2]) };
}

// <git common dir>/kit-unit-locks/staged-<role>-<unit>.txt, written to a temp name beside it and renamed whole.
function stage(argv) {
	const [unit, ...rest] = argv;
	if (unit === undefined || !UNIT_NAME.test(unit)) {
		console.error(`unit-lock: --stage needs a unit of 1 to 64 letters, digits, dots, underscores or dashes, got ${JSON.stringify(unit)}`);
		return 2;
	}
	const r = listFor(rest);
	if (r.code !== undefined) return r.code;
	const common = commonDir();
	if (common === null) {
		console.error('unit-lock: not inside a git repository, so there is no folder to stage the list in');
		return 2;
	}
	const dir = path.join(common, 'kit-unit-locks');
	const target = path.join(dir, `staged-${r.role}-${unit}.txt`);
	const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}`);
	// Nothing on the way is a link: the git folder, the staging folder and the staged file are what they look like, so a planted
	// junction or symlink cannot send the list somewhere else. Each is checked before the write, and the folder again after it is made.
	const refuseLink = (what, st, wantDir) => {
		if (st.isSymbolicLink() || (wantDir ? !st.isDirectory() : !st.isFile())) {
			console.error(`unit-lock: ${what} is a link or not a ${wantDir ? 'folder' : 'plain file'}, so nothing was staged`);
			return 1;
		}
		return null;
	};
	const real = (p, wantDir, what) => {
		const st = fs.lstatSync(p, { throwIfNoEntry: false });
		return st ? refuseLink(what, st, wantDir) : null;
	};
	const top = fs.lstatSync(common, { throwIfNoEntry: false });
	if (!top) {
		console.error(`unit-lock: ${common} does not exist, so nothing was staged`);
		return 1;
	}
	let bad = refuseLink(`the git folder ${common}`, top, true) ?? real(dir, true, `the staging folder ${dir}`) ?? real(target, false, `the staged file ${target}`);
	if (bad !== null) return bad;
	fs.mkdirSync(dir, { recursive: true });
	bad = real(dir, true, `the staging folder ${dir}`);
	if (bad !== null) return bad;
	try {
		fs.writeFileSync(tmp, r.text, { flag: 'wx' });
		fs.renameSync(tmp, target);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
	process.stdout.write(r.text);
	const stagedFiles = r.text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
	emitUnitLockStage(`stage ${unit}`, { unit, role: r.role, files: stagedFiles });
	return 0;
}

function commonDir() {
	const g = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
	return g.status === 0 ? path.resolve(g.stdout.trim()) : null;
}

const cleanAscii = (value, maxLen) => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, ' ').trim().slice(0, maxLen);

/**
 * Emits Dashboard Finding #4 unit lifecycle events ('unit-lock' or 'unit-close') into
 * <common>/kit-events.jsonl using contracts-valid schemas via appendEventBestEffort.
 */
export function emitUnitEvent(common, {
	action = 'unit-lock',
	unit = '',
	role = '',
	buildKey = '',
	head = '',
	detail = '',
	files = [],
	env = undefined,
} = {}) {
	if (!common) return { ok: false, skipped: true };
	const safeBuildKey = cleanAscii(buildKey, 64) || 'build';
	const safeUnit = cleanAscii(unit, 32);
	const safeRole = cleanAscii(role, 24);
	const safeHead = /^[0-9a-f]{7,40}$/i.test(String(head || '').trim()) ? String(head).trim() : '';
	const fileCount = Array.isArray(files) ? files.length : 0;
	const opts = env ? { env } : {};
	if (action === 'unit-close') {
		const safeDetail = cleanAscii(detail || (safeUnit ? `close ${safeUnit}` : 'unit-close'), 64) || 'unit-close';
		const msgParts = [];
		if (safeUnit) msgParts.push(`unit=${safeUnit}`);
		if (safeRole) msgParts.push(`role=${safeRole}`);
		if (fileCount > 0) msgParts.push(`files=${fileCount}`);
		const safeMsg = cleanAscii(msgParts.join(' '), 120);
		const closeRow = {
			schemaVersion: 1,
			kind: 'unit-close',
			stream: 'build',
			buildKey: safeBuildKey,
			...(safeUnit ? { unit: safeUnit } : {}),
			...(safeHead ? { head: safeHead } : {}),
			...(safeMsg ? { msg: safeMsg } : {}),
		};
		const stageRow = {
			schemaVersion: 1,
			kind: 'build-stage',
			stream: 'build',
			buildKey: safeBuildKey,
			stage: 'unit-close',
			src: 'unit',
			...(safeHead ? { head: safeHead } : {}),
			detail: safeDetail,
		};
		const closeRes = appendEventBestEffort(common, closeRow, opts);
		const stageRes = appendEventBestEffort(common, stageRow, opts);
		return { ok: Boolean(closeRes.ok && stageRes.ok), skipped: Boolean(closeRes.skipped && stageRes.skipped), close: closeRes, stage: stageRes };
	}
	const safeDetail = cleanAscii(detail || (safeUnit ? `lock ${safeUnit}` : (safeRole ? `lock ${safeRole}` : 'lock')), 64) || 'lock';
	const msgParts = [];
	if (safeUnit) msgParts.push(`unit=${safeUnit}`);
	if (safeRole) msgParts.push(`role=${safeRole}`);
	if (fileCount > 0) msgParts.push(`files=${fileCount}`);
	const safeMsg = cleanAscii(msgParts.join(' '), 120);
	const stageRow = {
		schemaVersion: 1,
		kind: 'build-stage',
		stream: 'build',
		buildKey: safeBuildKey,
		stage: 'unit-lock',
		src: 'unit',
		...(safeHead ? { head: safeHead } : {}),
		detail: safeDetail,
		...(safeMsg ? { msg: safeMsg } : {}),
	};
	return appendEventBestEffort(common, stageRow, opts);
}

function emitUnitLockStage(detail, extra = {}) {
	const common = commonDir();
	if (!common) return;
	const b = git(['symbolic-ref', '--short', 'HEAD']);
	const branch = b.status === 0 ? b.stdout.trim() : '';
	const buildKey = resolveBuildKey({ root: process.cwd(), branch, fallback: 'build', common }).key;
	const h = git(['rev-parse', '--verify', '--quiet', 'HEAD']);
	const head = h.status === 0 && /^[0-9a-f]{40}$/i.test(h.stdout.trim()) ? h.stdout.trim() : '';
	emitUnitEvent(common, {
		action: 'unit-lock',
		buildKey,
		head,
		detail,
		unit: extra.unit || '',
		role: extra.role || '',
		files: extra.files || [],
	});
}

const isSharedHelperPath = (rel) => /^tests\/.*helpers?\.(?:mjs|cjs)$/i.test(rel) || /(?:^|\/)kit-helpers\.mjs$/i.test(rel);

/**
 * Deterministic N-shard planner for M4b lead lock (--mint-m4b --plan-shards 4).
 * Serializes shared test helpers (such as tests/kit-helpers.mjs) in Stage 0 so parallel
 * shards have 0 shared-helper collisions and 0 duplicate file assignments.
 */
export function planDeterministicShards(files, numShards = 4, { serializeSharedHelpers = true } = {}) {
	if (!Number.isInteger(numShards) || numShards < 1 || numShards > 32) {
		throw new RangeError(`numShards must be an integer between 1 and 32, got ${JSON.stringify(numShards)}`);
	}
	const list = Array.isArray(files) ? files : [];
	const unique = [...new Set(list.map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '')).filter(Boolean))].sort();
	const sharedHelpers = serializeSharedHelpers ? unique.filter(isSharedHelperPath) : [];
	const sharedSet = new Set(sharedHelpers);
	const workerFiles = unique.filter((f) => !sharedSet.has(f));
	const shards = Array.from({ length: numShards }, (_, i) => ({
		shardId: `S${i + 1}`,
		files: [],
	}));
	for (let i = 0; i < workerFiles.length; i += 1) {
		shards[i % numShards].files.push(workerFiles[i]);
	}
	const seenAcrossShards = new Set();
	let shardCollisions = 0;
	for (const sh of shards) {
		for (const f of sh.files) {
			if (sharedSet.has(f) || seenAcrossShards.has(f)) shardCollisions += 1;
			seenAcrossShards.add(f);
		}
	}
	return {
		ok: shardCollisions === 0,
		numShards,
		stage0Serialized: sharedHelpers,
		parallelShards: shards,
		sharedHelperSerializedFirst: sharedHelpers.length > 0 && shards.every((s) => !s.files.some((f) => sharedSet.has(f))),
		sharedHelperCollisions: shardCollisions,
		totalFiles: unique.length,
	};
}

function readCurrentLockedFiles() {
	const where = git(['rev-parse', '--path-format=absolute', '--git-path', LIST]);
	if (where.status !== 0) return [];
	const listFile = where.stdout.trim();
	if (!listFile || !fs.existsSync(listFile)) return [];
	return fs.readFileSync(listFile, 'utf8')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith('#'));
}

function mintM4bPlanShards(argv) {
	let numShards = 4;
	let filesArg = null;
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--mint-m4b' || a === '--json' || a === '--no-board') continue;
		if (a === '--plan-shards') {
			const raw = argv[++i];
			if (raw === undefined || !/^\d+$/.test(raw)) {
				console.error(`unit-lock: --plan-shards requires an integer 1..32, got ${JSON.stringify(raw)}`);
				return 2;
			}
			numShards = Number(raw);
			if (!Number.isInteger(numShards) || numShards < 1 || numShards > 32) {
				console.error(`unit-lock: --plan-shards must be between 1 and 32, got ${numShards}`);
				return 2;
			}
			continue;
		}
		if (a === '--files') {
			const raw = argv[++i];
			if (raw === undefined) {
				console.error('unit-lock: --files requires a comma-separated list of paths');
				return 2;
			}
			filesArg = cleanList(raw);
			continue;
		}
		console.error(`usage: node unit-lock.mjs --mint-m4b --plan-shards <1..32> [--files a.mjs,b.mjs] [--json] (got ${JSON.stringify(a)})`);
		return 2;
	}
	const files = filesArg !== null ? filesArg : readCurrentLockedFiles();
	const plan = planDeterministicShards(files, numShards, { serializeSharedHelpers: true });
	process.stdout.write(`${JSON.stringify({ mode: 'mint-m4b', ...plan })}\n`);
	return 0;
}

function unitCloseCli(argv) {
	const unit = argv[1];
	if (unit === undefined || !UNIT_NAME.test(unit)) {
		console.error(`unit-lock: --unit-close needs a unit of 1 to 64 letters, digits, dots, underscores or dashes, got ${JSON.stringify(unit)}`);
		return 2;
	}
	const common = commonDir();
	if (!common) {
		console.error('unit-lock: not inside a git repository');
		return 2;
	}
	const b = git(['symbolic-ref', '--short', 'HEAD']);
	const branch = b.status === 0 ? b.stdout.trim() : '';
	const buildKey = resolveBuildKey({ root: process.cwd(), branch, fallback: 'build', common }).key;
	const h = git(['rev-parse', '--verify', '--quiet', 'HEAD']);
	const head = h.status === 0 && /^[0-9a-f]{40}$/i.test(h.stdout.trim()) ? h.stdout.trim() : '';
	emitUnitEvent(common, {
		action: 'unit-close',
		unit,
		buildKey,
		head,
		detail: `close ${unit}`,
	});
	process.stdout.write(`${JSON.stringify({ ok: true, action: 'unit-close', unit, buildKey, ...(head ? { head } : {}) })}\n`);
	return 0;
}

export function buildLauncherSeatTuple({ provider = '', model = '', reasoningOption = '', commitSha = '', timestamp } = {}) {
	return buildSeatTuple({
		provider,
		model,
		reasoningOption,
		commitSha,
		...(timestamp !== undefined ? { timestamp } : {}),
		from: 'launcher',
	});
}

// The commit the shelf is trusted from: the merge-base of HEAD with the default branch (the remote's first), or '' when
// there is none, so the shelf is never read from the working tree or from the branch's own commits.
function trustedBase(root) {
	for (const ref of ['origin/main', 'main', 'origin/master', 'master']) {
		const r = gitAt(root, ['merge-base', 'HEAD', ref]);
		const sha = r.status === 0 ? r.stdout.trim() : '';
		if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
	}
	return '';
}

const DEFAULT_UNIT_SHARDS_CONFIG = Object.freeze({
	version: 1,
	cardCliffThreshold: SHARD_CARD_CLIFF,
	shards: [
		{ id: 'kit', name: 'kit', globs: ['scripts/**', 'user/**', 'project/**', 'rules/**', '.githooks/**'], priority: 10 },
		{ id: 'project', name: 'project', globs: ['**/*'], priority: 1 },
	],
});

function resolveUnitShardsCfg(root, shardsConfig, shardsConfigPath) {
	if (shardsConfig && typeof shardsConfig === 'object') return shardsConfig;
	const candidate = shardsConfigPath
		? path.resolve(root, shardsConfigPath)
		: path.join(root, '.claude', 'shards.json');
	if (fs.existsSync(candidate)) return loadShardsConfig(candidate);
	return DEFAULT_UNIT_SHARDS_CONFIG;
}

/**
 * #176 C1 smart memory shard routing + >740 card cliff partitioning for unit-lock.
 */
export function routeUnitMemoryShards({ repoRoot = process.cwd(), files = [], cards = [], shardsConfig = null, shardsConfigPath = null } = {}) {
	const cfg = resolveUnitShardsCfg(path.resolve(repoRoot), shardsConfig, shardsConfigPath);
	const route = Array.isArray(files) && files.length > 0
		? routeShardsC1({ files }, cfg, { cardCount: Array.isArray(cards) ? cards.length : 0 })
		: { ok: true, fenced: false, shard: 'project', routes: [], sharded: Array.isArray(cards) && cards.length > SHARD_CARD_CLIFF };
	if (Array.isArray(cards) && cards.length > SHARD_CARD_CLIFF) {
		const partitioned = routeCardsOverCliff(cards, cfg);
		return { ...partitioned, route };
	}
	return {
		ok: route.ok,
		totalCards: Array.isArray(cards) ? cards.length : 0,
		overCliff: false,
		shardCount: 1,
		shards: { [route.shard || 'project']: { cards: Array.isArray(cards) ? cards : [], bytes: 0, splitFrom: null } },
		route,
	};
}

/**
 * #181 Memory Canary + #176 C2 Owner Intent fail-closed verifier for unit-lock (U8 carry-over).
 * Always binds explicit non-wildcard requiredScope, derives repoRoot+commonDir+HEAD from git,
 * passes killOpts so leaked/invalid canaries trip L1 kill-switch, and rejects caller keyPath/now.
 */
export function verifyUnitLockMemoryGuards(repoRoot = process.cwd(), opts = {}) {
	if (!opts || typeof opts !== 'object') {
		return { ok: false, allowed: false, code: 'INVALID_OPTIONS', reason: 'options object is required' };
	}
	if ((Object.prototype.hasOwnProperty.call(opts, 'keyPath') && opts.keyPath !== undefined)
		|| (Object.prototype.hasOwnProperty.call(opts, 'now') && opts.now !== undefined)) {
		return { ok: false, allowed: false, code: 'FORBIDDEN_CALLER_OVERRIDE', reason: 'caller-supplied keyPath or now is forbidden' };
	}
	const requiredScope = opts.requiredScope !== undefined && opts.requiredScope !== null
		? String(opts.requiredScope)
		: 'unit-lock:check';
	if (!requiredScope.trim() || requiredScope !== requiredScope.trim() || requiredScope.includes('*')) {
		return { ok: false, allowed: false, code: 'WILDCARD_SCOPE_REJECTED', reason: 'explicit non-wildcard requiredScope is required' };
	}
	const absStart = path.resolve(repoRoot);
	const topRes = gitAt(absStart, ['rev-parse', '--show-toplevel']);
	const commonRes = gitAt(absStart, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	if (topRes.status !== 0 || commonRes.status !== 0) {
		if (opts.requireCanary || opts.requireIntent) {
			return { ok: false, allowed: false, code: 'MISSING_GIT_CONTEXT', reason: 'cannot derive repoRoot and commonDir from git' };
		}
		return { ok: true, allowed: true, skipped: true, code: null, reason: null };
	}
	const root = path.resolve(topRes.stdout.trim());
	const common = path.resolve(commonRes.stdout.trim());
	const scopeSlug = requiredScope.replace(/[^a-zA-Z0-9._-]+/g, '_');
	const canaryPath = opts.canaryReceiptPath ? path.resolve(opts.canaryReceiptPath) : path.join(common, 'kit-memory', 'canary-receipt.json');
	const intentPath = opts.intentPath ? path.resolve(opts.intentPath) : path.join(common, 'kit-memory', `owner-intent-${scopeSlug}.json`);
	const hasCanary = Boolean(fs.lstatSync(canaryPath, { throwIfNoEntry: false }));
	const hasIntent = Boolean(fs.lstatSync(intentPath, { throwIfNoEntry: false }));
	const needCanary = Boolean(hasCanary || opts.requireCanary === true);
	const needIntent = Boolean(hasIntent || opts.requireIntent === true);
	if (!needCanary && !needIntent) {
		return { ok: true, allowed: true, skipped: true, code: null, reason: null };
	}
	const claudeHome = opts.claudeHome || null;
	try {
		isMemoryKilled({ repoRoot: root, claudeHome });
	} catch (err) {
		return { ok: false, allowed: false, code: (err && err.code) || 'KILL_STATE_FAULT', reason: String((err && err.message) || err) };
	}
	const headRes = gitAt(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
	const expectedHeadSha = headRes.status === 0 ? headRes.stdout.trim() : '';
	return verifyLifecycleGuards({
		repoRoot: root,
		commonDir: common,
		claudeHome,
		expectedHeadSha,
		requiredScope,
		requireCanary: needCanary,
		requireIntent: needIntent,
		canaryReceiptPath: needCanary ? canaryPath : undefined,
		intentPath: needIntent ? intentPath : undefined,
		killOpts: { repoRoot: root, claudeHome },
	});
}

/**
 * U7 + U8 carry-over: curator auto-write path gated on checkCuratorGraduation (10-run soak + receipt)
 * and fail-closed canary/intent guards. Never accepts caller keyPath or now.
 */
export function guardedUnitCuratorWrite(opts = {}) {
	if (!opts || typeof opts !== 'object') {
		return { ok: false, blocked: true, code: 'INVALID_OPTIONS', reason: 'options object is required' };
	}
	if ((Object.prototype.hasOwnProperty.call(opts, 'keyPath') && opts.keyPath !== undefined)
		|| (Object.prototype.hasOwnProperty.call(opts, 'now') && opts.now !== undefined)) {
		return { ok: false, blocked: true, code: 'FORBIDDEN_CALLER_OVERRIDE', reason: 'caller-supplied keyPath or now is forbidden' };
	}
	const requiredScope = opts.requiredScope !== undefined && opts.requiredScope !== null
		? String(opts.requiredScope)
		: 'unit-lock:curator-write';
	if (!requiredScope.trim() || requiredScope !== requiredScope.trim() || requiredScope.includes('*')) {
		return { ok: false, blocked: true, code: 'WILDCARD_SCOPE_REJECTED', reason: 'explicit non-wildcard requiredScope is required' };
	}
	const absStart = path.resolve(opts.repoRoot || process.cwd());
	const topRes = gitAt(absStart, ['rev-parse', '--show-toplevel']);
	const commonRes = gitAt(absStart, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
	if (topRes.status !== 0 || commonRes.status !== 0) {
		return { ok: false, blocked: true, code: 'MISSING_GIT_CONTEXT', reason: 'not inside a git repository' };
	}
	const repoRoot = path.resolve(topRes.stdout.trim());
	const commonDir = path.resolve(commonRes.stdout.trim());
	const claudeHome = opts.claudeHome || null;
	if (isMemoryKilled({ repoRoot, claudeHome })) {
		return { ok: false, blocked: true, code: 'MEMORY_KILLED', reason: 'memory delivery and curator writes are killed' };
	}
	const guard = verifyUnitLockMemoryGuards(repoRoot, {
		claudeHome,
		requiredScope,
		intentPath: opts.intentPath,
		canaryReceiptPath: opts.canaryReceiptPath,
		requireIntent: Boolean(opts.requireIntent),
		requireCanary: Boolean(opts.requireCanary),
	});
	if (!guard.ok) {
		return { ok: false, blocked: true, code: guard.code || 'MEMORY_GUARD_DENIED', reason: guard.reason, guard };
	}
	if (!opts.receiptPath || typeof opts.receiptPath !== 'string') {
		return { ok: false, blocked: true, code: 'MISSING_GRADUATION_RECEIPT', reason: '10-run shadow graduation receipt path is required' };
	}
	const signingKey = readRedRunKey([repoRoot, commonDir], claudeHome ? { claudeHome: String(claudeHome) } : {});
	if (!signingKey) {
		return { ok: false, blocked: true, code: 'MISSING_SIGNING_KEY', reason: 'red-run.key missing; cannot verify curator graduation or sign L3 write' };
	}
	const grad = checkCuratorGraduation({
		logPath: opts.logPath,
		key: signingKey,
		receiptPath: opts.receiptPath,
		stopAt: commonDir,
	});
	if (!grad.graduated) {
		return { ok: false, blocked: true, code: 'CURATOR_NOT_GRADUATED', reason: grad.reason || 'curator has not graduated 10-run soak', grad };
	}
	const caller = callerProvFromEnv(process.env);
	const callerProv = caller ? normalizeProvider(caller.provider) : null;
	const callerSessionKey = caller ? deriveCanonicalSessionKey(caller.provider, caller.sessionId) : null;
	return writeCuratedCard({
		l3Path: opts.l3Path,
		card: opts.card,
		key: signingKey,
		stopAt: commonDir,
		callerSessionKey,
		callerRole: 'builder',
		callerProv,
	});
}

export function fastUnitCheck({ repoRoot = process.cwd(), commonDir: optCommon = null, claudeHome = null, seenIds = null, sessionBytesUsed = 0, shardsConfig = null, shardsConfigPath = null, requireMemoryGuards = false } = {}) {
	const root = path.resolve(repoRoot);
	const common = optCommon ? path.resolve(optCommon) : (() => {
		const g = gitAt(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
		return g.status === 0 ? path.resolve(g.stdout.trim()) : path.join(root, '.git');
	})();
	const memGuard = verifyUnitLockMemoryGuards(root, {
		claudeHome,
		requiredScope: 'unit-lock:check',
		requireCanary: Boolean(requireMemoryGuards),
		requireIntent: Boolean(requireMemoryGuards),
	});
	if (!memGuard.ok) {
		throw new MemorySecurityError(`unit-lock memory guard refused: ${memGuard.code || memGuard.reason}`, memGuard.code || 'MEMORY_GUARD_DENIED');
	}
	const where = gitAt(root, ['rev-parse', '--path-format=absolute', '--git-path', LIST]);
	const listFile = where.status === 0 ? where.stdout.trim() : null;
	const locked = [];
	if (listFile && fs.existsSync(listFile)) {
		for (const rawLine of fs.readFileSync(listFile, 'utf8').split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith('#')) continue;
			locked.push(line.replace(/\\/g, '/').replace(/^(\.\/)+/, ''));
		}
	}
	const lockedSet = new Set(locked);
	const st = gitAt(root, ['status', '--porcelain', '--untracked-files=all']);
	const changed = st.status === 0
		? st.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3).trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/'))
		: [];
	const outside = lockedSet.size > 0
		? changed.filter((f) => !lockedSet.has(f))
		: [];

	let memory = { text: '', bytes: 0, delivered: [] };
	let shardRoute = null;
	if (locked.length > 0 && !isMemoryKilled({ repoRoot: root, claudeHome })) {
		const baseSha = trustedBase(root);
		if (baseSha) {
			const shelf = loadShelf({ repoRoot: root, commonDir: common, baseSha });
			let pool = shelf.cards;
			if (pool.length > SHARD_CARD_CLIFF) {
				shardRoute = routeUnitMemoryShards({ repoRoot: root, files: locked, cards: pool, shardsConfig, shardsConfigPath });
				if (shardRoute.ok && shardRoute.route && shardRoute.route.shard) {
					const prefix = shardRoute.route.shard;
					const picked = [];
					for (const [name, bucket] of Object.entries(shardRoute.shards)) {
						if (name === prefix || name.startsWith(`${prefix}_part-`) || name.startsWith(`${prefix}--`)) {
							picked.push(...bucket.cards);
						}
					}
					if (picked.length > 0) pool = picked;
				}
			}
			const ranked = rankCards(pool, { files: locked });
			memory = formatDelivery(ranked, { stage: 'cli', seenIds, sessionBytesUsed });
		}
	}
	return { ok: outside.length === 0, locked, changed, outside, memory, shardRoute };
}

// One row in kit-guard-open.log in the git common dir: why an action was blocked. A failure to write it is swallowed.
function guardOpen(common, cause) {
	try {
		fs.appendFileSync(path.join(common, 'kit-guard-open.log'), `${JSON.stringify({ at: new Date().toISOString(), hook: 'unit-lock', cause })}\n`);
	} catch { /* the log itself failed: the refusal still stands */ }
}

const readJsonIfThere = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);

// The files of each plan unit that has a lock in <plan>.locks.json, other than the unit being widened: [{ id, files }].
function lockedRows(planFile, unit) {
	const text = fs.readFileSync(planFile, 'utf8');
	const locks = readJsonIfThere(`${planFile}.locks.json`) || {};
	const lines = text.split(/\r?\n/);
	const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
	const at = lines.findIndex((l) => l.trim().startsWith('|') && cells(l).some((c) => c.toLowerCase() === 'id') && cells(l).some((c) => c.toLowerCase().startsWith('files')));
	if (at < 0) return [];
	const head = cells(lines[at]).map((c) => c.toLowerCase());
	const idCol = head.indexOf('id');
	const filesCol = head.findIndex((c) => c.startsWith('files'));
	const rows = [];
	for (let i = at + 1; i < lines.length && lines[i].trim().startsWith('|'); i++) {
		const c = cells(lines[i]);
		const id = (c[idCol] || '').replace(/[*_`]/g, '').trim();
		if (!id || id === unit || !Object.prototype.hasOwnProperty.call(locks, id)) continue;
		rows.push({ id, files: [...(c[filesCol] || '').matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\\/g, '/')) });
	}
	return rows;
}

// Lead only: add one file to a unit's list. Returns 0 when it is added, 1 when refused (nothing changed), 2 for wrong arguments.
function expand(argv) {
	let role = 'builder';
	const o = {};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--tester') role = 'tester';
		else if (['--expand', '--unit', '--plan', '--reason'].includes(argv[i]) && argv[i + 1] !== undefined) o[argv[i].slice(2)] = argv[++i];
		else {
			console.error(`usage: node unit-lock.mjs [--tester] --expand <file> --unit <id> --plan <plan.md> --reason <why> (got ${JSON.stringify(argv[i])})`);
			return 2;
		}
	}
	if (o.expand === undefined || o.unit === undefined || o.plan === undefined || !o.reason || !o.reason.trim()) {
		console.error('usage: node unit-lock.mjs [--tester] --expand <file> --unit <id> --plan <plan.md> --reason <why>');
		return 2;
	}
	if (!UNIT_NAME.test(o.unit)) {
		console.error(`unit-lock: ${JSON.stringify(o.unit)} is not a unit name`);
		return 2;
	}
	const top = gitAt(process.cwd(), ['rev-parse', '--show-toplevel']);
	const common = commonDir();
	const where = git(['rev-parse', '--path-format=absolute', '--git-path', LIST]);
	if (top.status !== 0 || common === null || where.status !== 0) {
		console.error('unit-lock: not inside a git repository');
		return 2;
	}
	const root = path.resolve(top.stdout.trim());
	const listFile = where.stdout.trim();
	const refuse = (why) => { console.error(`unit-lock: --expand ${o.expand} refused: ${why}; nothing was changed`); return 1; };
	// The file: one plain path inside this worktree.
	const rel = o.expand.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
	const abs = path.resolve(root, rel);
	const inside = path.relative(root, abs);
	if (rel === '' || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || inside === '' || inside.startsWith('..') || path.isAbsolute(inside) || rel.split('/').includes('..')) return refuse('it is outside this worktree');
	const low = rel.toLowerCase();
	if (rel.split('/').some((p) => p.toLowerCase() === '.git') || FROZEN.has(low)) return refuse('it is a protected frozen file');
	if (GRADED.test(low) || RULER.test(low)) return refuse('it is a file the recall and behaviour scores grade');
	if (FROZEN_U0A.some((f) => low === f || low.startsWith(`${f}/`))) return refuse('it is a guard or gate file no unit may widen into');
	// The project's own folder list: a folder it names is never written by a tool. A list that cannot be read stops the expansion.
	try {
		const listed = path.join(root, '.claude', 'protected-folders.json');
		if (fs.existsSync(listed)) {
			let raw = fs.readFileSync(listed, 'utf8');
			if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
			const folders = JSON.parse(raw).folders;
			if (!Array.isArray(folders) || !folders.every((x) => typeof x === 'string' && x.trim())) throw new Error('"folders" is not a list of paths');
			for (const x of folders) {
				const f = path.relative(root, path.resolve(root, x)).replace(/\\/g, '/').toLowerCase();
				if (f === '' || (!f.startsWith('..') && !path.isAbsolute(f) && (low === f || low.startsWith(`${f}/`)))) return refuse(`the project's protected-folders.json lists ${x}`);
			}
		}
	} catch (e) {
		guardOpen(common, `.claude/protected-folders.json cannot be read (${e.code || e.message}), so --expand ${rel} was refused`);
		return refuse('.claude/protected-folders.json cannot be read');
	}
	// The path as the disk resolves it (through any link) stays inside this worktree: the file, or its nearest existing parent.
	try {
		const realRoot = fs.realpathSync(root);
		let probe = abs;
		while (!fs.lstatSync(probe, { throwIfNoEntry: false })) {
			const up = path.dirname(probe);
			if (up === probe) break;
			probe = up;
		}
		const out = path.relative(realRoot, fs.realpathSync(probe));
		if (out.startsWith('..') || path.isAbsolute(out)) return refuse('a link on its path leads outside this worktree');
	} catch (e) {
		return refuse(`its path cannot be resolved (${e.code || e.message})`);
	}
	if (role === 'builder' && isTestFile(low)) return refuse('it is a test file, and a builder list takes source files only');
	if (role === 'tester' && !isTestFile(low)) return refuse('it is not a test file, and a tester list takes test files only');
	if (!fs.existsSync(listFile)) {
		console.error(`unit-lock: there is no unit list to widen (${LIST}); lock the unit first`);
		return 2;
	}
	const current = fs.readFileSync(listFile, 'utf8');
	const hasRed = /^# red /.test(current);
	if (role === 'builder' && !hasRed) return refuse('the list has no red line, so it is not a builder list');
	if (role === 'tester' && hasRed) return refuse('the list has a red line, so it is a builder list');
	// Fail closed: a plan lock, lease file or plan that cannot be read stops the expansion, and the cause is logged.
	let planFile;
	try {
		planFile = path.resolve(o.plan);
		const lockFile = path.join(common, 'kit-plan-lock.json');
		if (fs.existsSync(lockFile)) {
			const doc = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
			if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('not an object');
		}
	} catch (e) {
		guardOpen(common, `kit-plan-lock.json cannot be read (${e.code || e.message}), so --expand ${rel} was refused`);
		return refuse('kit-plan-lock.json cannot be read');
	}
	let leases = [];
	try {
		const doc = readJsonIfThere(path.join(common, 'kit-leases.json'));
		leases = doc && Array.isArray(doc.leases) ? doc.leases : [];
	} catch (e) {
		guardOpen(common, `kit-leases.json cannot be read (${e.code || e.message}), so --expand ${rel} was refused`);
		return refuse('kit-leases.json cannot be read');
	}
	const now = Date.now();
	for (const l of leases) {
		const end = typeof l.expiresAtMs === 'number' ? l.expiresAtMs : Date.parse(l.expiresAt);
		const active = Number.isNaN(end) || end > now;
		if (active && l.unit !== o.unit && Array.isArray(l.files) && l.files.some((f) => String(f).replace(/\\/g, '/') === rel)) return refuse(`unit ${l.unit} holds it under an active lease`);
	}
	let rows;
	try {
		rows = lockedRows(planFile, o.unit);
	} catch (e) {
		console.error(`unit-lock: the plan ${o.plan} cannot be read (${e.code || e.message})`);
		return 2;
	}
	const held = rows.find((r) => r.files.includes(rel));
	if (held) return refuse(`${held.id}'s locked plan row holds it`);
	// Another worktree's list that names the file.
	const own = process.platform === 'win32' ? root.toLowerCase() : root;
	const trees = gitAt(root, ['worktree', 'list', '--porcelain']).stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => path.resolve(l.slice(9)));
	for (const t of trees) {
		if ((process.platform === 'win32' ? t.toLowerCase() : t) === own) continue;
		const there = gitAt(t, ['rev-parse', '--path-format=absolute', '--git-path', LIST]);
		if (there.status !== 0 || !fs.existsSync(there.stdout.trim())) continue;
		if (fs.readFileSync(there.stdout.trim(), 'utf8').split(/\r?\n/).some((l) => l.trim() === rel)) return refuse(`the worktree ${t} holds it in its own list`);
	}
	if (current.split(/\r?\n/).some((l) => l.trim() === rel)) {
		process.stdout.write(current);
		return 0;
	}
	// The event is logged before the list changes; a log that cannot be written refuses the expansion.
	try {
		appendEvent(common, { kind: 'fence-expand', unit: o.unit, role, file: rel, reason: o.reason.replace(/[\r\n]+/g, ' ').trim().slice(0, REASON_MAX) });
	} catch (e) {
		guardOpen(common, `the fence-expand event for ${rel} could not be logged (${e.code || e.message}), so the list was not changed`);
		console.error(`unit-lock: the fence-expand event could not be logged (${e.code || e.message}); nothing was changed`);
		return 1;
	}
	const text = `${current.endsWith('\n') ? current : `${current}\n`}${rel}\n`;
	fs.writeFileSync(listFile, text);
	process.stdout.write(text);
	return 0;
}

function main(argv) {
	if (argv[0] === '--unit-check' || argv[0] === 'unit-check') {
		try {
			const res = fastUnitCheck({ repoRoot: process.cwd() });
			if (res.memory.bytes > 0) process.stdout.write(`${res.memory.text}\n`);
			if (!res.ok) {
				for (const f of res.outside) console.error(`unit-lock: ${f} is outside the unit lock`);
				return 1;
			}
			return 0;
		} catch (err) {
			if (err && err.exitCode === 2 && err.hookFault) {
				console.error(`unit-lock: memory security fault: ${err.message}`);
				return 2;
			}
			throw err;
		}
	}
	if (argv.includes('--mint-m4b') || argv.includes('--plan-shards')) return mintM4bPlanShards(argv);
	if (argv[0] === '--unit-close' || argv[0] === '--close') return unitCloseCli(argv);
	if (argv.includes('--expand')) return expand(argv);
	if (argv[0] === '--stage') return stage(argv.slice(1));
	const { rest, bind } = stripBindFlags(argv);
	const r = listFor(rest);
	return r.code !== undefined ? r.code : writeList(r.text, bind.lane ? { ...bind, role: r.role } : null);
}

// Run as a command, not when a test or another script imports this file.
function runDirectly() {
	return runDirectlyOf(import.meta.url);
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
