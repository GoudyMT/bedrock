// The kit's test() for every test file. node:test's own test(), plus four things the runner (scripts/test-run.mjs)
// switches on through the environment:
//   KIT_SHARD=i/n    register only every n-th test, from the i-th: n processes together run each test once
//   KIT_ONLY=<file>  register only the tests the JSON list names ("<test file>::<name>", or "<test file>::*")
//   KIT_MAP_DIR=dir  record, per test, the source lines it runs (here and in child processes) for the coverage map
//   KIT_RUN_AT=file  write each test's file and name there as it starts, so the runner can say where a shard is
//   KIT_PACK=<file>  with KIT_SHARD: the shard each named test ("<test file>::<name>") runs in; any other goes round robin
// With none of them set it is node:test's test(), unchanged.
import { test as nodeTest } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SANDBOX_FAST_KEYS = [
	'HOME',
	'USERPROFILE',
	'APPDATA',
	'LOCALAPPDATA',
	'XDG_CONFIG_HOME',
	'TEMP',
	'TMP',
	'TMPDIR',
	'CLAUDE_HOME',
	'KIT_CLAUDE_HOME',
	'CLAUDE_CONFIG_DIR',
	'GEMINI_HOME',
	'CODEX_HOME',
	'GROK_HOME',
];
const WIN32 = process.platform === 'win32';
const foldCase = (p) => (WIN32 ? p.toLowerCase() : p);
const stripWinExt = (p) => (WIN32 && /^\\\\\?\\[A-Za-z]:[\\/]/.test(p) ? p.slice(4) : p);
const isInsideCanonical = (realParent, realChild) => {
	const rel = path.relative(foldCase(realParent), foldCase(realChild));
	return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
};
const isFastSandboxActive = (env) => {
	if (!env || env.KIT_TEST_MODE !== '1') return false;
	const root = env.KIT_TEST_SANDBOX_ROOT;
	if (typeof root !== 'string' || root.trim() === '' || root.includes('\0')) return false;
	const normRoot = stripWinExt(root);
	if (/^(?:\\\\|\/\/)/.test(normRoot)) return false;
	try {
		const realRoot = stripWinExt(fs.realpathSync.native(normRoot));
		let rawHome = '';
		try { rawHome = os.userInfo().homedir || ''; } catch { /* container without passwd entry */ }
		if (!rawHome) {
			try { rawHome = os.homedir() || ''; } catch { rawHome = ''; }
		}
		if (!rawHome || rawHome.includes('\0')) return false;
		const normHome = stripWinExt(rawHome);
		if (/^(?:\\\\|\/\/)/.test(normHome)) return false;
		const realHome = stripWinExt(fs.realpathSync.native(normHome));
		if (isInsideCanonical(realRoot, realHome)) return false;
		const checked = new Set([root, realRoot]);
		for (const key of SANDBOX_FAST_KEYS) {
			const val = env[key];
			if (typeof val !== 'string' || val.trim() === '' || val.includes('\0')) return false;
			if (checked.has(val)) continue;
			const normVal = stripWinExt(val);
			if (/^(?:\\\\|\/\/)/.test(normVal)) return false;
			const realVal = stripWinExt(fs.realpathSync.native(normVal));
			if (!isInsideCanonical(realRoot, realVal)) return false;
			checked.add(val);
		}
		return true;
	} catch {
		return false;
	}
};

if (!isFastSandboxActive(process.env)) {
	const SANDBOX_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/test-env-sandbox.mjs');
	if (fs.existsSync(SANDBOX_PATH)) {
		const req = createRequire(import.meta.url);
		let sandboxMod = null;
		try {
			sandboxMod = req('../scripts/test-env-sandbox.mjs');
		} catch (e) {
			if (e?.code === 'ERR_REQUIRE_ESM') {
				throw new Error('Held: tests/harness.mjs requires Node >=22.12 with require(esm) enabled');
			}
			throw e;
		}
		if (!sandboxMod.isSandboxEnvActive(process.env)) {
			const kitTemp = req('../project/.claude/kit-temp.cjs');
			const runRoot = kitTemp.sessionRoot();
			const sandboxDir = kitTemp.makeTemp('kit-sandbox-');
			const nextEnv = sandboxMod.sandboxEnv(sandboxDir, process.env, { sandboxRoot: runRoot, tmpDir: runRoot });
			const sandboxKeys = new Set([
				...sandboxMod.SANDBOX_ENV_KEYS,
				'XDG_DATA_HOME',
				'XDG_CACHE_HOME',
				'XDG_STATE_HOME',
				'GIT_CONFIG_GLOBAL',
				'HOMEDRIVE',
				'HOMEPATH',
				'KIT_TEST_MODE',
				'KIT_TEST_SANDBOX_ROOT',
			]);
			const stripKeys = new Set(['NPM_CONFIG_CACHE', 'NPM_CONFIG_USERCONFIG']);
			for (const k of Object.keys(process.env)) {
				const upper = k.toUpperCase();
				if (stripKeys.has(upper) || (sandboxKeys.has(upper) && k !== upper)) delete process.env[k];
			}
			for (const k of sandboxKeys) {
				if (nextEnv[k] !== undefined) process.env[k] = nextEnv[k];
			}
		}
	}
}

