// Intake #189 provider socket (v2.6.0 U1): ONE zero-dependency table that holds everything the kit knows about a model
// vendor's CLI, so adding a vendor is one entry and a dropped field is a loud fault, never a silent fall back.
// Pure Node (node:* only), pure ASCII, no spawn and no network. The old piping (recall.mjs PROVIDER_ADAPTERS,
// recall-arms.mjs VENDOR_LOGIN/OWN_KEY_VARS, recall-behave.mjs roSandboxFlags/normalizeVendorCall, the agy session line)
// stays authoritative: nothing here is wired in, and readyToRemoveOldPiping stays false until live gates G8/G9/G10 pass.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(HERE, '..', '..');

/** The 16 fields every socket must carry, in contract order. */
export const SOCKET_FIELDS = Object.freeze([
	'id', 'cliBin', 'configEnv', 'loginFile', 'refreshOf', 'keyVars', 'ownScrub', 'isolateHome',
	'promptCacheEnv', 'armPins', 'roFlagsAsk', 'roFlagsBehave', 'roSettingsSpec', 'streamKind', 'toolAliases', 'sessionLine',
]);

export const STREAM_KINDS = Object.freeze(['claude-stream-json', 'agy-stream-json', 'codex-json', 'grok-stream-json', 'text']);

