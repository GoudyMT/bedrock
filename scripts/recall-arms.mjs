#!/usr/bin/env node
// Runs the score gate's two arms, the candidate (this kit) and the release, side by side, once the machine is quiet.
//
// Why side by side: both arms then share the same load, so a gap between their scores is the build's, not the hour's.
// Why a load line: a paid recall run on a busy machine is slow and its sessions can time out, so a run over the line does
// not start: it exits 3, and the same command runs it once the build's lanes have stopped.
// Why a copy of the probe login per arm: a token refresh in one arm cannot spoil the other, and the probe's own login
// file is only read, never written.
// Why the names cand-<label>-<n> and base-<label>-<n>: scripts/recall-score.mjs reads the arm from the name.
//
// Usage: node scripts/recall-arms.mjs <label> --release <kit folder> --probe <probe config folder> [--provider <vendor>]
// KIT_LOAD_SAMPLE, a JSON array of three { cpu, gpu } readings, replaces the live sampling (tests use it).
// KIT_RECALL_SCRIPT replaces the recall script both arms run (tests use it). KIT_RECALL_RUNS names the runs folder
// the next number is counted from; without it, the candidate's and the release's reports/evals folders are counted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { install, releaseState } from './kit.mjs';
import { POOL_CONCURRENCY_MAX, agentMarkerIn, resolveAutoDefaultSeat, ROLLBACK_LATCH_FILE, RECALL_LICENCE_ROLLBACK_FILE, agyAuthFiles, seedAgyAuthFiles, evaluateProviderSpendCap, readTodayProviderSpendUsd } from './recall.mjs';
import { singleFlightRefreshCredentials, probeAgyLoginStatus } from './recall-auth.mjs';
import { isLinkAt } from './script-util-core.mjs';
export { agyAuthFiles, seedAgyAuthFiles };

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// A program named by its bare name starts from node's own folder, so a same-named file left in a folder never runs.
const SAFE_CWD = path.dirname(process.execPath);
const SAFE_ENV = { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' };
const CPU_LINE = 40;
const GPU_LINE = 50;
const SAMPLES = 3;
const SAMPLE_MS = 1000;
const GPU_TIMEOUT_MS = 10000;
const LOGIN_FILE = '.credentials.json';
const LOGIN_STEP = 'run claude, then /login, with CLAUDE_CONFIG_DIR set to';
export const KIT_PROBES_DIR_NAME = 'kit-probes';
export const KIT_INSTALL_STAMP = 'kit-install.json';
// EVT-0405 D2 + Intake #133 M4 + EVT-0416 + Intake #150 P2 + Intake #166: document --provider, native --no-kit/--cues-off/--out-dir/--concurrency/--auto-default, and --login.
export const USAGE = 'usage: node scripts/recall-arms.mjs <label> --release <kit folder> --probe <probe config folder> [--provider <vendor>] [--no-kit] [--cues-off] [--out-dir <dir>] [--concurrency <1..8>] [--auto-default] [--preflight-only] [--second-sweep] | node scripts/recall-arms.mjs --login --provider google --probe <probe config folder>';
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_HELD = 3;
export const EXIT_PREFLIGHT = 4;
export const SLOT_LOCK_STALE_MS = 30_000;
export const SLOT_LOCK_MAX_ATTEMPTS = 64;
export const ARMS_SCENARIOS_ESTIMATE = 17;
export const ARMS_PER_CALL_USD = 0.11;

const shown = (p) => p.split(path.sep).join('/');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const realOr = (p) => {
  const full = path.resolve(p);
  try {
    return fs.realpathSync.native(full);
  } catch {
    return full;
  }
};

/**
 * Whether two paths name one place, by their real names where they exist. Letter case is ignored on win32 only: on any
 * other system two spellings can be two folders.
 */
export function samePath(a, b, platform = process.platform) {
  const [x, y] = [a, b].map(realOr);
  return platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * The config folder of a control run, which holds none of the kit's text: a real folder that is empty or holds only the
 * login file. It is made when missing, and nothing in it is ever deleted.
 *
 * Why a link is refused, as the folder or inside it: a run would read and write whatever the link leads to, so the
 * "empty" folder could be a live config folder. A linked folder above it is fine, since the real path is returned.
 *
 * Args:
 *     dir: the folder to use
 *
 * Returns:
 *     Its real path. Throws an Error whose message says refused for anything else.
 */
export function cleanControlConfig(dir) {
  const full = path.resolve(dir);
  const refuse = (why) => new Error(`control config refused: ${why}: ${shown(full)}`);
  let at = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!at) {
    fs.mkdirSync(full, { recursive: true, mode: 0o700 });
    at = fs.lstatSync(full);
  }
  if (at.isSymbolicLink()) throw refuse('it is a link');
  if (!at.isDirectory()) throw refuse('it is not a folder');
  for (const name of fs.readdirSync(full)) {
    const entry = fs.lstatSync(path.join(full, name));
    if (name !== LOGIN_FILE || !entry.isFile()) throw refuse(`it holds ${name}`);
    // A second hard link is the same file under another name, so a login linked in from elsewhere is not this folder's own.
    if (entry.nlink > 1) throw refuse(`${name} has another hard link`);
  }
  return fs.realpathSync.native(full);
}

export function parseArmsArgs(argv) {
  const value = (flag) => {
    const at = argv.indexOf(flag);
    const v = at >= 0 ? argv[at + 1] : undefined;
    return v && !v.startsWith('--') ? v : null;
  };
  // #224-C2: --second-sweep is a bare flag. Any =value spelling is refused, and a login run never carries it, so a typo
  // exits 2 instead of silently dropping the owner's yes or reaching a run it was not meant for.
  if (argv.some((a) => a.startsWith('--second-sweep='))) return null;
  const secondSweep = argv.includes('--second-sweep');
  if (argv.includes('--login')) {
    if (secondSweep) return null;
    const probe = value('--probe');
    const provider = argv.includes('--provider') ? value('--provider') : null;
    if (!probe) return null;
    return { login: true, probe, provider };
  }
  const [label] = argv;
  const release = value('--release');
  const probe = value('--probe');
  const autoDefault = argv.includes('--auto-default');
  // --provider: the vendor both arms run on (K428: one seat a gate); anthropic when none is named.
  const provider = argv.includes('--provider') ? value('--provider') : 'anthropic';
  const noKit = argv.includes('--no-kit');
  const preflightOnly = argv.includes('--preflight-only');
  const cuesOff = argv.includes('--cues-off');
  const outDirRaw = argv.includes('--out-dir') ? value('--out-dir') : undefined;
  if (argv.includes('--out-dir') && !outDirRaw) return null;
  let concurrency = null;
  if (argv.includes('--concurrency')) {
    const rawC = value('--concurrency');
    if (!rawC || !/^\d+$/.test(rawC)) return null;
    const c = Number(rawC);
    if (c < 1 || c > POOL_CONCURRENCY_MAX) return null;
    concurrency = c;
  }
  if (!label || !/^\w[\w.-]*$/.test(label) || !release || (!probe && !preflightOnly) || !Object.hasOwn(VENDOR_LOGIN, String(provider))) return null;
  return {
    label,
    release: path.resolve(release),
    probe: probe ? path.resolve(probe) : null,
    provider,
    noKit,
    preflightOnly,
    secondSweep,
    cuesOff,
    autoDefault,
    outDir: outDirRaw ? path.resolve(outDirRaw) : null,
    concurrency,
  };
}
const parseArgs = parseArmsArgs;

// U5 (EVT-0288 + SPOF-01): each vendor's CLI signs in from its own config folder and login file, never from the Claude
// .credentials.json OAuth file, and no arm carries a stored API key of any vendor or another vendor's token or folder.
// refreshOf reads the refresh token out of that vendor's login file.
// Intake #189: the per-vendor facts the env builders branch on are fields here, so no builder names a provider: armPins (the
// arm keeps recallArmEnv's cache pins and Claude folder var) and isolateHome (the CLI has no config-folder variable, so the
// arm's folder becomes its whole home, handed on to the runner as isolatedHomeEnv).
const VENDOR_LOGIN = Object.freeze({
  anthropic: Object.freeze({ loginFile: LOGIN_FILE, configEnv: 'CLAUDE_CONFIG_DIR', refreshOf: (j) => j?.claudeAiOauth?.refreshToken, armPins: true, isolateHome: false, isolatedHomeEnv: null }),
  google: Object.freeze({ loginFile: null, configEnv: null, refreshOf: null, armPins: false, isolateHome: true, isolatedHomeEnv: 'KIT_AGY_HOME' }),
  openai: Object.freeze({ loginFile: 'auth.json', configEnv: 'CODEX_HOME', refreshOf: (j) => j?.tokens?.refresh_token, armPins: false, isolateHome: false, isolatedHomeEnv: null }),
  xai: Object.freeze({ loginFile: 'auth.json', configEnv: 'XAI_CONFIG_DIR', refreshOf: (j) => j?.refresh_token ?? j?.refreshToken, armPins: false, isolateHome: false, isolatedHomeEnv: null }),
});
const API_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY'];
const CLAUDE_LOGIN_VARS = ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'KIT_CLAUDE_HOME'];
const GOOGLE_SCRUB_VARS = ['GEMINI_HOME', 'GEMINI_CLI_HOME', 'KIT_AGY_HOME'];
// Intake #184 (NG-C): the host's gh login folder is the runner's alone. An arm child never holds GH_CONFIG_DIR; it holds
// KIT_GH_CONFIG_DIR, which recall.mjs turns into GH_CONFIG_DIR for the one gh spawn and scrubs from every model session.
const GH_SCRUB_VARS = ['GH_CONFIG_DIR', 'KIT_GH_CONFIG_DIR'];
const GOOGLE_SCRUB_PREFIXES = ['ANTIGRAVITY_', 'AGY_'];
const GOOGLE_ISOLATED_ENV_KEYS = new Set(['USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'APPDATA']);
const PROTECTED_HOME_ENVS = new Set(['USERPROFILE', 'HOME']);
const AGY_LOGIN_TIMEOUT_MS = 300000;

function stripWinDevicePrefix(p) {
  if (/^\\\\[?.]\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  if (/^\\\\[?.]\\[a-zA-Z]:/.test(p)) return p.slice(4);
  return p;
}

function sameFileIdentity(a, b) {
  try {
    const sa = fs.statSync(a, { bigint: true });
    const sb = fs.statSync(b, { bigint: true });
    return sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

function isSamePlace(a, b, platform = process.platform) {
  if (sameFileIdentity(a, b)) return true;
  const na = platform === 'win32' ? stripWinDevicePrefix(path.resolve(a)) : path.resolve(a);
  const nb = platform === 'win32' ? stripWinDevicePrefix(path.resolve(b)) : path.resolve(b);
  return samePath(na, nb, platform);
}

/**
 * Validates and prepares an isolated probe folder for --login.
 * Checks every ancestor BEFORE mkdir (refusing symlinks/junctions and home in all spellings + dev:ino),
 * creates missing segments step by step, and re-verifies every ancestor and identity AFTER mkdir.
 * ~/kit-probes/<slot> is allowed.
 */
export function prepareProbeLoginDir(probeDir, { homeDir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const refuse = (why, target = String(probeDir ?? '')) => Object.assign(
    new Error(`probe login dir refused: ${why}: ${shown(target)}`),
    { code: 'PROBE_REFUSED', exitCode: EXIT_USAGE },
  );
  if (typeof probeDir !== 'string' || !probeDir.trim() || probeDir.includes('\0')) {
    throw refuse('invalid path');
  }
  const full = path.resolve(probeDir);
  const parsed = path.parse(full);
  if (!parsed.root || full === parsed.root) {
    throw refuse('filesystem root is not allowed', full);
  }
  const protectedDirs = [
    ['home directory', homeDir],
    ['home directory', os.homedir()],
    ['home directory', env?.USERPROFILE],
    ['home directory', env?.HOME],
    ['system temp root', os.tmpdir()],
  ].filter(([, d]) => typeof d === 'string' && d.trim());

  const assertNotProtected = (target) => {
    for (const [label, dir] of protectedDirs) {
      if (isSamePlace(target, dir, platform)) {
        throw refuse(`${label} cannot be used as a probe folder`, target);
      }
    }
  };

  assertNotProtected(full);

  const parts = full.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  const checkAncestors = (mustExist) => {
    let cur = parsed.root;
    for (const part of parts) {
      cur = path.join(cur, part);
      if (platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st) {
        if (mustExist) throw refuse('folder missing after creation', cur);
        break;
      }
      if (st.isSymbolicLink() || isLinkAt(cur)) {
        throw refuse('symlink or junction in probe path', cur);
      }
      if (!st.isDirectory()) {
        throw refuse('non-directory in probe path', cur);
      }
    }
  };

  checkAncestors(false);

  let cur = parsed.root;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (platform === 'darwin' && (cur === '/var' || cur === '/tmp' || cur === '/etc')) continue;
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      fs.mkdirSync(cur, { mode: 0o700 });
    }
  }

  checkAncestors(true);
  assertNotProtected(full);
  const realDir = fs.realpathSync.native(full);
  assertNotProtected(realDir);

  const geminiDir = path.join(realDir, '.gemini');
  const gSt = fs.lstatSync(geminiDir, { throwIfNoEntry: false });
  if (gSt && (gSt.isSymbolicLink() || isLinkAt(geminiDir) || !gSt.isDirectory())) {
    throw refuse('.gemini is a link or non-directory', geminiDir);
  }
  return realDir;
}

/**
 * Signs into an isolated Google (agy) probe folder and runs the 3-point zero-token-read differential proof:
 * 1) probe is signed in (else STATUS_FAILED),
 * 2) a fresh empty folder is signed out with exit 1 (else KEYCHAIN_LEAK),
 * 3) the same folder seeded with ONLY the probe's sign-in files is signed in (else SEED_FAILED).
 */
export function runAgyProbeLogin({
  probeDir,
  provider = 'google',
  env = process.env,
  spawn = spawnSync,
  agyBin = 'agy',
  homeDir = os.homedir(),
  stdio = 'inherit',
  loginTimeoutMs = AGY_LOGIN_TIMEOUT_MS,
  statusTimeoutMs = 10000,
} = {}) {
  if (provider !== 'google') {
    return {
      ok: false,
      code: 'PROVIDER',
      exitCode: EXIT_USAGE,
      error: `--login only supports --provider google (got ${JSON.stringify(String(provider ?? ''))})`,
    };
  }
  let realProbe;
  try {
    realProbe = prepareProbeLoginDir(probeDir, { homeDir, env });
  } catch (e) {
    return {
      ok: false,
      code: e?.code || 'PROBE_REFUSED',
      exitCode: EXIT_USAGE,
      error: e?.message || 'probe directory refused',
    };
  }
  const cleanBaseEnv = { ...(env || {}) };
  for (const k of Object.keys(cleanBaseEnv)) {
    if (k.toUpperCase() === 'KIT_ALLOW_API_KEY_BILLING') delete cleanBaseEnv[k];
  }
  const buildEnv = (configDir, force = true) => ({
    ...recallArmEnvForProvider('google', cleanBaseEnv, { configDir, forceFileTokenStorage: force }).env,
    NoDefaultCurrentDirectoryInExePath: '1',
  });
  let loginEnv;
  try {
    loginEnv = buildEnv(realProbe, true);
  } catch (e) {
    return {
      ok: false,
      code: 'PROBE_REFUSED',
      exitCode: EXIT_USAGE,
      error: e?.message || 'probe directory refused',
    };
  }
  const loginRes = spawn(agyBin, ['login'], {
    cwd: SAFE_CWD,
    env: loginEnv,
    stdio,
    shell: false,
    windowsHide: true,
    timeout: loginTimeoutMs,
  });
  if (loginRes?.error?.code === 'ENOENT') {
    return { ok: false, code: 'ENOENT', exitCode: EXIT_FAILED, error: `${agyBin} CLI not found on PATH (ENOENT)` };
  }
  if (loginRes?.error || loginRes?.status !== 0) {
    const detail = loginRes?.error
      ? `${loginRes.error.code || loginRes.error.message}`
      : `exit ${loginRes?.status ?? 'null'}`;
    return { ok: false, code: 'LOGIN_FAILED', exitCode: EXIT_FAILED, error: `agy login failed (${detail})` };
  }

  let probeEnv;
  try {
    probeEnv = buildEnv(realProbe, true);
  } catch (e) {
    return { ok: false, code: 'SEED_FAILED', exitCode: EXIT_FAILED, error: e?.message || 'linked auth state in probe' };
  }
  const probeStatus = probeAgyLoginStatus({
    env: probeEnv,
    spawn,
    agyBin,
    timeoutMs: statusTimeoutMs,
    probeDir: realProbe,
  });
  if (probeStatus.errorCode === 'ENOENT') {
    return { ok: false, code: 'ENOENT', exitCode: EXIT_FAILED, error: `${agyBin} CLI not found on PATH (ENOENT)` };
  }
  if (!probeStatus.ok) {
    return {
      ok: false,
      code: 'STATUS_FAILED',
      exitCode: EXIT_FAILED,
      error: `probe is not signed in after login (status ${probeStatus.status ?? 'null'})`,
    };
  }

  const checkDir = path.join(os.tmpdir(), `agy-login-check-${randomBytes(6).toString('hex')}`);
  fs.mkdirSync(checkDir, { mode: 0o700 });
  try {
    const emptyStatus = probeAgyLoginStatus({
      env: buildEnv(checkDir, true),
      spawn,
      agyBin,
      timeoutMs: statusTimeoutMs,
    });
    if (emptyStatus.errorCode === 'ENOENT') {
      return { ok: false, code: 'ENOENT', exitCode: EXIT_FAILED, error: `${agyBin} CLI not found on PATH (ENOENT)` };
    }
    if (emptyStatus.ok || emptyStatus.status !== 1) {
      return {
        ok: false,
        code: 'KEYCHAIN_LEAK',
        exitCode: EXIT_FAILED,
        error: `empty check folder did not report signed out (expected exit 1, got ${emptyStatus.status ?? 'null'}); credentials may have leaked to OS keychain`,
      };
    }

    let authFiles;
    try {
      authFiles = seedAgyAuthFiles(realProbe, checkDir);
    } catch (e) {
      return {
        ok: false,
        code: 'SEED_FAILED',
        exitCode: EXIT_FAILED,
        error: e?.message || 'failed to seed check folder with probe sign-in files',
      };
    }
    if (authFiles.length === 0) {
      return {
        ok: false,
        code: 'SEED_FAILED',
        exitCode: EXIT_FAILED,
        error: `no sign-in files found under ${shown(path.join(realProbe, '.gemini'))}`,
      };
    }

    const seededStatus = probeAgyLoginStatus({
      env: buildEnv(checkDir, false),
      spawn,
      agyBin,
      timeoutMs: statusTimeoutMs,
    });
    if (seededStatus.errorCode === 'ENOENT') {
      return { ok: false, code: 'ENOENT', exitCode: EXIT_FAILED, error: `${agyBin} CLI not found on PATH (ENOENT)` };
    }
    if (!seededStatus.ok) {
      return {
        ok: false,
        code: 'SEED_FAILED',
        exitCode: EXIT_FAILED,
        error: `seeded check folder is not signed in (status ${seededStatus.status ?? 'null'})`,
      };
    }
    return {
      ok: true,
      exitCode: EXIT_OK,
      probeDir: realProbe,
      authFiles,
    };
  } finally {
    try { fs.rmSync(checkDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
// Federated and ambient sign-ins (OIDC token files, Google ADC, gcloud's own config, a token broker, the GitHub Actions OIDC
// request pair): an arm signs in from its own copied login file alone, so none of these reaches any arm, the anthropic one
// included. A run that held them could mint or reuse another vendor's token, or its own outside the arm's folder.
const FEDERATED_VARS = ['ANTHROPIC_IDENTITY_TOKEN_FILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GCLOUD_PROJECT', 'OPENAI_OIDC_EXCHANGE_URL', 'XAI_OIDC_EXCHANGE_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL'];
const FEDERATED_PREFIXES = ['CLOUDSDK_'];
const OWN_KEY_VARS = Object.freeze({ anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'], google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], openai: ['OPENAI_API_KEY'], xai: ['XAI_API_KEY'] });

function vendorOf(provider) {
  if (!Object.hasOwn(VENDOR_LOGIN, String(provider))) throw new Error(`arms: provider ${JSON.stringify(String(provider).slice(0, 40))} is not one of ${Object.keys(VENDOR_LOGIN).join(', ')}`);
  return VENDOR_LOGIN[provider];
}

/**
 * One vendor's arm environment, never changing the input: every stored API key goes (any spelling), another vendor's
 * config folder goes, a non-Claude arm loses the Claude OAuth token and folder, and the arm's own config folder is set.
 * The anthropic arm keeps what recallArmEnv sets (the 5m cache and the rest).
 *
 * Args:
 *     provider: anthropic, google, openai or xai
 *     env: the environment to copy
 *     opts: { configDir } the arm's own config folder
 *
 * Returns:
 *     { env, loginFile, configEnv, stripped }
 */
export function recallArmEnvForProvider(provider, env, { configDir, forceFileTokenStorage = false } = {}) {
  const vendor = vendorOf(provider);
  const base = vendor.armPins ? recallArmEnv(env, 'arm') : { ...(env || {}) };
  // R2-b: exclude null configEnv and USERPROFILE/HOME from otherHomes so non-Google arms never lose USERPROFILE/HOME.
  const otherHomes = Object.entries(VENDOR_LOGIN)
    .filter(([p, v]) => p !== provider && v.configEnv && !PROTECTED_HOME_ENVS.has(v.configEnv.toUpperCase()))
    .map(([, v]) => v.configEnv);
  // The owner's billing opt-in (KIT_ALLOW_API_KEY_BILLING=1, as recallArmEnv reads it) keeps the arm vendor's own keys only.
  const own = (env || {}).KIT_ALLOW_API_KEY_BILLING === '1' ? OWN_KEY_VARS[provider] : [];
  const drop = new Set([
    ...API_KEY_VARS.filter((k) => !own.includes(k)),
    ...otherHomes,
    ...FEDERATED_VARS,
    ...GOOGLE_SCRUB_VARS,
    ...GH_SCRUB_VARS,
    ...(vendor.armPins ? [] : CLAUDE_LOGIN_VARS),
  ]);
  const rawFileStorage = Object.entries(env || {}).find(([k]) => k.toUpperCase() === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')?.[1];
  const hasAgyFileAuth = vendor.isolateHome && Boolean(configDir) && agyAuthFiles(configDir).length > 0;
  const keepFileTokenStorage = vendor.isolateHome
    && (forceFileTokenStorage === true
      || hasAgyFileAuth
      || ['1', 'true'].includes(String(rawFileStorage || '').trim().toLowerCase()));
  // Windows reads a variable name in any case, so every spelling goes.
  const stripped = Object.keys(base).filter((k) => {
    const up = k.toUpperCase();
    if (vendor.isolateHome && up === 'AGY_CLI_DISABLE_AUTO_UPDATE') return false;
    if (keepFileTokenStorage && up === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE') return false;
    return drop.has(up)
      || FEDERATED_PREFIXES.some((p) => up.startsWith(p))
      || GOOGLE_SCRUB_PREFIXES.some((p) => up.startsWith(p));
  });
  for (const k of stripped) delete base[k];
  if (vendor.isolateHome) {
    for (const k of Object.keys(base)) {
      const up = k.toUpperCase();
      if (up === 'AGY_CLI_DISABLE_AUTO_UPDATE' || up === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE' || (configDir && GOOGLE_ISOLATED_ENV_KEYS.has(up))) {
        if (configDir && (up === 'HOMEDRIVE' || up === 'HOMEPATH')) stripped.push(k);
        delete base[k];
      }
    }
    base.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    if (keepFileTokenStorage) base.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
    if (configDir) {
      base.USERPROFILE = configDir;
      base.HOME = configDir;
      base.XDG_CONFIG_HOME = path.join(configDir, '.config');
      base.XDG_DATA_HOME = path.join(configDir, '.local', 'share');
      base.XDG_CACHE_HOME = path.join(configDir, '.cache');
      base.APPDATA = path.join(configDir, 'AppData', 'Roaming');
    }
  } else if (configDir && vendor.configEnv) {
    base[vendor.configEnv] = configDir;
    if (vendor.armPins) base.KIT_CLAUDE_HOME = configDir;
  }
  return { env: base, loginFile: vendor.loginFile, configEnv: vendor.configEnv, stripped };
}

// The probe login is read, never written. Each arm's own copy renews an expired access token from the refresh token, so a
// login without one is the fault: its access token lapses partway through a run and nothing can renew it. Each vendor's
// login is its own file: a Claude .credentials.json is never another vendor's sign-in.
export function probeLoginFault(probe, provider = 'anthropic', opts = {}) {
  const vendor = vendorOf(provider);
  if (vendor.loginFile === null) {
    const iso = recallArmEnvForProvider(provider, opts.env || process.env, { configDir: probe });
    const res = probeAgyLoginStatus({ env: iso.env, spawn: opts.spawn, agyBin: opts.agyBin, probeDir: probe });
    return res.ok ? null : (res.error || 'agy login --status failed');
  }
  let text;
  try {
    text = fs.readFileSync(path.join(probe, vendor.loginFile), 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? 'no probe login file' : 'the probe login cannot be read';
  }
  let refreshToken;
  try {
    refreshToken = vendor.refreshOf(JSON.parse(text));
  } catch {
    return 'the probe login cannot be read';
  }
  return typeof refreshToken === 'string' && refreshToken !== '' ? null : 'the probe login has no refresh token';
}

/** Default root for isolated user-kit probe slots (~/kit-probes/, never bare os.tmpdir()). */
export function defaultKitProbesRoot(homeDir = os.homedir()) {
  return path.join(homeDir, KIT_PROBES_DIR_NAME);
}

/**
 * Intake #150 P1 (NG #306): Creates an isolated ~/kit-probes/ slot directory carrying kit-install.json
 * (via fast cpSync from installedSourceDir or install target: 'user') and a fresh copy of the vendor login file.
 * Refuses bare os.tmpdir() roots, symlinked/hard-linked login files, and kit slots missing kit-install.json.
 */
export function createKitProbeSlot({
  probeDir,
  kitDir = KIT,
  baseRoot = null,
  provider = 'anthropic',
  prefix = 'slot',
  installedSourceDir = null,
  installFn = null,
  noKit = false,
} = {}) {
  const vendor = vendorOf(provider);
  const root = path.resolve(baseRoot || defaultKitProbesRoot());
  if (samePath(root, os.tmpdir())) {
    throw new Error('kit probe slot refused: bare os.tmpdir() is not allowed (use ~/kit-probes/)');
  }
  let srcLogin = null;
  if (vendor.loginFile !== null) {
    srcLogin = path.join(path.resolve(probeDir), vendor.loginFile);
    let st;
    try {
      st = fs.lstatSync(srcLogin);
    } catch (e) {
      throw new Error(`kit probe slot refused: login file missing (${e?.code || 'error'})`);
    }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      throw new Error(`kit probe slot refused: ${vendor.loginFile} is a symlink, non-file, or hard-linked`);
    }
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const safePrefix = String(prefix || 'slot').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 32) || 'slot';
  const slotDir = path.join(root, `${safePrefix}-${randomBytes(6).toString('hex')}`);
  try {
    if (noKit) {
      cleanControlConfig(slotDir);
    } else if (installedSourceDir) {
      const srcStamp = path.join(path.resolve(installedSourceDir), KIT_INSTALL_STAMP);
      if (!fs.existsSync(srcStamp)) {
        throw new Error(`kit probe slot refused: installedSourceDir missing ${KIT_INSTALL_STAMP}`);
      }
      const excludedGoogleFiles = new Set(['.credentials.json', '.credentials.lock', 'auth.json', 'oauth_creds.json', '.gemini']);
      fs.cpSync(path.resolve(installedSourceDir), slotDir, {
        recursive: true,
        filter: (src) => !(vendor.loginFile === null && excludedGoogleFiles.has(path.basename(src))),
      });
    } else {
      fs.mkdirSync(slotDir, { mode: 0o700 });
      if (typeof installFn === 'function') {
        installFn({ kit: kitDir, home: slotDir, target: 'user' });
      } else {
        const rel = releaseState(kitDir);
        install({ kit: kitDir, home: slotDir, target: 'user', release: { release: !rel.problems.length, describe: rel.describe, dirty: rel.dirty, tree: rel.tree } });
      }
    }
    let loginPath = null;
    if (vendor.loginFile !== null && srcLogin) {
      loginPath = path.join(slotDir, vendor.loginFile);
      fs.copyFileSync(srcLogin, loginPath);
    } else if (provider === 'google' && probeDir) {
      seedAgyAuthFiles(probeDir, slotDir);
    }
    const kitInstallPath = path.join(slotDir, KIT_INSTALL_STAMP);
    if (!noKit && !fs.existsSync(kitInstallPath)) {
      throw new Error(`kit probe slot refused: ${KIT_INSTALL_STAMP} missing after slot setup`);
    }
    return {
      slotDir,
      kitInstallPath: noKit ? null : kitInstallPath,
      loginPath,
      cleanup() {
        try { fs.rmSync(slotDir, { recursive: true, force: true }); } catch { /* ignore */ }
      },
    };
  } catch (e) {
    try { fs.rmSync(slotDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw e;
  }
}

function recallScript(kit) {
  return process.env.KIT_RECALL_SCRIPT || path.join(kit, 'scripts', 'recall.mjs');
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const { times: t } of os.cpus()) {
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

// A reading that cannot be taken counts as busy, so the run waits rather than starting on a guess.
function cpuBusy(before, after) {
  const total = after.total - before.total;
  return total > 0 ? 100 * (1 - (after.idle - before.idle) / total) : 100;
}

// The busiest GPU's utilisation, or null when nvidia-smi is not installed or gives no reading.
function gpuUtil() {
  const r = spawnSync('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], {
    cwd: SAFE_CWD,
    env: SAFE_ENV,
    windowsHide: true,
    timeout: GPU_TIMEOUT_MS,
    encoding: 'utf8',
  });
  if (r.error || r.status !== 0) return null;
  const readings = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '').map(Number).filter(Number.isFinite);
  return readings.length ? Math.max(...readings) : null;
}

async function sampleLive() {
  const samples = [];
  for (let i = 0; i < SAMPLES; i++) {
    const before = cpuTimes();
    await sleep(SAMPLE_MS);
    samples.push({ cpu: cpuBusy(before, cpuTimes()), gpu: gpuUtil() });
  }
  return samples;
}

function readSamples() {
  const raw = process.env.KIT_LOAD_SAMPLE;
  if (raw === undefined) return sampleLive();
  let v = null;
  try {
    v = JSON.parse(raw);
  } catch {
    // Refused below with the same message as a wrong shape.
  }
  const good = Array.isArray(v) && v.length === SAMPLES
    && v.every((s) => typeof s?.cpu === 'number' && (s.gpu === null || typeof s.gpu === 'number'));
  if (!good) throw new Error('KIT_LOAD_SAMPLE must be three { cpu, gpu } readings');
  return v;
}

// One line per reading that breaks the line; none when every sample is under it.
function holdLines(samples) {
  const round = (x) => Math.round(x * 10) / 10;
  return samples.flatMap((s, i) => [
    s.cpu > CPU_LINE && `sample ${i + 1} reads CPU ${round(s.cpu)}%, over the ${CPU_LINE}% line`,
    s.gpu !== null && s.gpu >= GPU_LINE && `sample ${i + 1} reads GPU ${s.gpu}%, at the ${GPU_LINE}% line or more`,
  ].filter(Boolean));
}

// Scan dirs for slot indexing and overwrite checks: always include KIT/reports/evals so --out-dir split-brain cannot collide.
export function scanDirsForArms({ outDir = null, envRuns = process.env.KIT_RECALL_RUNS || null, kitDir = KIT, releaseDir = null } = {}) {
  const kitEvals = path.join(kitDir, 'reports', 'evals');
  const raw = [
    outDir || envRuns || kitEvals,
    kitEvals,
    releaseDir ? path.join(releaseDir, 'reports', 'evals') : null,
  ].filter(Boolean);
  return [...new Set(raw.map((d) => path.resolve(d)))];
}

// The next number for this label: one more than the highest saved cand|base|control|cuesoff-<label>-<n> entry (any suffix or dir).
export function nextNumber(label, dirs) {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^(?:cand|base|control|cuesoff)-${esc}-(\\d+)(?:\\.[^/\\\\]+)?$`);
  let top = 0;
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      // A folder not made yet holds no runs.
    }
    for (const f of names) {
      if (f.startsWith('slot-') && f.endsWith('.lockdir')) continue;
      const m = f.match(pattern);
      if (m) top = Math.max(top, Number(m[1]));
    }
  }
  return top + 1;
}

// Single canonical lock root fixed under <repoRoot>/docs/evals/.slot-locks regardless of --out-dir so concurrent runs serialize.
export function canonicalSlotLockRoot(repoRoot = KIT) {
  return path.join(path.resolve(repoRoot), 'docs', 'evals', '.slot-locks');
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return Boolean(e && e.code === 'EPERM');
  }
}

/**
 * Acquires an atomic NTFS/POSIX slot reservation lockdir at <lockRoot>/slot-<label>-<n>.lockdir.
 * On EEXIST, reclaims ONLY when owner PID is dead and lock age >= staleMs; otherwise bumps n.
 */
export function acquireSlotLock({
  label,
  dirs,
  lockRoot = canonicalSlotLockRoot(KIT),
  nowMs = Date.now(),
  staleMs = SLOT_LOCK_STALE_MS,
  maxAttempts = SLOT_LOCK_MAX_ATTEMPTS,
  pidAlive = isPidAlive,
} = {}) {
  let n = nextNumber(label, dirs);
  fs.mkdirSync(lockRoot, { recursive: true });
  const token = `${process.pid}-${randomBytes(4).toString('hex')}`;
  let reclaimedStale = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const lockDir = path.join(lockRoot, `slot-${label}-${n}.lockdir`);
    const ownerPath = path.join(lockDir, 'owner.json');
    try {
      fs.mkdirSync(lockDir, { recursive: false });
      fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, token, label, n, atMs: nowMs }), 'utf8');
      return {
        ok: true,
        code: null,
        n,
        lockDir,
        ownerPath,
        token,
        reclaimedStale,
        release() {
          try {
            const cur = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
            if (cur && cur.pid === process.pid && cur.token === token) {
              fs.rmSync(lockDir, { recursive: true, force: true });
            }
          } catch {
            // Already removed or never readable.
          }
        },
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
      } catch {
        // Race while peer writes owner.json.
      }
      if (holder && !pidAlive(holder.pid) && Number.isFinite(holder.atMs) && (nowMs - holder.atMs) >= staleMs) {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
          reclaimedStale = true;
          continue;
        } catch {
          // Raced with another cleaner; bump n below.
        }
      }
      n += 1;
    }
  }
  return { ok: false, code: 'SLOT_LOCK_EXHAUSTED', n: null, lockDir: null, ownerPath: null, token: null, reclaimedStale, release() {} };
}

/**
 * Fail-closed pre-spawn overwrite refusal: refuses to start if any scanned dir already holds <armName> or <armName>.*.
 */
export function checkPreSpawnOverwrite(armNames, dirs) {
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      // Folder absent: nothing to collide with.
    }
    for (const armName of armNames) {
      const prefixDot = `${armName}.`;
      const hit = entries.find((e) => e === armName || e.startsWith(prefixDot));
      if (hit) {
        return { ok: false, code: 'OVERWRITE_REFUSED', hit: path.join(dir, hit) };
      }
    }
  }
  return { ok: true, code: null, hit: null };
}

/** Conservative aggregate USD estimate across all spawned arms ($0.11/call * scenarios * arms). */
export function estimateMultiArmSpendUsd(armCount, scenariosPerArm = ARMS_SCENARIOS_ESTIMATE) {
  const arms = Number(armCount);
  const scenarios = Number(scenariosPerArm);
  if (!Number.isFinite(arms) || arms < 0 || !Number.isFinite(scenarios) || scenarios < 0) return Infinity;
  return Number((arms * scenarios * ARMS_PER_CALL_USD).toFixed(4));
}

/**
 * Multi-arm pre-spawn spend-cap guard against kit.config.json providerSpendCaps.
 */
export function checkMultiArmSpendCap({
  provider,
  armCount,
  scenariosPerArm = ARMS_SCENARIOS_ESTIMATE,
  dailySpentUsd = null,
  spendPath = undefined,
  kitDir = KIT,
  config = null,
  strictConfig = true,
} = {}) {
  const spent = dailySpentUsd !== null && dailySpentUsd !== undefined
    ? dailySpentUsd
    : readTodayProviderSpendUsd(provider, spendPath ? { spendPath } : undefined);
  const plannedRunUsd = estimateMultiArmSpendUsd(armCount, scenariosPerArm);
  return evaluateProviderSpendCap({
    provider,
    dailySpentUsd: spent,
    plannedRunUsd,
    kitDir,
    config,
    strictConfig,
  });
}

/**
 * Confine --bare to the explicit --no-kit control arm (bare-for-no-kit-only):
 * kit arms need their user-layer hooks, skills and settings.json loaded.
 */
export function bareAllowedForArm(arm) {
  if (arm === '--no-kit') return true;
  return Boolean(arm && typeof arm === 'object' && arm.noKit === true);
}

/**
 * Build child environment for a recall arm without mutating input env:
 * scrubs ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN on kit arms unless billing
 * opt-in is set, and pins 5m cache TTL, MCP tasks off, 30000 output cap, and CodeMode off.
 */
export function recallArmEnv(env, arm) {
  const out = { ...(env || {}) };
  if (!bareAllowedForArm(arm) && out.KIT_ALLOW_API_KEY_BILLING !== '1') {
    delete out.ANTHROPIC_API_KEY;
    delete out.ANTHROPIC_AUTH_TOKEN;
  }
  out.CLAUDE_CODE_PROMPT_CACHE_TTL = '5m';
  out.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL = '5m';
  out.CLAUDE_CODE_DISABLE_MCP_TASKS = '1';
  out.BASH_MAX_OUTPUT_LENGTH = '30000';
  out.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE = '0';
  return out;
}

/**
 * The host's gh login folder, in the order gh reads it: the Windows %APPDATA%\GitHub CLI folder, or $XDG_CONFIG_HOME/gh, or
 * $HOME/.config/gh. Never reads the disk.
 *
 * Args:
 *     env: the host environment
 *     platform: the platform name (process.platform)
 *
 * Returns:
 *     the folder, or null when the environment names no home to derive it from
 */
export function hostGhConfigDir(env = process.env, platform = process.platform) {
  const pick = (v) => (typeof v === 'string' && v.trim() !== '' ? v : null);
  if (platform === 'win32') {
    const appData = pick(env?.APPDATA);
    return appData ? path.win32.join(appData, 'GitHub CLI') : null;
  }
  const xdg = pick(env?.XDG_CONFIG_HOME);
  if (xdg) return path.posix.join(xdg, 'gh');
  const home = pick(env?.HOME);
  return home ? path.posix.join(home, '.config', 'gh') : null;
}

/**
 * Intake #189 prep: the whole environment of one arm's runner child, from the vendor's facts alone, never changing its input.
 * recallArmEnvForProvider builds the arm's login folder, key and federated scrub; this adds the runner's own settings:
 * the gate provider, the cues switch, and, for a vendor whose arm folder is its whole home, the runner's true home (so
 * os.homedir() stays on the owner) with the arm folder named in the vendor's isolatedHomeEnv. The host's gh folder is handed
 * on as KIT_GH_CONFIG_DIR (never GH_CONFIG_DIR); an unknown provider throws.
 *
 * Args:
 *     provider: a VENDOR_LOGIN key
 *     opts: { hostEnv, configDir, cuesOff, platform }
 *
 * Returns:
 *     { env, stripped, loginFile, configEnv }
 */
export function buildArmChildEnv(provider, { hostEnv = process.env, configDir, cuesOff = false, platform = process.platform } = {}) {
  const vendor = vendorOf(provider);
  const arm = recallArmEnvForProvider(provider, hostEnv, { configDir });
  const env = { ...arm.env, KIT_GATE_PROVIDER: provider, ...(cuesOff ? { KIT_RULE_CUES: 'off' } : {}) };
  if (vendor.isolateHome) {
    // The Node runner's os.homedir() stays on the true owner home (checkGateHome and the spend ledger read it); the isolated
    // arm folder rides in the vendor's own variable, and recall.mjs/recall-behave.mjs set USERPROFILE/HOME on the CLI spawns.
    if (vendor.isolatedHomeEnv) env[vendor.isolatedHomeEnv] = configDir;
    for (const k of ['USERPROFILE', 'HOME']) {
      if (hostEnv?.[k]) env[k] = hostEnv[k];
      else delete env[k];
    }
  }
  // The gh folder: the host's own choice first, else (an isolated home hides it) the platform default.
  const gh = [hostEnv?.KIT_GH_CONFIG_DIR, hostEnv?.GH_CONFIG_DIR].find((v) => typeof v === 'string' && v.trim() !== '') ?? (vendor.isolateHome ? hostGhConfigDir(hostEnv, platform) : null);
  if (gh) env.KIT_GH_CONFIG_DIR = gh;
  return { env, stripped: arm.stripped, loginFile: arm.loginFile, configEnv: arm.configEnv };
}

/**
 * The 2nd-sweep owner check for a live run, read on the host's own env before anything is refreshed or spawned.
 *
 * Why the host env: buildArmChildEnv strips ANTIGRAVITY_* from every arm child, so recall.mjs inside an arm can no longer
 * see that an Antigravity agent started the run. Forwarding --second-sweep without this check would let that agent past
 * recall.mjs's SECOND_SWEEP_LOCK (NG #308). A real terminal and no agent marker are both required, and each alone fails.
 *
 * Args:
 *     isTTY: true only when stdin and stdout are both a terminal
 *     env: the host environment, never the scrubbed arm env
 *
 * Returns:
 *     { ok, code, detail }: code is SECOND_SWEEP_LOCK when not ok, else null
 */
export function checkSecondSweepOwner({ isTTY = false, env } = {}) {
  const agent = agentMarkerIn(env);
  if (agent) return { ok: false, code: 'SECOND_SWEEP_LOCK', detail: `a 2nd sweep never runs in an agent session (${agent} is set): the owner runs it at their own terminal` };
  if (isTTY !== true) return { ok: false, code: 'SECOND_SWEEP_LOCK', detail: 'a 2nd sweep needs the owner at a local terminal' };
  return { ok: true, code: null, detail: 'owner local terminal' };
}

/**
 * The argv one arm's recall script gets. --second-sweep rides to the candidate and cues-off arms, and as a compatibility
 * shim to arm.isBase ONLY after host-TTY checkSecondSweepOwner() passes (secondSweepOwnerApproved === true), because frozen
 * past releases run immutable recall.mjs where kit === KIT classifies base as cand and trips SECOND_SWEEP_LOCK.
 * The control arm (--no-kit) never receives --second-sweep.
 */
export function armChildArgs(arm) {
  const childArgs = [arm.script, arm.name, ...(arm.noKit ? ['--no-kit'] : [arm.kit])];
  if (arm.outDir) childArgs.push('--out-dir', arm.outDir);
  if (arm.concurrency) childArgs.push('--concurrency', String(arm.concurrency));
  if (arm.secondSweep && !arm.noKit && (!arm.isBase || arm.secondSweepOwnerApproved === true)) childArgs.push('--second-sweep');
  return childArgs;
}

function startArm(arm) {
  // Every vendor's arm, anthropic included, is built by buildArmChildEnv (recallArmEnvForProvider underneath): the anthropic
  // arm keeps recallArmEnv's pins and its own folder, and loses every other vendor's key, home and federated sign-in.
  const { env } = buildArmChildEnv(arm.provider, { hostEnv: process.env, configDir: arm.configDir, cuesOff: arm.cuesOff });
  const childArgs = armChildArgs(arm);
  const child = spawn(process.execPath, childArgs, {
    cwd: SAFE_CWD,
    windowsHide: true,
    stdio: 'inherit',
    env,
  });
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  const proc = {
    name: arm.name,
    done,
    stopped: false,
    exited: false,
    stop() {
      if (proc.exited) return;
      proc.stopped = true;
      child.kill();
    },
  };
  child.on('error', () => { proc.exited = true; settle({ code: 1, signal: null }); });
  child.on('exit', (code, signal) => { proc.exited = true; settle({ code, signal }); });
  return proc;
}

// Both arms start at once. A failed arm stops the other, and each arm prints its own exit line.
async function runArms(arms) {
  const procs = arms.map(startArm);
  const codes = await Promise.all(procs.map(async (p) => {
    const e = await p.done;
    if (e.code !== 0) for (const q of procs) if (q !== p) q.stop();
    const what = e.code !== null ? String(e.code) : `signal ${e.signal}`;
    const text = p.stopped && e.code !== 0 ? `stopped after the other arm failed (${what})` : what;
    console.log(`arm ${p.name}: exit ${text}`);
    return e.code;
  }));
  return codes.every((c) => c === 0) ? EXIT_OK : EXIT_FAILED;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (!args) {
    console.error(USAGE);
    return EXIT_USAGE;
  }
  if (args.login) {
    const res = runAgyProbeLogin({ probeDir: args.probe, provider: args.provider, env: process.env });
    if (!res.ok) {
      console.error(`arms: --login failed (${res.code}): ${res.error}`);
      return res.exitCode;
    }
    console.log(`arms: signed in and verified isolated google probe at ${shown(res.probeDir)} (${res.authFiles.length} sign-in file${res.authFiles.length === 1 ? '' : 's'})`);
    return EXIT_OK;
  }
  if (args.preflightOnly) {
    // #224-C2: a preflight runs before the owner check on purpose: it starts no model and spends nothing, so an agent or a
    // pipe may run it. The flag is only noted, on stderr, so a wrapper reading stdout sees nothing new.
    if (args.secondSweep) console.error('arms: secondSweep=true (requires Owner local TTY on live run)');
    // #215 Track B: the release's own recall.mjs is old and has no --preflight-only, so both candidate and base arms are checked
    // by THIS kit's recall.mjs (base with --kit <release>). Nothing is refreshed, sampled, spawned for a model or written.
    const candScript = recallScript(KIT);
    if (!fs.existsSync(candScript)) { console.error(`arms: no recall script at ${shown(candScript)}`); return EXIT_USAGE; }
    let preProvider = args.provider;
    if (args.autoDefault && !argv.includes('--provider')) {
      const cr = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: KIT, encoding: 'utf8' });
      const common = cr.status === 0 && (cr.stdout || '').trim() ? path.resolve(KIT, cr.stdout.trim()) : null;
      const auto = resolveAutoDefaultSeat({
        baseRef: 'HEAD',
        cwd: KIT,
        env: process.env,
        soakPassed: false,
        rollbackPath: common ? path.join(common, ROLLBACK_LATCH_FILE) : null,
        licenceRollbackPath: common ? path.join(common, RECALL_LICENCE_ROLLBACK_FILE) : null,
      });
      if (auto.hookFault) { console.error(`arms: ${auto.error}`); return 2; }
      if (auto.ok) preProvider = auto.seat.provider;
    }
    const probeFault = probeLoginFault(args.probe, preProvider);
    if (probeFault) { console.error(`arms: ${probeFault}`); return EXIT_PREFLIGHT; }
    const childEnv = { ...process.env, ...(preProvider ? { KIT_GATE_PROVIDER: preProvider } : {}) };
    const runs = [[], ['--kit', args.release], ...(args.noKit ? [['--no-kit']] : [])];
    let worst = EXIT_OK;
    for (const tail of runs) {
      const r = spawnSync(process.execPath, [candScript, args.label, '--preflight-only', ...tail], { encoding: 'utf8', timeout: 60000, windowsHide: true, env: childEnv });
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      const code = Number.isInteger(r.status) ? r.status : 1;
      if (code > worst) worst = code;
    }
    return worst;
  }
  let secondSweepOwnerApproved = false;
  if (args.secondSweep) {
    // #224-C2 / NG #308: the owner check reads the unscrubbed host env, before autoDefault, the pre-refresh or any spawn.
    const owner = checkSecondSweepOwner({ isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY), env: process.env });
    if (!owner.ok) {
      console.error(`arms: ${owner.code}: ${owner.detail}`);
      return EXIT_FAILED;
    }
    secondSweepOwnerApproved = true;
  }
  let provider = args.provider;
  if (args.autoDefault && !argv.includes('--provider')) {
    // R2-F3: both git-common latches are read here too; a linked or non-file latch is a hook fault (exit 2).
    const cr = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: KIT, encoding: 'utf8' });
    const common = cr.status === 0 && (cr.stdout || '').trim() ? path.resolve(KIT, cr.stdout.trim()) : null;
    const auto = resolveAutoDefaultSeat({
      baseRef: 'HEAD',
      cwd: KIT,
      env: process.env,
      soakPassed: false,
      rollbackPath: common ? path.join(common, ROLLBACK_LATCH_FILE) : null,
      licenceRollbackPath: common ? path.join(common, RECALL_LICENCE_ROLLBACK_FILE) : null,
    });
    if (auto.hookFault) {
      console.error(`arms: ${auto.error}`);
      return 2;
    }
    if (auto.ok) provider = auto.seat.provider;
  }
  const fault = probeLoginFault(args.probe, provider);
  if (fault) {
    if (provider === 'google') {
      console.error(`arms: ${fault}`);
    } else {
      const how = provider === 'anthropic'
        ? LOGIN_STEP
        : `sign in to the ${provider} CLI with ${VENDOR_LOGIN[provider].configEnv} set to`;
      console.error(`arms: ${fault}: ${how} ${shown(args.probe)}`);
    }
    return EXIT_FAILED;
  }
  // Intake #150 P1: run single-flight .credentials.lock pre-refresh BEFORE copying per-arm credentials.
  if (!process.env.NODE_TEST_CONTEXT || process.env.KIT_FORCE_PRE_REFRESH === '1') {
    const preflightEnv = provider === 'google'
      ? recallArmEnvForProvider(provider, process.env, { configDir: args.probe }).env
      : process.env;
    const refreshed = await singleFlightRefreshCredentials(args.probe, { provider, env: preflightEnv });
    if (!refreshed.ok) {
      console.error(`arms: pre-refresh failed (${refreshed.code || 'FAULT'}): ${refreshed.error}`);
      return refreshed.exitCode || EXIT_PREFLIGHT;
    }
  }
  const loginFile = VENDOR_LOGIN[provider].loginFile;
  const candScript = recallScript(KIT);
  const baseScript = recallScript(args.release);
  for (const script of [candScript, baseScript]) {
    if (!fs.existsSync(script)) {
      console.error(`arms: no recall script at ${shown(script)}`);
      return EXIT_USAGE;
    }
  }
  let samples;
  try {
    samples = await readSamples();
  } catch (e) {
    console.error(`arms: ${e.message}`);
    return EXIT_USAGE;
  }
  const held = holdLines(samples);
  if (held.length) {
    console.error(`arms: held, no arm started: ${held.join('; ')}`);
    console.error(`arms: run it again once the build's lanes have stopped: node ${shown(path.join(KIT, 'scripts', 'recall-arms.mjs'))} ${args.label} --release ${shown(args.release)} --probe ${shown(args.probe)}`);
    return EXIT_HELD;
  }
  const armCount = 2 + (args.noKit ? 1 : 0) + (args.cuesOff ? 1 : 0);
  const spendCheck = checkMultiArmSpendCap({ provider, armCount, kitDir: KIT, strictConfig: true });
  if (!spendCheck.ok) {
    console.error(`arms: ${spendCheck.code}: ${spendCheck.detail}`);
    return EXIT_PREFLIGHT;
  }
  const dirs = scanDirsForArms({ outDir: args.outDir, envRuns: process.env.KIT_RECALL_RUNS || null, kitDir: KIT, releaseDir: args.release });
  const slotLock = acquireSlotLock({ label: args.label, dirs, lockRoot: canonicalSlotLockRoot(KIT) });
  if (!slotLock.ok) {
    console.error(`arms: ${slotLock.code}: could not acquire slot lock for label ${args.label}`);
    return EXIT_PREFLIGHT;
  }
  const n = slotLock.n;
  let root = null;
  try {
    const sharedOpts = { provider, outDir: args.outDir, concurrency: args.concurrency };
    // #224-C2 + U11: candidate, cues-off, and frozen-release base (shim only after host-TTY checkSecondSweepOwner()) carry --second-sweep; control never does.
    const arms = [
      { name: `cand-${args.label}-${n}`, script: candScript, kit: KIT, configDir: null, secondSweep: secondSweepOwnerApproved, ...sharedOpts },
      { name: `base-${args.label}-${n}`, script: baseScript, kit: args.release, configDir: null, isBase: true, secondSweep: secondSweepOwnerApproved, secondSweepOwnerApproved, ...sharedOpts },
    ];
    if (args.noKit) {
      arms.push({ name: `control-${args.label}-${n}`, script: candScript, kit: null, noKit: true, configDir: null, ...sharedOpts });
    }
    if (args.cuesOff) {
      arms.push({ name: `cuesoff-${args.label}-${n}`, script: candScript, kit: KIT, cuesOff: true, configDir: null, secondSweep: secondSweepOwnerApproved, ...sharedOpts });
    }
    const overwrite = checkPreSpawnOverwrite(arms.map((a) => a.name), dirs);
    if (!overwrite.ok) {
      console.error(`arms: ${overwrite.code}: existing run output at ${shown(overwrite.hit)}`);
      return EXIT_PREFLIGHT;
    }
    const kitProbes = path.join(os.homedir(), 'kit-probes');
    fs.mkdirSync(kitProbes, { recursive: true });
    // A random name and an exclusive mkdir (only kit-temp.cjs calls mkdtemp); the arms' folders sit under kit-probes.
    root = path.join(kitProbes, `arms-${randomBytes(6).toString('hex')}`);
    fs.mkdirSync(root, { mode: 0o700 });
    for (const arm of arms) {
      const sub = arm.noKit ? 'control' : arm.cuesOff ? 'cuesoff' : arm.isBase ? 'base' : 'cand';
      arm.configDir = path.join(root, sub);
    }
    for (const arm of arms) {
      if (arm.noKit) {
        // Intake #133 M4: control arm uses cleanControlConfig and skips user-layer install.
        cleanControlConfig(arm.configDir);
        if (loginFile) fs.copyFileSync(path.join(args.probe, loginFile), path.join(arm.configDir, loginFile));
        else if (provider === 'google') seedAgyAuthFiles(args.probe, arm.configDir);
        continue;
      }
      fs.mkdirSync(arm.configDir, { mode: 0o700 });
      if (loginFile) fs.copyFileSync(path.join(args.probe, loginFile), path.join(arm.configDir, loginFile));
      else if (provider === 'google') seedAgyAuthFiles(args.probe, arm.configDir);
      // The arm's user layer comes from its own kit, stamped as the CLI stamps it (a release, or an unreleased build in
      // this throwaway folder), so recall.mjs's checkUserLayer accepts it: a stamp with no release flag is refused.
      const rel = releaseState(arm.kit);
      install({ kit: arm.kit, home: arm.configDir, target: 'user', release: { release: !rel.problems.length, describe: rel.describe, dirty: rel.dirty, tree: rel.tree } });
    }
    return await runArms(arms);
  } finally {
    if (root) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch (e) {
        console.error(`arms: the arm folders stay (${e.code || e.message}): ${shown(root)}`);
      }
    }
    slotLock.release();
  }
}

// Only a run of this file starts the arms: an import of its exports starts nothing.
if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => { console.error(`arms: ${e.message}`); process.exitCode = EXIT_FAILED; },
  );
}