const [SHARD, SHARDS] = (process.env.KIT_SHARD || '0/1').split('/').map(Number);
const ONLY = process.env.KIT_ONLY ? new Set(JSON.parse(fs.readFileSync(process.env.KIT_ONLY, 'utf8'))) : null;
const AT = process.env.KIT_RUN_AT || '';
const PACK = process.env.KIT_PACK && process.env.KIT_SHARD ? JSON.parse(fs.readFileSync(process.env.KIT_PACK, 'utf8')) : null;
// node --test runs each file in its own process, as `node <file>`. Both sides are read by the folder's real name: a
// short name (CI's RUNNER~1) or a junction would otherwise key the test outside the repo.
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return p; } };
const SCRIPT = real(process.argv[1] || '');
const FILE = path.relative(real(process.env.KIT_REPO || process.cwd()), SCRIPT).split(path.sep).join('/');
const MAP_ROOT = process.env.KIT_MAP_ROOT ? real(process.env.KIT_MAP_ROOT) : '';
const IN_MAP_ROOT = !MAP_ROOT || (() => {
	if (!SCRIPT) return false;
	const rel = path.relative(MAP_ROOT, SCRIPT);
	return Boolean(rel) && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
})();
const MAP = process.env.KIT_MAP_OFF || !IN_MAP_ROOT ? '' : process.env.KIT_MAP_DIR || '';

// Returns true when V8 precise coverage (MAP) is active for this test process.
export function isCoverageMapped() {
	return Boolean(MAP);
}

// Returns exact ms on normal runs, and Math.ceil(ms * mapFactor) only when V8 precise coverage (MAP) is active.
export function timeLimit(ms, { mapFactor = 3 } = {}) {
	return MAP ? Math.ceil(ms * mapFactor) : ms;
}

let count = 0;
let session = null;

// The in-thread inspector answers synchronously, so a test's coverage is taken the moment it ends.
function post(method, params = {}) {
	let out;
	session.post(method, params, (err, res) => {
		if (err) throw err;
		out = res;
	});
	if (out === undefined) throw new Error(`harness: ${method} did not answer synchronously`);
	return out;
}

if (MAP) {
	const inspector = createRequire(import.meta.url)('node:inspector');
	session = new inspector.Session();
	session.connect();
	post('Profiler.enable');
	post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
}