// A name ending in * is a prefix; any other entry is an exact name. Windows reads a variable in any case, so both fold to upper.
const FEDERATED_VARS = Object.freeze([
	'ANTHROPIC_IDENTITY_TOKEN_FILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GENAI_USE_VERTEXAI',
	'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GCLOUD_PROJECT', 'OPENAI_OIDC_EXCHANGE_URL', 'XAI_OIDC_EXCHANGE_URL',
	'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL',
]);
// The host's gh login folder belongs to the runner's own gh spawn, never to a model session (NG-C of intake #184).
const GH_VARS = Object.freeze(['GH_CONFIG_DIR', 'KIT_GH_CONFIG_DIR']);
const ISOLATED_HOME_KEYS = Object.freeze(['USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'APPDATA']);
const PROTECTED_HOME_ENVS = new Set(['USERPROFILE', 'HOME']);
const BILLING_OPT_IN = 'KIT_ALLOW_API_KEY_BILLING';

// Tool names every vendor's parser folds to the kit's canonical shapes (the live normalizeVendorCall table).
const ASK_NAMES = Object.freeze(['ask_question', 'ask_user_question', 'request_user_input', 'askuserquestion']);
const BASE_ALIASES = Object.freeze({
	read_file: 'Read', view_file: 'Read', read: 'Read',
	grep_search: 'Grep', search_file_content: 'Grep', search_files: 'Grep', grep: 'Grep',
	glob: 'Glob', find_by_name: 'Glob', find_files: 'Glob', list_dir: 'Glob',
	run_shell_command: 'Bash', run_shell: 'Bash', run_command: 'Bash', shell: 'Bash', bash: 'Bash', exec: 'Bash',
	edit_file: 'Edit', write_file: 'Edit', write_to_file: 'Edit', create_file: 'Edit', replace: 'Edit', replace_file_content: 'Edit', apply_patch: 'Edit', edit: 'Edit', write: 'Edit',
	activate_skill: 'Skill', load_skill: 'Skill', skill: 'Skill',
	...Object.fromEntries(ASK_NAMES.map((n) => [n, 'AskUserQuestion'])),
});
const aliases = () => Object.freeze({ ...BASE_ALIASES });

const frozen = (o) => Object.freeze(o);

const AGY_RO_SPEC = frozen({
	maxBytes: 4096,
	topKeys: frozen(['agentMode', 'permissions']),
	permKeys: frozen(['deny', 'allow']),
	allow: frozen(['read_file(*)']),
	deny: frozen(['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']),
	agentMode: '',
	bannedText: frozen(['--dangerously-skip-permissions']),
	file: path.join(KIT_ROOT, 'scripts', 'agy-ro-settings.json'),
});

export const PROVIDER_SOCKETS = frozen({
	anthropic: frozen({
		id: 'anthropic',
		cliBin: 'claude',
		configEnv: 'CLAUDE_CONFIG_DIR',
		loginFile: '.credentials.json',
		refreshOf: (j) => j?.claudeAiOauth?.refreshToken,
		keyVars: frozen(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']),
		ownScrub: frozen(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'KIT_CLAUDE_HOME']),
		isolateHome: false,
		promptCacheEnv: frozen({ CLAUDE_CODE_PROMPT_CACHE_TTL: '5m', CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' }),
		armPins: true,
		roFlagsAsk: frozen(['--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'Edit,Write,Bash,PowerShell,WebFetch,WebSearch,Agent']),
		roFlagsBehave: frozen(['--permission-mode', 'default', '--allowedTools', 'Read,Grep,Glob,Skill', '--disallowedTools', 'WebFetch,WebSearch,Agent']),
		roSettingsSpec: null,
		streamKind: 'claude-stream-json',
		toolAliases: aliases(),
		sessionLine: 'kit-tools',
	}),
	google: frozen({
		id: 'google',
		cliBin: 'agy',
		configEnv: null,
		loginFile: null,
		refreshOf: null,
		keyVars: frozen(['GEMINI_API_KEY', 'GOOGLE_API_KEY']),
		ownScrub: frozen(['GEMINI_HOME', 'GEMINI_CLI_HOME', 'KIT_AGY_HOME', 'ANTIGRAVITY_*', 'AGY_*', 'CLOUDSDK_*']),
		isolateHome: true,
		promptCacheEnv: frozen({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
		armPins: false,
		roFlagsAsk: frozen(['--sandbox', '--settings', AGY_RO_SPEC.file]),
		roFlagsBehave: frozen(['--sandbox', '--settings', AGY_RO_SPEC.file]),
		roSettingsSpec: AGY_RO_SPEC,
		streamKind: 'agy-stream-json',
		toolAliases: aliases(),
		sessionLine: 'kit-tools',
	}),
	openai: frozen({
		id: 'openai',
		cliBin: 'codex',
		configEnv: 'CODEX_HOME',
		loginFile: 'auth.json',
		refreshOf: (j) => j?.tokens?.refresh_token,
		keyVars: frozen(['OPENAI_API_KEY']),
		ownScrub: frozen(['CODEX_HOME']),
		isolateHome: false,
		promptCacheEnv: frozen({}),
		armPins: false,
		roFlagsAsk: frozen(['--sandbox', 'read-only']),
		roFlagsBehave: frozen(['--sandbox', 'read-only']),
		roSettingsSpec: null,
		streamKind: 'codex-json',
		toolAliases: aliases(),
		sessionLine: 'kit-tools',
	}),
	xai: frozen({
		id: 'xai',
		cliBin: 'grok',
		configEnv: 'XAI_CONFIG_DIR',
		loginFile: 'auth.json',
		refreshOf: (j) => j?.refresh_token ?? j?.refreshToken,
		keyVars: frozen(['XAI_API_KEY']),
		ownScrub: frozen(['XAI_CONFIG_DIR']),
		isolateHome: false,
		promptCacheEnv: frozen({}),
		armPins: false,
		roFlagsAsk: frozen(['--approval-mode', 'deny-writes']),
		roFlagsBehave: frozen(['--approval-mode', 'deny-writes']),
		roSettingsSpec: null,
		streamKind: 'grok-stream-json',
		toolAliases: aliases(),
		sessionLine: 'kit-tools',
	}),
	// Ollama has no read-only sandbox flag the kit has proven (G8 is pending): empty flag lists are the honest value, and
	// the live smoke gate must show the sandbox contract before any seat runs through it.
	ollama: frozen({
		id: 'ollama',
		cliBin: 'ollama',
		configEnv: null,
		loginFile: null,
		refreshOf: null,
		keyVars: frozen(['OLLAMA_API_KEY']),
		ownScrub: frozen(['OLLAMA_HOST']),
		isolateHome: false,
		promptCacheEnv: frozen({}),
		armPins: false,
		roFlagsAsk: frozen([]),
		roFlagsBehave: frozen([]),
		roSettingsSpec: null,
		streamKind: 'text',
		toolAliases: aliases(),
		sessionLine: 'kit-tools',
	}),
});

/** The pre-cutover proof gates (intake #189 section 4). Old piping may be removed only when G8, G9 and G10 all pass. */
export const CUTOVER_GATES = frozen({
	G1: 'pass', G2: 'pass', G3: 'pass', G4: 'pass', G5: 'pass', G6: 'pass', G7: 'pass',
	G8: 'pending', G9: 'pending', G10: 'pending',
});
export const readyToRemoveOldPiping = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8', 'G9', 'G10'].every((g) => CUTOVER_GATES[g] === 'pass');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStrArr = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.length > 0);
const nullOrStr = (v) => v === null || (typeof v === 'string' && v.length > 0);

/**
 * Checks a socket table against the 16-field contract. A typo'd VALUE that keeps the shape escapes this check by design;
 * the tests own a canary list for that.
 *
 * Args:
 *     table: { <id>: socket } (default PROVIDER_SOCKETS)
 *
 * Returns:
 *     an array of error strings, empty when the table holds the contract
 */
export function validateSocketTable(table = PROVIDER_SOCKETS) {
	const errors = [];
	if (!isObj(table) || Object.keys(table).length === 0) return ['socket table is not a non-empty object'];
	for (const [key, s] of Object.entries(table)) {
		if (!isObj(s)) { errors.push(`${key}: socket is not an object`); continue; }
		for (const f of SOCKET_FIELDS) if (!Object.hasOwn(s, f)) errors.push(`${key}: missing field ${f}`);
		for (const f of Object.keys(s)) if (!SOCKET_FIELDS.includes(f)) errors.push(`${key}: unknown field ${f}`);
		if (s.id !== key) errors.push(`${key}: id ${JSON.stringify(s.id)} does not match its key`);
		if (typeof s.cliBin !== 'string' || !/^[\w.-]+$/.test(s.cliBin)) errors.push(`${key}: cliBin must be a plain command name`);
		if (!nullOrStr(s.configEnv)) errors.push(`${key}: configEnv must be null or a name`);
		if (!nullOrStr(s.loginFile)) errors.push(`${key}: loginFile must be null or a name`);
		if (!(s.refreshOf === null || typeof s.refreshOf === 'function')) errors.push(`${key}: refreshOf must be null or a function`);
		if ((s.loginFile === null) !== (s.refreshOf === null)) errors.push(`${key}: loginFile and refreshOf are both set or both null`);
		if (!isStrArr(s.keyVars) || s.keyVars.some((k) => k !== k.toUpperCase())) errors.push(`${key}: keyVars must be upper-case names`);
		if (!isStrArr(s.ownScrub)) errors.push(`${key}: ownScrub must be a list of names`);
		if (typeof s.isolateHome !== 'boolean') errors.push(`${key}: isolateHome must be a boolean`);
		if (!isObj(s.promptCacheEnv) || Object.values(s.promptCacheEnv).some((v) => typeof v !== 'string')) errors.push(`${key}: promptCacheEnv must map names to strings`);
		if (typeof s.armPins !== 'boolean') errors.push(`${key}: armPins must be a boolean`);
		if (!Array.isArray(s.roFlagsAsk) || s.roFlagsAsk.some((v) => typeof v !== 'string')) errors.push(`${key}: roFlagsAsk must be a list of strings`);
		if (!Array.isArray(s.roFlagsBehave) || s.roFlagsBehave.some((v) => typeof v !== 'string')) errors.push(`${key}: roFlagsBehave must be a list of strings`);
		if (!(s.roSettingsSpec === null || isObj(s.roSettingsSpec))) errors.push(`${key}: roSettingsSpec must be null or an object`);
		if (!STREAM_KINDS.includes(s.streamKind)) errors.push(`${key}: streamKind must be one of ${STREAM_KINDS.join(', ')}`);
		if (!isObj(s.toolAliases) || !Object.values(s.toolAliases).includes('AskUserQuestion') || !Object.hasOwn(s.toolAliases, 'ask_question')) errors.push(`${key}: toolAliases must map ask_question to AskUserQuestion`);
		if (s.sessionLine !== 'kit-tools') errors.push(`${key}: sessionLine must be kit-tools`);
	}
	return errors;
}

function socketOf(provider, table = PROVIDER_SOCKETS) {
	if (typeof provider !== 'string' || !Object.hasOwn(table, provider)) {
		throw new Error(`provider-socket: provider ${JSON.stringify(String(provider).slice(0, 40))} is not one of ${Object.keys(table).join(', ')}`);
	}
	return table[provider];
}

const posixOf = (p) => String(p).replace(/\\/g, '/');

/**
 * The SessionStart tool-path line. Pure; '' (0 B) with noKit or an empty provider; an unknown provider is a loud fault.
 * Never a "~" shorthand: a "~" folder is expanded first.
 *
 * Args:
 *     provider: a socket id
 *     opts: { toolsDir, claudeHome, homeDir, noKit, table }
 *
 * Returns:
 *     a pure ASCII line, or ''
 */
export function buildSessionStartLine(provider, opts = {}) {
	if (opts && opts.noKit) return '';
	const prov = typeof provider === 'string' ? provider.trim() : '';
	if (!prov) return '';
	socketOf(prov, (opts && opts.table) || PROVIDER_SOCKETS);
	const rawDir = String((opts && (opts.toolsDir || opts.claudeHome)) || path.resolve(HERE, '..'));
	const expanded = /^~(?:[\\/]|$)/.test(rawDir) ? path.join((opts && opts.homeDir) || '', rawDir.slice(1)) : rawDir;
	const base = posixOf(path.resolve(expanded)).replace(/\/+$/, '');
	return `Kit tools this session: sweep approval node ${base}/skills/pre-pr-sweep/approve.mjs; merge gate node ${base}/kit-tools/merge-gate.mjs. Run these copies, not another Claude folder's.`;
}

function dropper(names) {
	const exact = new Set();
	const prefixes = [];
	for (const n of names) {
		const up = String(n).toUpperCase();
		if (up.endsWith('*')) prefixes.push(up.slice(0, -1));
		else exact.add(up);
	}
	return (key) => {
		const up = key.toUpperCase();
		return exact.has(up) || prefixes.some((p) => up.startsWith(p));
	};
}

/**
 * One provider's child environment, never changing the input. Every foreign vendor's API key goes (any spelling), the
 * provider's own keys go unless the owner's billing opt-in is on, every other vendor's login and config folder goes,
 * federation and the host gh folder go, then the provider's own cache env and config folder are set.
 *
 * Args:
 *     provider: a socket id (unknown is a loud fault)
 *     opts: { hostEnv, configDir, billing, table }
 *
 * Returns:
 *     { env, stripped, auth }
 */
export function buildProviderChildEnv(provider, { hostEnv = process.env, configDir, billing, table = PROVIDER_SOCKETS } = {}) {
	const socket = socketOf(provider, table);
	const env = { ...(hostEnv || {}) };
	const optIn = billing === undefined ? env[BILLING_OPT_IN] === '1' : billing === true || billing === '1';
	const dropNames = [...FEDERATED_VARS, ...GH_VARS];
	for (const s of Object.values(table)) {
		const own = s.id === socket.id;
		// A seat keeps its own login pins; another vendor's go, and an isolated-home vendor's go even from its own seat.
		if (!own || s.isolateHome) dropNames.push(...s.ownScrub);
		// Another vendor's config folder goes; HOME and USERPROFILE are never a vendor's to drop.
		if (!own && s.configEnv && !PROTECTED_HOME_ENVS.has(s.configEnv.toUpperCase())) dropNames.push(s.configEnv);
		if (!own || !optIn) dropNames.push(...s.keyVars);
	}
	const rawForce = Object.entries(env).find(([k]) => k.toUpperCase() === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')?.[1];
	const keepForce = socket.isolateHome && ['1', 'true'].includes(String(rawForce || '').trim().toLowerCase());
	const shouldDrop = dropper(dropNames);
	const stripped = [];
	for (const k of Object.keys(env)) {
		if (shouldDrop(k) || (socket.isolateHome && k.toUpperCase() === 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')) {
			delete env[k];
			stripped.push(k);
		}
	}
	Object.assign(env, socket.promptCacheEnv);
	if (keepForce) env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = 'true';
	if (configDir) {
		if (socket.configEnv) env[socket.configEnv] = configDir;
		if (socket.isolateHome) for (const k of ISOLATED_HOME_KEYS) env[k] = configDir;
	}
	const keptOwn = optIn && socket.keyVars.some((k) => Object.keys(env).some((e) => e.toUpperCase() === k));
	const auth = keptOwn ? 'api-key' : 'oauth';
	return { env, stripped, auth };
}

function fault(why) {
	return { ok: false, exitCode: 2, hookFault: true, error: `read-only settings: ${why}` };
}

/**
 * The read-only settings verdict for a provider, from the file's bytes (the same rules as recall.mjs inspectAgyRoSettings
 * past the filesystem checks). A provider with no settings spec is { ok: true, skipped: true }.
 *
 * Args:
 *     provider: a socket id
 *     input: a Buffer or string, the settings file's content
 *     opts: { table }
 *
 * Returns:
 *     { ok: true, exitCode: 0, hookFault: false } or { ok: false, exitCode: 2, hookFault: true, error }
 */
export function validateRoSettings(provider, input, { table = PROVIDER_SOCKETS } = {}) {
	const spec = socketOf(provider, table).roSettingsSpec;
	if (spec === null) return { ok: true, exitCode: 0, hookFault: false, skipped: true };
	const bytes = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
	if (bytes.length > spec.maxBytes) return fault(`over ${spec.maxBytes} bytes`);
	if (bytes.some((b) => !(b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)))) return fault('not pure ASCII');
	const text = bytes.toString('utf8');
	if (spec.bannedText.some((t) => text.includes(t))) return fault('names a permission bypass flag');
	let doc;
	try { doc = JSON.parse(text); } catch { return fault('not JSON'); }
	if (!isObj(doc)) return fault('not a JSON object');
	const extraTop = Object.keys(doc).filter((k) => !spec.topKeys.includes(k));
	if (extraTop.length > 0) return fault(`unexpected top-level key(s): ${extraTop.join(', ')}`);
	if (doc.agentMode !== spec.agentMode) return fault('agentMode is not empty');
	const perms = doc.permissions;
	if (!isObj(perms)) return fault('no permissions object');
	const extraPerm = Object.keys(perms).filter((k) => !spec.permKeys.includes(k));
	if (extraPerm.length > 0) return fault(`unexpected permissions key(s): ${extraPerm.join(', ')}`);
	if (perms.allow !== undefined && (!Array.isArray(perms.allow) || perms.allow.some((r) => typeof r !== 'string' || !spec.allow.includes(r)))) return fault('permissions.allow contains non-read-only rule');
	if (!Array.isArray(perms.deny) || perms.deny.some((r) => typeof r !== 'string' || !r.trim())) return fault('permissions.deny contains invalid entry');
	if (spec.deny.some((r) => !perms.deny.includes(r))) return fault('a required deny rule is missing');
	return { ok: true, exitCode: 0, hookFault: false };
}

/**
 * validateRoSettings for a file on disk: a link, a non-file, a second hard link or an unreadable file is a fault first.
 *
 * Args:
 *     provider: a socket id
 *     file: the settings file (default: the socket spec's file)
 *
 * Returns:
 *     the validateRoSettings verdict
 */
export function inspectRoSettingsFile(provider, file) {
	const spec = socketOf(provider).roSettingsSpec;
	if (spec === null) return { ok: true, exitCode: 0, hookFault: false, skipped: true };
	const target = file || spec.file;
	let st;
	try { st = fs.lstatSync(target, { bigint: true }); } catch (e) { return fault(`cannot read ${path.basename(String(target))} (${e.code || 'error'})`); }
	if (st.isSymbolicLink() || !st.isFile()) return fault('not a plain file');
	if (st.nlink !== 1n) return fault('more than one link to the file');
	if (Number(st.size) > spec.maxBytes) return fault(`over ${spec.maxBytes} bytes`);
	let bytes;
	try { bytes = fs.readFileSync(target); } catch (e) { return fault(`cannot read (${e.code || 'error'})`); }
	return validateRoSettings(provider, bytes);
}

const first = (inp, keys) => {
	for (const k of keys) if (inp[k] !== undefined && inp[k] !== null) return String(inp[k]);
	return '';
};
const PATH_KEYS = ['file_path', 'filePath', 'path', 'Path', 'target_file', 'targetFile', 'TargetFile', 'absolutePath', 'AbsolutePath'];
const DIR_KEYS = ['path', 'Path', 'directory', 'Directory', 'searchPath', 'search_path', 'SearchPath', 'directoryPath', 'DirectoryPath', 'searchDirectory', 'search_directory', 'SearchDirectory'];
const CMD_KEYS = ['command', 'Command', 'commandLine', 'command_line', 'CommandLine', 'cmd'];

/**
 * One tool call in the kit's canonical shape (Read, Grep, Glob, Bash, Edit, Skill, AskUserQuestion). A name the socket does
 * not alias comes back as it was sent, so a grader still sees it.
 *
 * Args:
 *     provider: a socket id
 *     rawName: the vendor's tool name
 *     rawInput: the vendor's tool input
 *
 * Returns:
 *     { name, input }
 */
export function normalizeToolEvent(provider, rawName, rawInput, { table = PROVIDER_SOCKETS } = {}) {
	const socket = socketOf(provider, table);
	const name = String(rawName || '');
	const inp = isObj(rawInput) ? { ...rawInput } : {};
	const canon = Object.hasOwn(socket.toolAliases, name.toLowerCase()) ? socket.toolAliases[name.toLowerCase()] : null;
	switch (canon) {
		case 'Read': return { name: 'Read', input: { ...inp, file_path: first(inp, PATH_KEYS) } };
		case 'Grep': return { name: 'Grep', input: { ...inp, path: first(inp, DIR_KEYS) } };
		case 'Glob': return { name: 'Glob', input: { ...inp, pattern: first(inp, ['pattern', 'Pattern', 'glob']), path: first(inp, DIR_KEYS) } };
		case 'Bash': return { name: 'Bash', input: { ...inp, command: first(inp, CMD_KEYS) } };
		case 'Edit': return { name: 'Edit', input: { ...inp, file_path: first(inp, PATH_KEYS) } };
		case 'Skill': return { name: 'Skill', input: { ...inp, skill: first(inp, ['skill', 'Skill', 'name', 'Name']) } };
		case 'AskUserQuestion': return { name: 'AskUserQuestion', input: { ...inp } };
		default: return { name, input: inp };
	}
}
