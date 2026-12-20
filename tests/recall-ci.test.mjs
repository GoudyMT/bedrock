// T15 D6 (the owner's locks, 2026-11-12): the recall test may run in CI only as the owner's act, from main, through
// federation with no stored key, and only once the owner has set it up.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// why: guards rule:outward-acts and rule:security-standards: a run spends model tokens, so only the owner starts it;
// a branch cannot edit its way to a token; no key sits in the repo. pin: 1 (GitHub reads these lines)
test('the CI recall job runs only by hand from main, through federation with no stored key', () => {
	const wf = fs.readFileSync(path.resolve('.github/workflows/recall.yml'), 'utf8');
	const on = wf.split('\non:')[1].split('\npermissions:')[0];
	assert.match(on, /^\s+workflow_dispatch:/m);
	assert.doesNotMatch(on, /pull_request|push:|schedule:|workflow_run/, 'a trigger the owner does not press');
	assert.equal((wf.match(/^ {4}if: github\.ref == 'refs\/heads\/main' && vars\.ANTHROPIC_FEDERATION_RULE_ID != ''$/gm) || []).length, 3); // pin: 1
	// The token permission sits on the job alone; the workflow default stays read-only.
	assert.match(wf.split('\njobs:')[0], /permissions:\n {2}contents: read\n/);
	assert.equal((wf.match(/id-token: write/g) || []).length, 3);
	assert.doesNotMatch(wf, /secrets\.|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN/, 'a stored key');
	// Claude Code is pinned, and a branch's name reaches the shell only through env, never into the script text.
	assert.match(wf, /@anthropic-ai\/claude-code@\d+\.\d+\.\d+\b/);
	// With install scripts off, the package's bin is a stub that only errors (the 1.27.0 sweep, high): its own
	// installer places the binary, and the job proves the CLI runs before any recall run.
	assert.match(wf, /--ignore-scripts @anthropic-ai\/claude-code@[\d.]+\n\s+node "\$\(npm root -g\)\/@anthropic-ai\/claude-code\/install\.cjs"\n\s+claude --version/); // pin: 1
	for (const run of wf.split(/\n\s+run: \|/).slice(1)) assert.doesNotMatch(run.split(/\n\s+- /)[0], /\$\{\{/, 'an expression inside a run script');
	// Only a plain branch of this repo is measured, and the token folder is never uploaded nor in the scorer's reach.
	assert.match(wf, /ref: refs\/heads\/\$\{\{ inputs\.ref \}\}/);
	assert.match(wf, /\$MEASURE_REF" =~ \^\[A-Za-z0-9\]/);
	assert.match(wf.split('- name: Keep the runs')[1], /path: \$\{\{ runner\.temp \}\}\/recall\n/);
	// The scorer's desk is readable; the sealed map, the raw runs and the token are not (a blanket deny beat the allow).
	assert.doesNotMatch(wf, /Read\(\/\/\*\*\)/);
	assert.ok(wf.includes('"$desk" "$out" "$GITHUB_WORKSPACE" "$RUNNER_TEMP/oidc"'), 'the scorer may read the map, the runs or the token');
	// The 1.28.0 sweep: nor the job's environment through /proc, nor the CLI's own sign-in under ~/.claude.
	assert.ok(wf.includes('"$RUNNER_TEMP/oidc" /proc "$HOME/.claude"'), 'the scorer may read /proc or the CLI sign-in');
	// The harness, keys and brief that judge are main's; the candidate is only data.
	assert.match(wf, /node base\/scripts\/recall\.mjs "cand-\$i" cand/);
	assert.match(wf, /node base\/scripts\/recall-score\.mjs score/);
});

// why: guards rule:security-standards. K7, the 1.27.0 sweep: the candidate branch's code ran in the job that held the
// token, the baseline runs and the scorer, so it could reach what judges it. Now each is its own machine.
test('the CI recall job runs the candidate, the baseline and the scorer on three machines', () => {
	const wf = fs.readFileSync(path.resolve('.github/workflows/recall.yml'), 'utf8');
	const job = (name) => wf.split(`\n  ${name}:\n`)[1].split(/\n  [a-z]+:\n/)[0];
	const cand = job('candidate');
	const base = job('baseline');
	const score = job('score');
	assert.match(cand, /recall\.mjs "cand-\$i" cand/);
	assert.doesNotMatch(cand, /base-\$i|control-1|recall-score|sealed-map/, 'the candidate job holds what judges it');
	assert.doesNotMatch(base, /path: cand|recall\.mjs "cand-/, 'the baseline job runs the candidate');
	assert.doesNotMatch(score, /path: cand|recall\.mjs "/, 'the scorer runs a session of the candidate');
	assert.match(score, /needs: \[candidate, baseline\]/);
	assert.match(score, /recall-score\.mjs blind/);
	// The 1.28.0 sweep: by artifact name and exact file, never a pattern the candidate could add to.
	assert.doesNotMatch(score, /pattern: recall-\*|merge-multiple/);
	assert.match(score, /name: recall-candidate[\s\S]*name: recall-baseline[\s\S]*for f in cand-1 cand-2 cand-3/);
});

// why: guards rule:security-standards and rule:outward-acts - EVT-0288 + SPOF-01 v2 Arm 3a (U5): the four-vendor recall job keeps federation with no stored key, leaves the OpenAI and xAI brokers off until the owner sets an https URL, installs the xAI CLI only from a pinned and hashed tarball, and blinds the scorer in bwrap (Carbon R2 V21-N1..N3)
test('U5 recall.yml: four-vendor OIDC with 0 secrets, brokers off by default, pinned xAI tarball, fetch-depth 0 on cand, and bwrap scorer blinding', async (t) => {
	assert.match(fs.readFileSync(path.resolve('.github/workflows/recall.yml'), 'utf8'), /OPENAI_OIDC_EXCHANGE_URL/);
const U5_WF = () => fs.readFileSync(path.resolve('.github/workflows/recall.yml'), 'utf8');
const u5Job = (wf, name) => (wf.split(`\n  ${name}:\n`)[1] || '').split(/\n  [a-z]+:\n/)[0];
// Every run: body, block (| or >) or inline, so an expression on a one-line run: cannot hide.
function u5Runs(wf) {
	const lines = wf.split('\n');
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]);
		if (!m) continue;
		if (!/^[|>][-+]?\s*$/.test(m[2])) { out.push(m[2]); continue; }
		const body = [];
		for (let j = i + 1; j < lines.length; j++) {
			if (lines[j].trim() !== '' && lines[j].match(/^\s*/)[0].length <= m[1].length) break;
			body.push(lines[j]);
		}
		out.push(body.join('\n'));
	}
	return out;
}

// why: catches a stored key of any vendor, an expression inside any run script (block or one-line), a fictitious *_OIDC_TOKEN_FILE, or a workflow with no provider choice or no Google workload identity path
await t.test('U5 zero secrets.*, zero ${{ }} in any run:, a provider choice of the four vendors, and Google WIF external_account ADC', () => {
	const wf = U5_WF();
	assert.doesNotMatch(wf, /secrets\./, 'no stored secret');
	// pin: 1
	const apiKeys = new RegExp(['ANTHROPIC', 'GEMINI', 'GOOGLE', 'OPENAI', 'XAI'].map((v) => `${v}_API_KEY`).concat('ANTHROPIC_AUTH_TOKEN').join('|'));
	assert.doesNotMatch(wf, apiKeys, 'no API key of any vendor');
	assert.doesNotMatch(wf, /GOOGLE_OIDC_TOKEN_FILE|OPENAI_OIDC_TOKEN_FILE|XAI_OIDC_TOKEN_FILE/, 'no fictitious token file variable'); // pin: 1
	const runs = u5Runs(wf);
	assert.ok(runs.length >= 6, 'the run scripts are found');
	for (const run of runs) assert.doesNotMatch(run, /\$\{\{/, `an expression inside a run script: ${run.slice(0, 80)}`);
	const on = wf.split('\non:')[1].split('\npermissions:')[0];
	assert.match(on, /\n {6}provider:\n[\s\S]*type: choice/, 'a provider input of type choice');
	for (const p of ['anthropic', 'google', 'openai', 'xai']) assert.match(on, new RegExp(`\\n\\s+- ${p}\\n`), `the provider choice offers ${p}`);
	assert.match(on, /default: anthropic/, 'anthropic is the default provider');
	assert.equal((wf.match(/id-token: write/g) || []).length, 3, 'id-token on the three jobs alone');
	assert.match(wf, /vars\.GOOGLE_WORKLOAD_IDENTITY_PROVIDER/, 'Google runs through workload identity');
	assert.match(wf, /external_account/, 'Google ADC is an external_account file');
	assert.match(wf, /GOOGLE_APPLICATION_CREDENTIALS=/, 'the ADC file is named by GOOGLE_APPLICATION_CREDENTIALS');
});

// why: catches an OpenAI or xAI broker that runs with no URL set, with a default URL in the file, or with a plain http URL, and an xAI CLI pulled from the npm registry or an unhashed download, or written into the root-owned /usr/local/bin without sudo (V21-N2)
await t.test('U5 OpenAI/xAI brokers are off unless an https:// *_OIDC_EXCHANGE_URL is set, and @xai/grok-cli comes only from a pinned https:// tarball with a 64-hex SHA-256', () => {
	const wf = U5_WF();
	for (const p of ['OPENAI', 'XAI']) {
		const v = `${p}_OIDC_EXCHANGE_URL`;
		assert.ok(wf.includes(`vars.${v} != ''`), `${v}: the job runs ${p.toLowerCase()} only when the owner set the URL`);
		for (const line of wf.split('\n').filter((l) => new RegExp(`^\\s+${v}:`).test(l))) assert.equal(line.trim(), `${v}: \${{ vars.${v} }}`, `${v} comes from a repo variable alone: ${line.trim()}`);
		assert.doesNotMatch(wf, new RegExp(`${v}:-|${v}=['"]?https?:`), `${v} has no default URL`);
		const direct = new RegExp(`"\\$${v}" == https://\\*`).test(wf);
		const viaBroker = /exchange_broker\(\)[\s\S]*== https:\/\/\*/.test(wf) && wf.includes(`exchange_broker "$${v}"`);
		assert.ok(direct || viaBroker, `${v} must be https:// before any token exchange`);
	}
	assert.match(wf, /CODEX_HOME=\$RUNNER_TEMP\/oidc\//, 'the OpenAI broker writes its auth.json inside the token folder (V21-N3)');
	assert.match(wf, /XAI_CONFIG_DIR=\$RUNNER_TEMP\/oidc\//, 'the xAI broker writes its auth.json inside the token folder (V21-N3)');
	assert.match(wf, /auth\.json/, 'the broker writes the auth.json the pinned CLIs read');
	assert.doesNotMatch(wf, /npm (?:install|i)\b[^\n]*@xai\/grok-cli@/, 'the xAI CLI never comes from the npm registry');
	assert.match(wf, /\[\[ "\$XAI_CLI_TARBALL_URL" == https:\/\/\* && "\$XAI_CLI_SHA256" =~ \^\[0-9a-f\]\{64\}\$ \]\]/, 'an https tarball and a 64-hex SHA-256 are required'); // pin: 1
	assert.match(wf, /sha256sum -c/, 'the tarball is checked against the SHA-256 before use');
	for (const line of wf.split('\n').filter((l) => l.includes('/usr/local/bin'))) assert.match(line, /\bsudo\b/, `no unprivileged write into /usr/local/bin: ${line.trim()}`);
	assert.match(wf, /--ignore-scripts @anthropic-ai\/claude-code@\d+\.\d+\.\d+\b/, 'Claude Code stays pinned');
});

// why: catches a shallow cand checkout that a branch moving mid-dispatch turns into a rejected shallow root (V21-N2), and a scorer that runs outside bwrap, without the AppArmor step bwrap needs on ubuntu-latest, or with a vendor CLI home readable (V21-N1)
await t.test('U5 fetch-depth: 0 on the cand checkout, and the score job runs run-scorer --sandbox bwrap with every vendor home denied', () => {
	const wf = U5_WF();
	const steps = wf.split(/\n\s+- uses: actions\/checkout@/).slice(1).map((s) => s.split(/\n\s+- /)[0]);
	const cand = steps.find((s) => /\n\s+path: cand\n/.test(`${s}\n`));
	assert.ok(cand, 'the cand checkout is found');
	assert.match(cand, /\n\s+fetch-depth: 0\b/, 'the cand checkout fetches full depth');
	assert.match(cand, /persist-credentials: false/, 'the cand checkout keeps no credentials');
	const score = u5Job(wf, 'score');
	assert.match(score, /bwrap --version/, 'the score job proves bwrap runs');
	assert.match(score, /apparmor/i, 'the score job handles the AppArmor userns restriction bwrap meets on ubuntu-latest');
	assert.match(score, /recall-score\.mjs run-scorer --sandbox bwrap/, 'the scorer runs only through run-scorer --sandbox bwrap');
	assert.doesNotMatch(score, /^\s*\(?\s*cd "\$desk" && claude -p/m, 'no scorer session outside the sandbox');
	assert.ok(wf.includes('"$RUNNER_TEMP/oidc" /proc "$HOME/.claude" "$HOME/.gemini" "$HOME/.codex" "$HOME/.xai" "$HOME/.grok" "$HOME/.config"'), 'every vendor CLI home is denied to the scorer'); // pin: 1
	assert.match(score, /recall-score\.mjs blind/, 'the runs are still blinded first');
	assert.match(score, /needs: \[candidate, baseline\]/);
});
});

// why: guards rule:security-standards and NG #201 - U4 recall.yml keeps anthropic default until soak clears, bounds concurrency 1..6 (default 4) via env without ${{ }} in run scripts, and passes --concurrency to recall.mjs
test('U4 recall.yml: bounded concurrency 1..6 (default 4) via env, anthropic default kept during soak, and zero secrets', () => {
	const wf = fs.readFileSync(path.resolve('.github/workflows/recall.yml'), 'utf8');
	const on = wf.split('\non:')[1].split('\npermissions:')[0];
	assert.match(on, /\n {6}concurrency:\n[\s\S]*default: '4'/, 'concurrency input defaults to 4');
	assert.match(on, /default: anthropic/, 'anthropic stays default until soak clears');
	assert.match(wf, /KIT_RECALL_CONCURRENCY: \$\{\{ inputs\.concurrency \}\}/, 'concurrency passed through env');
	assert.match(wf, /\[\[ "\$KIT_RECALL_CONCURRENCY" =~ \^\[1-6\]\$ \]\]/, 'shell validates concurrency in 1..6 (NG #201)');
	assert.match(wf, /node base\/scripts\/recall\.mjs "cand-\$i" cand --concurrency "\$KIT_RECALL_CONCURRENCY"/, 'candidate job passes bounded concurrency'); // pin: 1 (CI workflow/contract check)
	assert.match(wf, /node base\/scripts\/recall\.mjs "base-\$i" released --concurrency "\$KIT_RECALL_CONCURRENCY"/, 'baseline job passes bounded concurrency'); // pin: 1 (CI workflow/contract check)
	assert.match(wf, /node base\/scripts\/recall\.mjs control-1 --no-kit --concurrency "\$KIT_RECALL_CONCURRENCY"/, 'control run passes bounded concurrency'); // pin: 1 (CI workflow/contract check)
});

// why: guards rule:security-standards - recall.yml cuts Google CI over from @google/gemini-cli to SHA-256 pinned agy tarball (NG #309) and keeps $HOME/.gemini deny
test('V235 U3 recall.yml cuts Google CI over from @google/gemini-cli to SHA-256 pinned agy tarball and keeps $HOME/.gemini deny', () => {
	const wf = fs.readFileSync(path.resolve('.github/workflows/recall.yml'), 'utf8');
	assert.doesNotMatch(wf, /@google\/gemini-cli/, 'NG #309: zero @google/gemini-cli installs in recall.yml');
	assert.doesNotMatch(wf, /\bgemini --version\b/, 'NG #309: zero gemini --version spawns in recall.yml');
	assert.doesNotMatch(wf, /GEMINI_CLI_VERSION/, 'NG #309: retired GEMINI_CLI_VERSION removed');
	assert.match(wf, /AGY_CLI_TARBALL_URL: \$\{\{ vars\.AGY_CLI_TARBALL_URL \}\}/, 'AGY_CLI_TARBALL_URL wired from repo vars'); // pin: 1
	assert.match(wf, /AGY_CLI_SHA256: \$\{\{ vars\.AGY_CLI_SHA256 \}\}/, 'AGY_CLI_SHA256 wired from repo vars'); // pin: 1
	assert.match(wf, /\[\[ "\$AGY_CLI_TARBALL_URL" == https:\/\/\* && "\$AGY_CLI_SHA256" =~ \^\[0-9a-f\]\{64\}\$ \]\]/, 'Google CI requires https AGY_CLI_TARBALL_URL and 64-hex AGY_CLI_SHA256'); // pin: 1
	assert.match(wf, /agy"? --version/, 'Google CI verifies agy --version before running');
	assert.ok(wf.includes('"$HOME/.gemini"'), 'scorer bwrap deny list retains "$HOME/.gemini"');
});

// why: guards rule:security-standards - recall.yml Google tarball download enforces --proto-redir '=https' and strict "$agy_dir/agy" --version without ambient PATH fallback in both candidate and baseline jobs
test('V235 Sweep R1 recall.yml: --proto-redir https and strict agy_dir binary check in both jobs', () => {
	const wf = fs.readFileSync(path.resolve('.github/workflows/recall.yml'), 'utf8');
	assert.equal((wf.match(/--proto '=https' --proto-redir '=https' "\$AGY_CLI_TARBALL_URL"/g) || []).length, 2, 'both candidate and baseline enforce --proto-redir =https'); // pin: 1
	assert.equal((wf.match(/test -f "\$agy_dir\/agy" && test ! -L "\$agy_dir\/agy" && test -x "\$agy_dir\/agy" && "\$agy_dir\/agy" --version/g) || []).length, 2, 'both jobs verify regular non-symlink executable agy_dir/agy'); // pin: 1
	assert.doesNotMatch(wf, /\|\|\s*agy --version/, 'no fallback to ambient agy on PATH');
});