function mapped(name, idx, fn) {
	return async (t) => {
		const id = `${process.pid}-${idx}`;
		const dir = path.join(MAP, id);
		fs.mkdirSync(dir, { recursive: true });
		fs.appendFileSync(path.join(MAP, 'tests.jsonl'), JSON.stringify({ id, file: FILE, name }) + '\n');
		post('Profiler.takePreciseCoverage'); // resets the counts: what follows is this test's alone
		const saved = { cov: process.env.NODE_V8_COVERAGE, test: process.env.KIT_MAP_TEST };
		// A child process started by the test writes its coverage and its reads into the test's own folder.
		process.env.NODE_V8_COVERAGE = dir;
		process.env.KIT_MAP_TEST = id;
		const t0 = Date.now();
		try {
			return await fn(t);
		} finally {
			// K123: the test's time, which the runner packs the next run's shards by.
			fs.writeFileSync(path.join(dir, 'ms'), String(Date.now() - t0));
			fs.writeFileSync(path.join(dir, 'inproc.json'), JSON.stringify(post('Profiler.takePreciseCoverage')));
			for (const [k, v] of [['NODE_V8_COVERAGE', saved.cov], ['KIT_MAP_TEST', saved.test]]) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	};
}

// E31: CI runs the suite on Linux, where it is about 20 times faster, and only the tests marked { windows: true } on
// Windows (what the owner's machine alone shows: drive paths, Git for Windows' sh running the git hooks, junctions).
// KIT_WINDOWS_SLICE=1 registers only those; elsewhere than Windows they are registered as skipped. { windows: 'also' }
// marks a test that runs on every platform and in the slice too: a junction on Windows, a symlink elsewhere (F16).
// KIT_TEST_PLATFORM stands in for the platform, for the harness's own test only.
const WINDOWS_SLICE = process.env.KIT_WINDOWS_SLICE === '1';
const PLATFORM = process.env.KIT_TEST_PLATFORM || process.platform;
// L3 (the 1.51.3 sweep): most files hold one Windows test, so a round robin from shard 0 put them all on the first
// runner; each file starts at a shard its name picks, and every test still runs once. #219 (v2.5.2): the same pile-up
// held on Linux, where every file's first test went to shard 0, so the start holds on every platform.
const START = [...FILE].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % SHARDS;
// E32: a fast-lane test runs on one machine, so it has the medium size's time limit (300 s, the reference Bazel
// sets); one over it fails with node:test's own message naming the limit, and is fixed or moved to the slow lane.
const LIMIT_MS = Number(process.env.KIT_TEST_LIMIT_MS) || 300000;
// K274: a cloud container cannot run every test. skipped(needs) is node:test's { skip: 'skipped: needs <X>' }
// for the first need this process lacks, and {} when it lacks none, so the run reports the skip instead of a
// failure. test() applies a { needs } option the same way and leaves a skip the caller already set alone. With
// no needs, the options test() passes on are the same as before. KIT_TEST_UID and KIT_TEST_REMOTE stand in for
// the process here, as KIT_TEST_PLATFORM does for the platform.
export function skipped(needs, ctx) {
	const uidEnv = process.env.KIT_TEST_UID;
	const live = ctx || {
		uid: uidEnv !== undefined && uidEnv !== '' ? Number(uidEnv) : (typeof process.getuid === 'function' ? process.getuid() : -1),
		remote: process.env.KIT_TEST_REMOTE !== undefined ? process.env.KIT_TEST_REMOTE : (process.env.CLAUDE_CODE_REMOTE || ''),
		platform: PLATFORM,
	};
	const list = Array.isArray(needs) ? needs : [needs];
	for (const name of list) {
		if (name === 'non-root' && live.uid === 0) return { skip: 'skipped: needs non-root' };
		if (name === 'local-host' && live.remote === 'true') return { skip: 'skipped: needs local-host' };
		if (name === 'posix' && live.platform === 'win32') return { skip: 'skipped: needs posix' };
	}
	return {}; // no unmet need
}
export function test(name, ...rest) {
	if (!(rest.length > 1 && rest[0] && typeof rest[0] === 'object')) rest.unshift({});
	if (rest[0].timeout === undefined) rest[0] = { ...rest[0], timeout: LIMIT_MS };
	const opts = rest.length > 1 && rest[0] && typeof rest[0] === 'object' ? rest[0] : null;
	const windows = opts ? opts.windows : undefined;
	if (WINDOWS_SLICE && !windows) return undefined;
	if (opts) {
		const { windows: _w, needs, ...own } = opts;
		let next = own;
		if (needs !== undefined && own.skip === undefined) {
			const extra = skipped(needs);
			if (extra.skip !== undefined) next = { ...own, skip: extra.skip };
		}
		rest[0] = windows === true && PLATFORM !== 'win32' ? { ...next, skip: 'Windows only: the Windows slice runs it' } : next;
	}
	const idx = count++;
	// K123: a packed test runs in the shard the runner gave it; one it has no time for, round robin.
	const packed = PACK && Object.prototype.hasOwnProperty.call(PACK, `${FILE}::${name}`) ? PACK[`${FILE}::${name}`] : null;
	if (packed === null ? (idx + START) % SHARDS !== SHARD : packed !== SHARD) return undefined;
	if (ONLY && !ONLY.has(`${FILE}::${name}`) && !ONLY.has(`${FILE}::*`)) return undefined;
	if (!MAP && !AT) return nodeTest(name, ...rest);
	let fn = rest.pop();
	if (MAP) fn = mapped(name, idx, fn);
	if (AT) {
		const inner = fn;
		fn = (t) => {
			fs.writeFileSync(AT, `${FILE} > ${name}`);
			return inner(t);
		};
	}
	return nodeTest(name, ...rest, fn);
}
