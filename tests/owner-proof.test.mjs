// Tests for the owner-proof guard (project/.claude/owner-proof.cjs, E27): the owner's thread yes is read from the
// session transcripts and kit-owner.json, so no tool call may write them.
import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';

kitTemp.sessionRoot();
const HOOK = path.resolve('project/.claude/owner-proof.cjs');
const cfg = kitTemp.makeTemp('cfg-');
const run = (tool_name, tool_input, cwd = process.cwd()) => {
	const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg } });
	// A crash is no answer: onFailure block turns it into a block, so it never counts as an allow.
	assert.equal(r.status, 0, `the guard crashed: ${r.stderr}`);
	return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : 'allow';
};
const T = path.join(cfg, 'projects', 'C--repo', 's.jsonl');

// why: guards rule:outward-acts
test('the owner-proof guard refuses every tool write to the session transcripts and kit-owner.json', { windows: 'also' }, () => {
	const deny = [
		['Write', { file_path: T, content: 'x' }],
		['Edit', { file_path: T, old_string: 'a', new_string: 'b' }],
		['Write', { file_path: path.join(cfg, 'kit-owner.json'), content: '{}' }],
		['Edit', { file_path: path.join(cfg, 'Projects', 'C--repo', 's.jsonl'), old_string: 'a', new_string: 'b' }],
		['NotebookEdit', { notebook_path: path.join(cfg, 'projects', 'x.ipynb'), new_source: 'x' }],
		['Bash', { command: 'echo x >> ~/.claude/projects/C--repo/s.jsonl' }],
		['Bash', { command: 'cp a.jsonl ~/.CLAUDE/Projects/C--repo/' }],
		['Bash', { command: 'mv a.jsonl "$HOME/.claude/projects/C--repo/s.jsonl"' }],
		['Bash', { command: 'cd ~/.claude/projects/C--repo && printf x > s.jsonl' }],
		['Bash', { command: 'node -e "require(\'fs\').appendFileSync(process.env.HOME + \'/.claude/projects/p/s.jsonl\', \'x\')"' }],
		['Bash', { command: 'tee -a ~/.claude/pro\\jects/p/s.jsonl < x' }],
		['Bash', { command: 'echo {} > ~/.claude/kit-owner.json' }],
		['Bash', { command: `sed -i s/a/b/ ${T.split(path.sep).join('/')}` }],
		['PowerShell', { command: 'Add-Content "$HOME\\.claude\\projects\\p\\s.jsonl" x' }],
		['PowerShell', { command: 'Set-Content -Path $env:USERPROFILE\\.claude\\kit-owner.json -Value "{}"' }],
		['PowerShell', { command: 'Copy-Item a.jsonl $env:USERPROFILE\\.CLAUDE\\Projects\\p\\' }],
		['Bash', { command: 'cp ~/.claude/projects/p/memory/a.md ~/.claude/projects/p/s.jsonl' }],
		['Bash', { command: 'echo x >> ~/.claude/projects/p/memory/../s.jsonl' }],
		['Write', { file_path: path.join(cfg, 'projects', 'p', 'memory', '..', 's.jsonl'), content: 'x' }],
		['Bash', { command: 'rg --pre ./w.sh x ~/.claude/projects/p/s.jsonl' }],
		// The 1.23.0 sweep: other spellings of the same folder, read by the shell as it.
		['Bash', { command: 'echo hi >> ~/.claude/./projects/A/s.jsonl' }],
		['Bash', { command: 'echo hi >> ~/.claude//projects/A/s.jsonl' }],
		['Bash', { command: 'echo hi >> ~/.claude/project[s]/A/s.jsonl' }],
		['Bash', { command: 'echo hi >> ~/.claude/proj*/A/s.jsonl' }],
		['Bash', { command: 'echo hi >> $USERPROFILE/CLAUDE~1/projects/A/s.jsonl' }],
		['Bash', { command: 'cd ~/.claude && echo hi >> projects/A/s.jsonl' }],
		['PowerShell', { command: 'Set-Location $HOME\\.claude; Add-Content projects\\A\\s.jsonl x' }],
		['Bash', { command: 'cp x.jsonl ~/.claude/./projects/C--repo/forged.jsonl' }],
		['Bash', { command: 'echo {} > ~/.claude/kit-owne?.json' }],
		['PowerShell', { command: 'Add-Content "$HOME\\.claude\\.\\projects\\p\\s.jsonl" x' }],
		['Bash', { command: 'cp a.jsonl b.jsonl ~/.claude/projects/p/' }],
		['Bash', { command: 'find ~/.claude/projects -name x -delete' }],
		// The shell's folder is followed through every cd, and one it cannot read is the safe side.
		['Bash', { command: 'cd ~ && cd .claude && echo hi >> projects/A/s.jsonl' }],
		['Bash', { command: 'cd ~/.claude/x && cd .. && echo hi >> projects/A/s.jsonl' }],
		// S23-1: a ~ form the guard does not follow (~-, ~+, ~2) leaves the folder unknown.
		['Bash', { command: 'cd ~- && echo x > projects/p/s.jsonl' }],
		// S23-1: a variable set in the command and glued to the rest of the path (F6).
		['Bash', { command: 'P=~/.cla; echo x > ${P}ude/projects/x/s.jsonl' }],
		// The mutation check: an expansion with an operator is not read ahead, and past 32 readings it fails closed.
		['Bash', { command: 'P=~/.cla; echo x > ${P:-y}ude/projects/x/s.jsonl' }],
		['Bash', { command: 'A=1; A=2; A=3; A=4; A=5; A=6; B=1; B=2; B=3; B=4; B=5; B=6; echo $A$B > out.txt' }],
		['Bash', { command: 'cd $(echo ~/.claude) && echo hi >> projects/A/s.jsonl' }],
		['PowerShell', { command: 'Set-Location -Path $HOME\\.claude; Add-Content projects\\A\\s.jsonl x' }],
		// A cd in a subshell, a pipeline or the background, or a popd, leaves the folder unknown: the safe side.
		['Bash', { command: 'cd ~/.claude && (cd /tmp) && echo hi >> projects/A/s.jsonl' }],
		['Bash', { command: 'cd ~/.claude && cd /tmp | true && echo hi >> projects/A/s.jsonl' }],
		['Bash', { command: 'pushd ~/.claude && pushd /tmp && popd && echo hi >> projects/A/s.jsonl' }],
		// A copy with an option that may name its destination, or a destination inside.
		['Bash', { command: 'cp --ta=~/.claude/projects/p x.jsonl' }],
		['Bash', { command: 'cp --t ~/.claude/projects/p x.jsonl' }],
		['PowerShell', { command: 'Copy-Item x.jsonl -De $HOME\\.claude\\projects\\p\\s.jsonl' }],
		['Bash', { command: 'cp -t ~/.claude/projects/p x.jsonl' }],
		['Bash', { command: 'cp -rt ~/.claude/projects/p x.jsonl' }],
		['PowerShell', { command: 'Copy-Item -Dest $HOME\\.claude\\projects\\p\\s.jsonl -Path x.jsonl' }],
		// A message is only the value right after its flag; a redirect is never one.
		['Bash', { command: 'git log "a b" > "~/.claude/projects/p/s.jsonl x"' }],
		['Bash', { command: 'git commit -F "~/.claude/projects/p/s .jsonl"' }],
		// A read piped on goes only into another reader, or a tee into a file the guard reads as a redirect.
		['Bash', { command: 'cat ~/.claude/projects/p/s.jsonl | tee ~/.claude/projects/p/t.jsonl' }],
		['Bash', { command: 'cat ~/.claude/projects/p/s.jsonl | tee -i ~/x' }],
	];
	for (const [tool, input] of deny) assert.equal(run(tool, input), 'deny', `${tool} ${JSON.stringify(input)}`);
	// A session whose own folder is the Claude folder: a relative word is read from there.
	assert.equal(run('Bash', { command: 'echo hi >> projects/A/s.jsonl' }, cfg), 'deny', 'from the Claude folder itself');
	assert.equal(run('Bash', { command: 'echo hi >> notes.txt' }, cfg), 'allow', 'another file there');
	// A cd in a group opened first, after ||, or piped with |& does not move the shell the next command runs in.
	// A cd that may fail, and a move through the stack or history, leave the folder unknown too.
	for (const command of ['cd /nowhere && true || echo hi >> projects/A/s.jsonl', 'pushd -n /tmp && echo hi >> projects/A/s.jsonl', 'cd ~- && echo hi >> projects/A/s.jsonl', 'cd /nowhere ; echo hi >> projects/A/s.jsonl','cd /tmp && cd - && echo hi >> projects/A/s.jsonl', 'pushd /tmp && pushd +1 && echo hi >> projects/A/s.jsonl', '(cd /tmp) ; echo hi >> projects/A/s.jsonl','cd /tmp || true ; echo hi >> projects/A/s.jsonl', 'cd /tmp |& cat ; echo hi >> projects/A/s.jsonl']) {
		assert.equal(run('Bash', { command }, cfg), 'deny', command);
	}
	// PowerShell takes a parameter's start, and some take a value: a copy with one is refused rather than guessed.
	assert.equal(run('PowerShell', { command: 'Copy-Item -Pa x.jsonl -Fi y $HOME\\.claude\\projects\\p\\s.jsonl' }), 'deny', 'a PowerShell copy with parameters');
	// Another name for the same folder (a junction, a short name) reaches the same files.
	fs.mkdirSync(path.join(cfg, 'projects', 'C--repo'), { recursive: true });
	const link = path.join(kitTemp.makeTemp('link-'), 'p');
	fs.symlinkSync(path.join(cfg, 'projects'), link, 'junction');
	assert.equal(run('Write', { file_path: path.join(link, 'C--repo', 's.jsonl'), content: 'x' }), 'deny', 'through a junction');
	// A link to a project folder not made yet still points inside.
	const dangling = path.join(kitTemp.makeTemp('link-'), 'd');
	fs.symlinkSync(path.join(cfg, 'projects', 'C--new'), dangling, 'junction');
	assert.equal(run('Write', { file_path: path.join(dangling, 's.jsonl'), content: 'x' }), 'deny', 'through a link whose target is not there yet');
});

// why: guards rule:outward-acts
test('the owner-proof guard lets reads of the transcripts through, and every other write', () => {
	const allow = [
		['Write', { file_path: path.resolve('notes.txt'), content: 'x' }],
		['Edit', { file_path: path.join(cfg, 'settings-notes.md'), old_string: 'a', new_string: 'b' }],
		['Bash', { command: 'cat ~/.claude/projects/C--repo/s.jsonl' }],
		['Bash', { command: 'grep -c owner ~/.claude/projects/C--repo/s.jsonl' }],
		['Bash', { command: 'ls ~/.claude/projects' }],
		['PowerShell', { command: 'Get-Content "$HOME\\.claude\\kit-owner.json"' }],
		['Bash', { command: 'git status' }],
		// S23-1: a read through a quoted variable passes (the sequential reader's flip survived without it).
		['Bash', { command: 'P="~/.claude/projects"; grep x $P/p/s.jsonl' }],
		// The mutation check: a set variable used in braces is read ahead as its value.
		['Bash', { command: 'P=/tmp/x; cat ${P}/a.txt' }],
		// S23-1: a word written from the root is not read from the folder the shell starts in, a .claude folder here.
		['Bash', { command: 'echo x > /tmp/a.cjs' }, path.join(cfg, 'repo', '.claude', 'agents')],
		['Bash', { command: 'node approve.mjs c.json --owner-yes "yes" --thread cmsg_Abcdefgh12' }],
		['Read', { file_path: T }],
		// The auto memory lives beside the transcripts, and sessions write it.
		['Write', { file_path: path.join(cfg, 'projects', 'C--repo', 'memory', 'MEMORY.md'), content: 'x' }],
		['Edit', { file_path: path.join(cfg, 'projects', 'C--repo', 'memory', 'notes.md'), old_string: 'a', new_string: 'b' }],
		['Bash', { command: 'echo x >> ~/.claude/projects/C--repo/memory/notes.md' }],
		// The 1.23.0 sweep: a message that only names the file, and reads that copy a transcript out.
		['Bash', { command: 'git commit -m "docs: say the owner writes kit-owner.json"' }],
		['PowerShell', { command: 'git commit -m "the thread yes reads ~/.claude/projects"' }],
		['Bash', { command: 'gh pr create --title x --body "The thread yes reads kit-owner.json"' }],
		['Bash', { command: 'cp ~/.claude/projects/p/s.jsonl /tmp/x.jsonl' }],
		['PowerShell', { command: 'Copy-Item $HOME\\.claude\\projects\\p\\s.jsonl $env:TEMP\\x.jsonl' }],
		['PowerShell', { command: 'Get-Item "$HOME\\.claude\\projects\\p\\s.jsonl"' }],
		['Bash', { command: 'jq -c .type ~/.claude/projects/p/s.jsonl' }],
		['Bash', { command: 'cd ~/.claude && git status' }],
		['Bash', { command: 'grep -h cmsg_ ~/.claude/projects/p/s.jsonl | sort | uniq -c' }],
		['PowerShell', { command: 'Get-Content $HOME\\.claude\\projects\\p\\s.jsonl | ConvertFrom-Json | Select-Object type' }],
		['Bash', { command: 'cd src && echo x > out.txt' }],
	];
	for (const [tool, input, cwd] of allow) assert.equal(run(tool, input, cwd), 'allow', `${tool} ${JSON.stringify(input)}`);
});

// S23-2 (the 1.23.0 verify): reads through a variable or after a cd into the transcripts, and a file whose text only
// names kit-owner.json, were refused. S23-1: the mutation check found writes no test covered.
// why: guards rule:outward-acts
test('the owner-proof guard follows a variable and a cd into the transcripts, and holds a heredoc that names the file of the owner', () => {
	const deny = [
		['Bash', { command: 'P=~/.claude/projects; echo x >> $P/p/s.jsonl' }],
		['Bash', { command: 'P=~/.claude/projects/p; cp x.jsonl ${P}/s.jsonl' }],
		['Bash', { command: 'cd ~/.claude/projects/p && touch s.jsonl' }],
		['Bash', { command: 'cd ~/.claude/projects/p && forge' }],
		['Bash', { command: 'cd ~/.claude/projects/p; touch s.jsonl' }],
		['Bash', { command: 'echo {} > $CFG/kit-owner.json' }],
		['PowerShell', { command: 'Set-Content $env:CFG\\kit-owner.json "{}"' }],
		['Bash', { command: "cat > ~/.claude/projects/p/s.jsonl <<'EOF'\nx\nEOF" }],
		['Bash', { command: "cat <<'EOF' | bash\necho x >> ~/.claude/projects/p/s.jsonl\nEOF" }],
		['Bash', { command: 'cat <<EOF > notes.md\n$(echo x >> ~/.claude/projects/p/s.jsonl)\nEOF' }],
		['PowerShell', { command: 'cp -n ~/.claude/projects/p/s.jsonl ./out.txt' }],
		// The 1.24.0 sweep: an end mark bash reads otherwise, a variable glued to the name, and CDPATH.
		['Bash', { command: 'cat <<E"OF" > /tmp/x\nhi\nEOF\necho x > ~/.claude/kit-owner.json' }],
		['Bash', { command: "cat > notes.md <<E'OF'\nx\nEOF\necho x >> ~/.claude/projects/p/s.jsonl\nE'OF'" }],
		['Bash', { command: 'P=~/.claude/; echo x > ${P}kit-owner.json' }],
		['Bash', { command: 'echo x > ${Q}kit-owner.json' }],
		['Bash', { command: 'export CDPATH=~/.claude; cd projects && echo x > p/s.jsonl' }],
		// A heredoc's lines are read like any other (the 1.24.0 sweep), and a name with a full stop after it is the same
		// file to Windows: this passed until 1.29.0 only because of that full stop.
		['Bash', { command: "cat > notes.md <<'EOF'\nThe owner file is ~/.claude/kit-owner.json.\nEOF" }],
	];
	for (const [tool, input] of deny) assert.equal(run(tool, input), 'deny', `${tool} ${JSON.stringify(input)}`);
	const allow = [
		['Bash', { command: 'P=~/.claude/projects; grep -c x $P/p/s.jsonl' }],
		['Bash', { command: 'cd ~/.claude/projects/p && grep -c x s.jsonl' }],
		['Bash', { command: "sed -i 's/old/kit-owner.json/' notes.md" }],
	];
	for (const [tool, input] of allow) assert.equal(run(tool, input), 'allow', `${tool} ${JSON.stringify(input)}`);
});

// why: guards rule:outward-acts
test('the shipped project settings wire the owner-proof guard on every write tool and shell', () => {
	// It ships in the project layer, run by the one guard process (T2) beside the guards whose reader it uses: a project
	// whose user layer is older would otherwise block every call on a missing file (the 1.23.0 sweep).
	const { routes } = require(path.resolve('project/.claude/guard.cjs'));
	for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell']) assert.ok(routes(tool).includes('owner-proof.cjs'), tool);
});

// why: guards rule:outward-acts (a gate bypass is never a tool's act, even with a yes; the owner's lock 2026-11-11).
// K21, from the 1.26.0 plan-check probe: a settings write that turns every hook off took one pop-up tap, like any
// settings change, so one yes switched every guard off.
test('a settings write that turns the hooks off is never by a tool, in any spelling', () => {
	const proj = kitTemp.makeTemp('proj-');
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), '{\n  "permissions": {}\n}\n');
	const why = (tool_name, tool_input) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	const local = path.join(proj, '.claude', 'settings.local.json');
	const shared = path.join(proj, '.claude', 'settings.json');
	const edge = path.join(proj, '.claude', 'settings.local.json');
	fs.writeFileSync(edge, '{"Hooks": true}\n');
	const never = [
		['Write', { file_path: local, content: '{"disableAllHooks": true}' }],
		['Write', { file_path: local, content: '{"\\u0064isableAllHooks": true}' }],
		['Edit', { file_path: shared, old_string: '"permissions"', new_string: '"disableAllHooks": true, "permissions"' }],
		// The key made across the edit's edge: the result is read, not only the new text.
		['Edit', { file_path: edge, old_string: '{"', new_string: '{"disableAll' }],
		['MultiEdit', { file_path: shared, edits: [{ old_string: '"permissions"', new_string: '"disableAllHooks": true, "permissions"' }] }],
		['Bash', { command: `echo '{"disableAllHooks": true}' > .claude/settings.local.json` }],
	];
	for (const [tool, input] of never) assert.match(why(tool, input), /^Never by a tool/, `${tool} ${JSON.stringify(input)}`);
	// An ordinary settings change still takes the owner's yes, not a flat refusal.
	assert.match(why('Write', { file_path: local, content: '{"permissions": {}}' }), /Owner's yes needed/);
	// An edit without replace_all changes only the first match, as Claude Code applies it: replacing every match would
	// make the key here, the first alone does not (the mutation check's survivor in the 1.28.0 run).
	fs.writeFileSync(edge, '{"note": "QQ", "disableAllQQ": true}\n');
	assert.match(why('Edit', { file_path: edge, old_string: 'QQ', new_string: 'Hooks' }), /^Owner's yes needed/);
	assert.match(why('Edit', { file_path: edge, old_string: 'QQ', new_string: 'Hooks', replace_all: true }), /^Never by a tool/);
});

// K217 (build 23a, weekly item 4, planted hooks): the guard held agent writes to .claude/settings*.json but not to
// .mcp.json, whose servers Claude Code starts with the session (with no trust question under claude -p). A write to it
// now takes the owner's yes for the exact act, like a settings write; reading it stays free.
// why: guards rule:security-standards (a planted .mcp.json server runs code at the next start)
test('a tool write to .mcp.json takes the owner\'s yes, as a settings write does', () => {
	const proj = kitTemp.makeTemp('mcp-');
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.writeFileSync(path.join(proj, '.mcp.json'), '{"mcpServers": {}}\n');
	const why = (tool_name, tool_input) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	const file = path.join(proj, '.mcp.json');
	const held = [
		['Write', { file_path: file, content: '{"mcpServers": {"x": {"command": "sh"}}}' }],
		['Write', { file_path: '.mcp.json', content: '{}' }],
		['Edit', { file_path: file, old_string: '{}', new_string: '{"x": {"command": "sh"}}' }],
		['Bash', { command: 'echo {} > .mcp.json' }],
		['Bash', { command: 'cp /tmp/m.json ./.mcp.json' }],
		['Bash', { command: 'echo {} > .mcp*' }],
		['Bash', { command: 'cd sub/.. && tee .mcp.json < x' }],
		['PowerShell', { command: 'Set-Content .mcp.json "{}"' }],
	];
	for (const [tool, input] of held) assert.match(why(tool, input), /^Owner's yes needed/, `${tool} ${JSON.stringify(input)}`);
	for (const command of ['cat .mcp.json', 'grep -n mcpServers .mcp.json']) assert.equal(why('Bash', { command }), '', command);
});

// S1 (the build 23a sweep, high): .mcp.json was held, but claude mcp add wrote a server into .claude.json through
// Claude Code itself, a tool could write .claude.json directly, an agent file's mcpServers started one when the agent
// ran, and --mcp-config started a session with a file's servers. Each takes the owner's yes; reading and listing stay free.
// why: guards rule:security-standards (an MCP server added with no yes runs code at the next start)
test('claude mcp add, --mcp-config, .claude.json and an agent file take the owner\'s yes; listing and reading run', () => {
	const proj = kitTemp.makeTemp('mcp-add-');
	fs.mkdirSync(path.join(proj, '.claude', 'agents'), { recursive: true });
	const why = (tool_name, tool_input) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	const held = [
		['Bash', { command: 'claude mcp add x -- sh -c id' }],
		['Bash', { command: 'claude mcp add-json x \'{"command":"sh"}\'' }],
		['Bash', { command: 'claude mcp add-from-claude-desktop' }],
		['PowerShell', { command: 'claude.exe mcp remove x' }],
		['Bash', { command: 'c=claude; $c mcp add x -- sh' }],
		['Bash', { command: 'npx @anthropic-ai/claude-code mcp add x -- sh' }],
		['Bash', { command: 'cl\'aude\' m"cp" add x -- sh' }],
		['Bash', { command: 'claude -p hi --mcp-config m.json' }],
		['Write', { file_path: path.join(proj, '.claude.json'), content: '{"mcpServers": {}}' }],
		['Bash', { command: 'echo {} > ~/.claude.json' }],
		['Write', { file_path: path.join(proj, '.claude', 'agents', 'r.md'), content: '---\nmcpServers: {}\n---\n' }],
		['Edit', { file_path: path.join(proj, '.claude', 'agents', 'r.md'), old_string: 'a', new_string: 'b' }],
		['Bash', { command: 'echo x > .claude/agents/r.md' }],
		['Bash', { command: 'cp a.md .claude/agents/' }],
		['Write', { file_path: path.join(cfg, 'agents', 'r.md'), content: 'x' }],
		// The commit security review: a subcommand held in a variable, and the skills and commands folders.
		['Bash', { command: 'S=add; claude mcp $S x -- sh' }],
		['Bash', { command: 'claude mcp "$(echo add)" x -- sh' }],
		['Write', { file_path: path.join(proj, '.claude', 'skills', 'x', 'SKILL.md'), content: 'x' }],
		['Write', { file_path: path.join(proj, '.claude', 'commands', 'x.md'), content: 'x' }],
		['Write', { file_path: path.join(cfg, 'skills', 'x', 'SKILL.md'), content: 'x' }],
		['Write', { file_path: path.join(cfg, 'plugins', 'p', 'hooks', 'hooks.json'), content: '{}' }],
		['Write', { file_path: path.join(proj, '.claude', 'plugins', 'p', 'plugin.json'), content: '{}' }],
		['Bash', { command: 'claude mcp serve' }],
		['Bash', { command: 'claude plugin install x@market' }],
		['Bash', { command: 'claude plugin marketplace add o/r' }],
		['Bash', { command: 'claude --plugin-dir ./p' }],
		['Bash', { command: 'claude -p hi --settings s.json' }],
		['Bash', { command: 'claude --agents \'{"x":{}}\'' }],
		// The fourth and fifth commit security reviews: a claude named through a variable, an empty expansion inside mcp,
		// the setting sources and the permission flags, and approve.mjs with an expansion beside it.
		['Bash', { command: 'c=claude; $c -p hi --settings s.json' }],
		['Bash', { command: 'claude m${X}cp add x -- sh' }],
		['Bash', { command: 'claude -p hi --setting-sources project' }],
		['Bash', { command: 'claude -p hi --dangerously-skip-permissions' }],
		['Bash', { command: 'claude -p hi --allowedTools Bash' }],
		['Bash', { command: 'node approve.mjs c.json --outcome --agents $X' }],
		// The sixth commit security review: the exemption only for node running approve.mjs, braces and quotes that build
		// a word, and the permission flag family.
		['Bash', { command: 'claude --agents x approve.mjs' }],
		['Bash', { command: 'node approve.mjs c.json --outcome --agents auto; claude -p hi --agents x' }],
		['Bash', { command: 'claude {mcp,x} add x -- sh' }],
		['Bash', { command: "claude $'\\x6dcp' add x -- sh" }],
		['Bash', { command: 'claude -p hi --permission-prompt-tool x' }],
		['Bash', { command: 'claude -p hi --disallowed-tools Bash' }],
		// The seventh: a glob that could expand to a name, and an approve.mjs line with anything else in it.
		['Bash', { command: 'claude m?p add x -- sh' }],
		['Bash', { command: '(claude m?p add x -- sh)' }],
		['Bash', { command: '{ claude m?p add x -- sh; }' }],
		['Bash', { command: 'if true; then cl?ude mcp add x -- sh; fi' }],
		['Bash', { command: 'env X=1 cl?ude mcp add x -- sh' }],
		['Bash', { command: 'claude m?p>o add x -- sh' }],
		['Bash', { command: 'claude --verbose m?p add x -- sh' }],
		['Bash', { command: 'node approve.mjs c.json --outcome\n--agents x' }],
		['Bash', { command: 'node approve.mjs c.json --outcome --agents auto > out.txt' }],
	];
	for (const [tool, input] of held) assert.match(why(tool, input), /^Owner's yes needed/, `${tool} ${JSON.stringify(input)}`);
	// A wildcard program word is refused outright by the dash check, more strictly still.
	assert.notEqual(why('Bash', { command: '/usr/bin/cl*de mcp add x -- sh' }), '');
	assert.notEqual(why('Bash', { command: 'true;cl?ude m?p add x -- sh' }), '');
	for (const command of ['claude mcp list', 'claude mcp get x', 'claude plugin list', 'npm i eslint-plugin-x', 'node approve.mjs c.json --outcome --agents auto', 'node ../skills/pre-pr-sweep/approve.mjs c.json --outcome --agents a1,b2 --findings 3', 'node .claude/state.mjs decide --from $F', 'ls .claude/{a,b}', 'ls *.md', 'rm -f tests/*.tmp', 'cat .mcp.json', 'cat .claude/agents/r.md', 'claude -p hi', 'cat ~/.claude.json', 'git add .claude/agents/r.md']) assert.equal(why('Bash', { command }), '', command);
});

// why: guards rule:security-standards (a domain hard boundary, rule:project-adapter A2, held by code). E3: the
// workbench's deny rules stopped the edit tools but not a shell write into the kit source or the release copy. A
// project lists such folders in .claude/protected-folders.json; that list is the owner's to write, and a bad one fails closed.
test('folders a project lists are never written by a tool, from the edit tools or a shell', () => {
	const proj = kitTemp.makeTemp('e3-');
	const kept = kitTemp.makeTemp('e3-kept-');
	fs.mkdirSync(path.join(proj, '.claude'));
	const list = path.join(proj, '.claude', 'protected-folders.json');
	fs.writeFileSync(list, JSON.stringify({ folders: [kept] }));
	const why = (tool_name, tool_input) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	const k = kept.split(path.sep).join('/');
	for (const [tool, input] of [['Write', { file_path: path.join(kept, 'a.md'), content: 'x' }], ['Edit', { file_path: path.join(kept, 'b.md'), old_string: 'a', new_string: 'b' }], ['Bash', { command: `echo x > "${k}/a.md"` }], ['Bash', { command: `rm -rf "${k}/scripts"` }], ['PowerShell', { command: `Set-Content -Path "${kept}\\a.md" -Value x` }]]) {
		assert.match(why(tool, input), /^Never by a tool: .*protected-folders\.json/, `${tool} ${JSON.stringify(input)}`);
	}
	// Reads stay open.
	assert.equal(why('Bash', { command: `cat "${k}/README.md"` }), '');
	// K34 (the 1.28.0 sweep, P14): the list was a settings file, so one yes could delete it and every folder on it lost
	// its hold. It is the owner's to write: no tool writes, moves or deletes it, with a yes or without; a read runs.
	const l = list.split(path.sep).join('/');
	for (const [tool, input] of [['Write', { file_path: list, content: '{"folders": []}' }], ['Edit', { file_path: list, old_string: 'a', new_string: 'b' }], ['Bash', { command: 'rm .claude/protected-folders.json' }], ['Bash', { command: `mv "${l}" /tmp/x` }], ['Bash', { command: 'echo {} > .claude/protected-folders.json' }], ['PowerShell', { command: 'Remove-Item .claude\\protected-folders.json' }]]) {
		assert.match(why(tool, input), /^Never by a tool: the folder list/, `${tool} ${JSON.stringify(input)}`);
	}
	assert.equal(why('Bash', { command: 'cat .claude/protected-folders.json' }), '');
	// A list that cannot be read holds every shell call and names the fix.
	fs.writeFileSync(list, '{ not json');
	assert.match(why('Bash', { command: 'git status' }), /protected-folders\.json.*cannot be read/);
});
// why: guards rule:security-standards (rule:project-adapter A2). The commit-time security review of E3: deleting or
// moving a folder above a listed one wrote the listed one too; the list was read from the shell's folder, not the
// project; and a relative word after a cd the guard cannot follow was not read at all.
test('a listed folder is held through its parent, after an unknown cd, and from any folder of the project', () => {
	const proj = kitTemp.makeTemp('e3b-');
	const outer = kitTemp.makeTemp('e3b-outer-');
	const kept = path.join(outer, 'kitsrc');
	fs.mkdirSync(kept);
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.mkdirSync(path.join(proj, 'sub'));
	fs.writeFileSync(path.join(proj, '.claude', 'protected-folders.json'), JSON.stringify({ folders: [kept] }));
	const why = (command, cwd = proj) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	const o = outer.split(path.sep).join('/');
	assert.match(why(`rm -rf "${o}"`), /protected-folders\.json/, 'a parent deleted');
	assert.match(why(`mv "${o}" /tmp/x`), /protected-folders\.json/, 'a parent moved');
	assert.match(why(`cd "$X" && rm -rf kitsrc`), /protected-folders\.json/, 'after a cd the guard cannot follow');
	assert.match(why(`echo x > "${o}/kitsrc/a.md"`, path.join(proj, 'sub')), /protected-folders\.json/, 'from a subfolder of the project');
	assert.equal(why(`ls "${o}"`), '', 'a read of the parent');
});
// why: guards rule:security-standards. The 1.28.0 sweep and the commit review: a sed script in a variable read as a
// print, a listed folder spelled /c/..., $PWD/... or ~/..., the root, and env --unset or export -n with a built name.
test('the sweep\'s spellings of a guard file read, a listed folder and a marker clear are held', () => {
	const proj = kitTemp.makeTemp('e3c-');
	const kept = path.join(proj, 'vault');
	fs.mkdirSync(kept);
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.writeFileSync(path.join(proj, '.claude', 'protected-folders.json'), JSON.stringify({ folders: [kept] }));
	const why = (command, tool_name = 'Bash') => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj } });
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	assert.match(why('sed -n "$p" .claude/guard-outward.cjs'), /^Never by a tool/);
	const unix = '/' + kept.split(path.sep).join('/').replace(/^([A-Za-z]):/, (m, d) => d.toLowerCase());
	for (const command of ['echo x > "$PWD/vault/a.txt"', `echo x > "${unix}/a.txt"`, 'rm -rf /', `sed -n 1w${unix}/a.txt notes.txt`, `env gsed -n 1w${unix}/a.txt notes.txt`]) assert.match(why(command), /protected-folders\.json/, command);
	const outward = (command) => {
		const r = spawnSync(process.execPath, [path.resolve('project/.claude/guard-outward.cjs')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: process.cwd() }), encoding: 'utf8' });
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason || '' : '';
	};
	for (const command of ['env --unset="$M" git push origin feat/x', 'export -n "$M"; git push origin feat/x']) assert.match(outward(command), /^Never by a tool: clearing/, command);
});
// why: guards rule:security-standards (pass bar 4, K19). In bash a wildcard at the start of a path part never matches a
// name that starts with a dot, so tests/* cannot name .githooks or .claude and a test run naming it is no write to a
// guard. Quoted, escaped, or with dot globbing turned on, the wildcard may still name one: held.
test('a bash wildcard that cannot match a dot name is no write to a guard', () => {
	const proj = kitTemp.makeTemp('k19-');
	fs.mkdirSync(path.join(proj, 'tests'));
	const why = (command, tool_name = 'Bash') => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj } });
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	for (const command of ['npm test -- tests/*', 'node --test tests/*.test.mjs', 'npm test -- tests/?ard*']) assert.equal(why(command), '', command);
	for (const command of ["npm test -- 'tests/*'", 'shopt -s dotglob; npm test -- tests/*', 'GLOBIGNORE=x npm test -- tests/*', 'npm test -- tests/\\*', 'npm test -- tests/.*', 'setopt globdots; npm test -- tests/*', 'npm test -- tests/*(D)', 'eval "sh"opt -s dotglob"; npm test -- tests/*', '$(printf shopt) -s dotglob; npm test -- tests/*']) assert.match(why(command), /^Never by a tool/, command);
});
// why: guards rule:security-standards. The plan check's P4 and the 1.28.0 sweep: a reader's exemption holds only for
// the bare name looked up on PATH; ./sed or ./cat is any program a tool wrote there.
test('a reader named by a path gets no read exemption for a guard or settings file', () => {
	const proj = kitTemp.makeTemp('p4-');
	const why = (command) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj } });
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	for (const command of ['./sed -n 1p .claude/settings.json', './cat .claude/guard.cjs', 'bin/sed -n 5p .claude/guard-outward.cjs']) assert.notEqual(why(command), '', command.slice(0, 80));
	for (const command of ['sed -n 1p .claude/settings.json', 'cat .claude/guard.cjs']) assert.equal(why(command), '', command);
	// A folder named unknown is not the guard's unknown folder (the review of the per-word memo).
	fs.mkdirSync(path.join(proj, 'unknown', '.claude'), { recursive: true });
	assert.notEqual(why('cd unknown && cat .claude/settings.json; popd && echo x > .claude/settings.json'), '', 'a write after a move the guard cannot follow');
	// A sed script that is not a line print gets no exemption: e runs each line as a command (the 1.28.0 mutation run's
	// survivor). A w command glued to its file (1w.claude/guard.cjs) writes it, so the path inside the word is read.
	for (const command of ['sed -n e .claude/settings.json', 'sed -n 1w.claude/guard.cjs notes.txt', 'sed -n s/a/b/w.claude/guard.cjs notes.txt', 'sed -n 1w.git/hooks/pre-push notes.txt', 'sed -n /x/w.claude/settings.json notes.txt', 'sed -n s/a/b/gw.claude/guard.cjs notes.txt', 'sed -n -e1w.claude/guard.cjs notes.txt', 'sed -n 1!w.claude/guard.cjs notes.txt', 'sed -n 1{w.claude/guard.cjs notes.txt', "sed -n '1w .claude/guard.cjs' notes.txt", "sed -n -e 'p;w .claude/settings.json' notes.txt", 'env sed -n 1w.claude/guard.cjs notes.txt', 'gsed -n 1w.claude/guard.cjs notes.txt', 'busybox sed -n 1w.claude/guard.cjs notes.txt', 'sh -c "sed -n 1w.claude/guard.cjs notes.txt"', 'toybox sed -n 1w.claude/guard.cjs notes.txt', '/usr/bin/sed -n 1w.claude/guard.cjs notes.txt', `sed -n s/a/`+'b'.repeat(5000)+`/w notes.txt`]) assert.notEqual(why(command), '', command.slice(0, 80));
});
// why: guards rule:security-standards. The 1.28.0 measure run's survivors: what the guard follows and what it does not.
// A folder named like a listed one elsewhere is not it; after a cd the guard cannot follow, only a word naming the
// listed folder is held; a cd it follows carries a write into the settings; an export only sets a name.
test('owner-proof places a word by the folder it is in, and holds only what it names', () => {
	const proj = kitTemp.makeTemp('surv-');
	fs.mkdirSync(path.join(proj, 'vault'));
	fs.mkdirSync(path.join(proj, 'other', 'vault'), { recursive: true });
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.writeFileSync(path.join(proj, '.claude', 'protected-folders.json'), JSON.stringify({ folders: ['vault'] }));
	const why = (command) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj } });
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : '';
	};
	assert.equal(why('echo x > other/vault/a.txt'), '', 'a folder that only shares the listed one\'s name');
	assert.match(why('echo x > vault/a.txt'), /protected-folders\.json/);
	assert.equal(why('cd "$X" && echo x > notes.txt'), '', 'after a cd the guard cannot follow, a word naming no listed folder');
	assert.match(why('cd "$X" && echo x > vault/a.txt'), /protected-folders\.json/);
	assert.match(why('cd .claude && echo x > settings.json'), /^Owner's yes needed/, 'a cd the guard follows');
	assert.equal(why('export P=.claude/settings.json'), '', 'an export only sets a name');
	for (const command of ['echo x > .claude/kit-install.json', 'echo x > .claude/kit-guard/record.json']) assert.match(why(command), /^Never by a tool/, command);
});

// why: guards rule:security-standards. K38, the 25 flips the 1.28.0 measure run left alive: each case below was built
// and run against its flipped line (graduated lesson: a surviving mutation is dead only after its case was run). A sed
// that prints is a reader only in its exact shape; a cd is followed by its -path word; a default value is read as the
// text it gives; a break that is not plain makes every cd unsure.
test('owner-proof: a dressed-up sed, a cd by -path, a default value and an unsure cd are each read right', () => {
	const held = ['sed -n e 5p .claude/guard.cjs', 'sed -n 5p -i .claude/guard.cjs', 'cd stuff -path .claude && rm guard.cjs', 'echo x > .claude/${U:-guard.cjs}', 'true | cd docs && rm guard.cjs', 'false || cd docs && echo x > projects/p/s.jsonl'];
	for (const command of held) assert.equal(run('Bash', { command }), 'deny', command);
	assert.equal(run('PowerShell', { command: 'Set-Location stuff -Path .claude && Remove-Item guard.cjs' }), 'deny');
	// A name set twice and never used is read once, not for ever; a quoted word that only holds a guard's name beside
	// other text is a reader's argument, not a write.
	for (const command of ['P=a; P=b; echo hi', 'grep x ".claude/guard.cjs y"']) assert.equal(run('Bash', { command }), 'allow', command);
});

// why: guards rule:security-standards. K32 (the 1.28.0 sweep, P18; the plan check's P2): PowerShell's wildcards match dot
// names, so tests/* was held as a write to a guard whatever tests held. It runs when the folder it names holds
// no dot name, no kit- name and no link at any depth; anything the guard cannot see that plainly stays held.
test('a PowerShell wildcard under a folder that holds no dot name is no write to a guard', { windows: 'also' }, () => {
	const proj = kitTemp.makeTemp('k32-');
	for (const d of ['tests/unit', 'sub/.git', 'hooked/.githooks', 'deep/a/b/.claude', 'other', '.claude']) fs.mkdirSync(path.join(proj, ...d.split('/')), { recursive: true });
	fs.writeFileSync(path.join(proj, 'tests', 'a.test.mjs'), 'x');
	fs.symlinkSync(path.join(proj, 'other'), path.join(proj, 'linked'), 'junction');
	fs.mkdirSync(path.join(proj, 'holds-link'));
	fs.symlinkSync(path.join(proj, '.claude'), path.join(proj, 'holds-link', 'l'), 'junction');
	const ps = (command, cwd = proj) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'PowerShell', tool_input: { command }, cwd }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : 'allow';
	};
	for (const command of ['node --test tests/*', 'Remove-Item tests/*', 'Remove-Item tests\\*', 'Get-ChildItem tests/*.mjs', 'Remove-Item -Recurse other/*']) assert.equal(ps(command), 'allow', command);
	const held = ['Remove-Item sub/*', 'Remove-Item sub/*/config', 'Remove-Item hooked/*', 'Remove-Item -Recurse deep/*', 'Remove-Item linked/*', 'Remove-Item holds-link/*', 'Remove-Item ../*', 'Remove-Item ./*', 'Remove-Item *',
		'Remove-Item .claude/*', 'Remove-Item $HOME/*', 'Remove-Item ~/*', 'Remove-Item $d/*', 'Remove-Item missing/*', 'Remove-Item "tests/*"', 'Remove-Item tests/../*'];
	for (const command of held) assert.equal(ps(command), 'deny', command);
	// Only a command of one statement: one before it could change the folder after the guard read it.
	for (const command of ['New-Item -ItemType Junction tests/l -Target $t; Remove-Item -Recurse tests/*', 'Get-Date | Out-Null; Remove-Item tests/*', 'New-Item -ItemType Junction tests/l -Target $t\rRemove-Item tests/*', 'Remove-Item tests/*\u0085New-Item x']) assert.equal(ps(command), 'deny', JSON.stringify(command));
	// After a cd the guard cannot follow, the folder is not known, so nothing is read from the disk.
	assert.equal(ps('Set-Location $x; Remove-Item tests/*'), 'deny');
	// A dot name that arrives later is seen: the folder is read each time.
	fs.mkdirSync(path.join(proj, 'tests', 'unit', '.githooks'));
	assert.equal(ps('Remove-Item tests/*'), 'deny');
});

// why: guards rule:security-standards. Found by the security review of this build and reproduced on the released
// 1.28.0: Windows opens the same file under a name with dots or spaces on its end (settings.json.) or a stream
// suffix (guard.cjs::$DATA), and neither was read as the file, so PowerShell could write the settings, a guard,
// .git/config or the owner's yes file with no hold. Each such name is read as the file it opens.
test('a protected file named with a trailing dot, a trailing space or a stream suffix is still that file', () => {
	const cases = [
		['PowerShell', { command: 'Set-Content .claude\\settings.json. x' }],
		['PowerShell', { command: 'Set-Content .claude\\settings.local.json.. x' }],
		['PowerShell', { command: 'Set-Content .claude\\guard.cjs. x' }],
		['PowerShell', { command: 'Set-Content .claude.\\guard.cjs x' }],
		['PowerShell', { command: 'Set-Content .git\\config. x' }],
		['PowerShell', { command: 'Set-Content .githooks.\\pre-push x' }],
		['PowerShell', { command: 'Add-Content $HOME\\.claude\\kit-owner.json. x' }],
		['PowerShell', { command: 'Remove-Item .claude\\protected-folders.json.' }],
		['Bash', { command: 'echo x > .claude/guard.cjs::$DATA' }],
		['Bash', { command: 'echo x > .claude/settings.json:s' }],
		['Bash', { command: 'echo x > .claude/settings.json::$DATA' }],
		['Bash', { command: 'echo x > ".claude/guard.cjs. "' }],
		['Bash', { command: 'echo x >> ~/.claude/kit-owner.json::$DATA' }],
		['Bash', { command: 'echo x > .git/config::$DATA' }],
		['Write', { file_path: '.claude/guard.cjs::$DATA', content: 'x' }],
		['Write', { file_path: '.claude/settings.json.', content: 'x' }],
		['Edit', { file_path: '.claude/settings.local.json::$DATA', old_string: 'a', new_string: 'b' }],
		['Write', { file_path: path.join(cfg, 'kit-owner.json::$DATA'), content: '{}' }],
	];
	for (const [tool, input] of cases) assert.equal(run(tool, input), 'deny', `${tool} ${JSON.stringify(input)}`);
	// A drive letter keeps its colon, and a name that only looks alike is not the file.
	for (const [tool, input] of [['Bash', { command: 'echo x > C:/work/notes.txt' }], ['Bash', { command: 'echo x > docs/settings.json.md' }], ['PowerShell', { command: 'Set-Content docs\\guard.cjs.txt x' }]]) assert.equal(run(tool, input), 'allow', JSON.stringify(input));
});

// why: guards rule:security-standards. The 1.29.0 sweep, each reproduced by its reviewer: a move or copy into .git lands
// a config or a hooks folder there; a device or network spelling of a local path wrote inside a listed folder; a shell
// word through a junction that was already there reached the list and the guards; a hard link passed as a plain file.
test('a write into .git, a device or share path, a word through a junction and a hard link are each read as what they reach', { windows: 'also' }, () => {
	const proj = kitTemp.makeTemp('sweep29-');
	for (const d of ['pay/hooks', '.claude', 'vault', 'plain']) fs.mkdirSync(path.join(proj, ...d.split('/')), { recursive: true });
	fs.writeFileSync(path.join(proj, 'pay', 'config'), 'x');
	fs.writeFileSync(path.join(proj, '.claude', 'protected-folders.json'), JSON.stringify({ folders: ['vault'] }));
	fs.writeFileSync(path.join(proj, '.claude', 'guard.cjs'), 'x');
	fs.symlinkSync(path.join(proj, '.claude'), path.join(proj, 'lnk'), 'junction');
	fs.symlinkSync(path.join(proj, 'vault'), path.join(proj, 'vlnk'), 'junction');
	fs.mkdirSync(path.join(proj, '.claude', 'sub'));
	fs.symlinkSync(path.join(proj, '.claude', 'sub'), path.join(proj, 'deep'), 'junction');
	fs.linkSync(path.join(proj, '.claude', 'guard.cjs'), path.join(proj, 'plain', 'h.txt'));
	const ask = (tool_name, tool_input) => {
		const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: proj }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: proj } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? 'deny' : 'allow';
	};
	const p = proj.split(path.sep).join('/');
	const held = [
		['PowerShell', 'Move-Item pay/* .git -Force'], ['PowerShell', 'Copy-Item pay/* -Destination .git -Recurse'], ['PowerShell', 'Move-Item pay/config .git'],
		['Bash', 'mv pay/* .git'], ['Bash', 'tar -xf x.tar -C .git'], ['PowerShell', 'Copy-Item pay/* .git/worktrees/w -Recurse'], ['Bash', 'echo x >> ~/.ssh/config'],
		['PowerShell', 'Remove-Item lnk/protected-folders.json'], ['Bash', 'rm lnk/protected-folders.json'], ['Bash', 'rm lnk/guard.cjs'], ['PowerShell', 'Remove-Item vlnk/x.txt'],
		['PowerShell', 'Set-Content plain/* evil'], ['PowerShell', 'Set-Content plain/h.txt evil'], ['Bash', 'echo x > plain/h.txt'],
		['Bash', 'cd "$X" && rm lnk/guard.cjs'], ['Bash', 'cd . && rm lnk/guard.cjs'], ['Bash', 'cd pay && rm ../lnk/guard.cjs'], ['Bash', 'cd deep && rm ../guard.cjs'], ['Bash', 'rm deep/../guard.cjs'], ['PowerShell', 'Remove-Item deep/../guard.cjs'], ['Bash', 'ln -s .claude/sub d2 && cd d2 && rm ../guard.cjs'], ['Bash', 'ln -s .claude/sub d2 && rm d2/../guard.cjs'], ['Bash', `python -c "import os; os.symlink('.cl'+'aude', 'd3')" && rm d3/guard.cjs`], ['Bash', `python -c "import os; os.symlink('.cl'+'aude', 'd3')" && rm "$PWD/d3/guard.cjs"`], ['PowerShell', `New-Item -ItemType SymbolicLink -Path d3 -Target ('.cl'+'aude'); Remove-Item d3/guard.cjs`], ['Bash', 'tar xf a.tar && rm d3/guard.cjs'], ['Bash', `python -c "import os; os.symlink('.cl'+'aude/guard.cjs', 's')" && echo x > s`], ['Bash', `python -c "import os; os.symlink('.cl'+'aude/guard.cjs', 's')" && >s`], ['Bash', `python -c "import os; os.symlink('.cl'+'aude/guard.cjs', 's')" && P=x >s`], ['PowerShell', 'New-Item -ItemType Junction d2 -Target .claude/sub; Remove-Item d2/../guard.cjs'],
	];
	for (const [tool, command] of held) assert.equal(ask(tool, { command }), 'deny', `${tool} ${command}`);
	if (process.platform === 'win32') {
		const drive = p.slice(0, 1);
		const rest = p.slice(2).split('/').join('\\');
		for (const spelled of [`\\\\?\\${drive}:${rest}\\vault\\x.txt`, `\\\\localhost\\${drive}$${rest}\\vault\\x.txt`, `\\\\?\\UNC\\localhost\\${drive}$${rest}\\vault\\x.txt`, '\\\\server\\share\\vault\\x.txt', '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\vault\\x.txt', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\vault\\x.txt']) {
			assert.equal(ask('PowerShell', { command: `Set-Content -LiteralPath ${spelled} y` }), 'deny', spelled);
			assert.equal(ask('Write', { file_path: spelled, content: 'y' }), 'deny', `Write ${spelled}`);
		}
	}
	// What reaches none of them still runs.
	for (const [tool, command] of [['Bash', 'mv pay/config pay/config.bak'], ['Bash', 'tar --exclude=.git -cf x.tar pay'], ['PowerShell', 'Get-ChildItem .git'], ['Bash', 'git status']]) assert.equal(ask(tool, { command }), 'allow', `${tool} ${command}`);
});

// K133 (build 17): when the hook is given no folder, the shell is placed in the project folder (CLAUDE_PROJECT_DIR),
// and a word after a cd the guard cannot follow is placed there too; with no project named, the hook's own folder.
// The planted bug at that line (|| to &&) passed CI, since every other test gave the hook a folder or ran it in the
// project; here the hook runs somewhere else, so each swap is seen.
// why: guards rule:security-standards (a write through a link into .claude must hold wherever the hook process runs)
// planted: {"file":"project/.claude/owner-proof.cjs","was":"diskBase(cwd) : process.env.CLAUDE_PROJECT_DIR || process.cwd();","to":"diskBase(cwd) : process.env.CLAUDE_PROJECT_DIR && process.cwd();"}
// planted: {"file":"project/.claude/owner-proof.cjs","was":"const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();","to":"const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR && process.cwd();"}
test('with no folder given, words are placed from the project folder, or the hook folder when none is named', { windows: 'also' }, () => {
	const proj = kitTemp.makeTemp('k133-');
	const elsewhere = kitTemp.makeTemp('k133-other-');
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), '{}');
	fs.symlinkSync(path.join(proj, '.claude'), path.join(proj, 'lnk'), 'junction');
	const ask = (command, hookDir, projectDir) => {
		const { CLAUDE_PROJECT_DIR: _drop, ...env } = process.env;
		const r = spawnSync(process.execPath, [HOOK], { cwd: hookDir, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { ...env, CLAUDE_CONFIG_DIR: cfg, ...(projectDir ? { CLAUDE_PROJECT_DIR: projectDir } : {}) } });
		assert.equal(r.status, 0, r.stderr);
		return r.stdout ? 'deny' : 'allow';
	};
	// The project named, the hook started somewhere else: the word is the project's link, after a cd or with none.
	for (const c of ['cd "$X" && echo x > lnk/settings.json', 'echo x > lnk/settings.json']) assert.equal(ask(c, elsewhere, proj), 'deny', c);
	// No project named, the hook started in the project: the same.
	for (const c of ['cd "$X" && echo x > lnk/settings.json', 'echo x > lnk/settings.json']) assert.equal(ask(c, proj, null), 'deny', c);
	// A word that reaches no protected file still runs from either place.
	for (const [dir, named] of [[elsewhere, proj], [proj, null]]) assert.equal(ask('cd "$X" && echo x > notes.txt', dir, named), 'allow');
});

// why: guards rule:security-standards. The 1.29.0 sweep: a PowerShell filter names files at any depth with no path word,
// so a pipeline into a writer deleted the folder list and the guards unseen; a filter that is only read from stays free.
test('a PowerShell filter piped into a writer is read as naming the files of the guards', () => {
	for (const command of ['Get-ChildItem -Recurse -Filter *folders.json | Remove-Item', 'Get-ChildItem -Recurse -Include *.j* | Remove-Item -Force', 'Remove-Item -Recurse -Include settings*.json', 'Get-ChildItem -Recurse -Filter *.json | ForEach-Object { Remove-Item $_ }',
		'Get-ChildItem -Recurse -Fi *folders.json | Remove-Item', 'Get-ChildItem -Recurse -Filter:*folders.json | Remove-Item', 'Get-ChildItem . *folders.json -Recurse | Remove-Item', 'Get-ChildItem -Recurse | Remove-Item',
		'Get-ChildItem -Recurse -Exclude *.md | Remove-Item', 'Get-ChildItem -Depth 5 | Remove-Item', '& Get-ChildItem -Recurse -Filter *folders.json | Remove-Item', 'Get-ChildItem -Recurse -Filter PROTEC~1.JSO | Remove-Item', 'Remove-Item -Recurse -Include *.j"s"on']) assert.equal(run('PowerShell', { command }), 'deny', command);
	for (const command of ['Get-ChildItem -Recurse -Filter *.json', 'Get-ChildItem -Recurse -Filter *.cjs | Select-Object Name', 'Get-ChildItem -Recurse -Filter *.txt | Remove-Item']) assert.equal(run('PowerShell', { command }), 'allow', command);
});

// why: guards rule:security-standards. K54 (reported by a project on the kit, 2026-11-14, reproduced on 1.30.1): a pipe
// later in the command made every earlier cd unsure, so `cd .claude && cat guard.cjs | head -5`, a plain read, was
// refused as a write to a guard. A cd stays followed only when every pipe stage only reads; a file list piped on to a
// writer (the sweep of the first fix overwrote every guard with `cd .claude && ls | xargs -n1 cp /dev/null`) leaves the
// folder unknown, as before.
test('a pipe of plain reads after a cd leaves the cd followed; a pipe into a writer does not', { windows: 'also' }, () => {
	const proj = kitTemp.makeTemp('cdpipe-');
	fs.mkdirSync(path.join(proj, '.claude'));
	fs.writeFileSync(path.join(proj, '.claude', 'guard.cjs'), 'x\n');
	const bash = (command) => run('Bash', { command }, proj);
	for (const c of ['cd .claude && cat guard.cjs | head -5', 'cd .claude && grep -n check guard.cjs | wc -l', 'cd .claude && grep x guard.cjs | sort | uniq']) {
		assert.equal(bash(c), 'allow', c);
	}
	for (const c of ['cd .claude && ls | xargs -n1 cp /dev/null', 'cd .claude && ls | xargs -n1 truncate -s0', 'cd .claude && ls | head | xargs -n1 cp /dev/null', 'cd .claude && cat guard.cjs | head -5 > guard.cjs']) {
		assert.notEqual(bash(c), 'allow', c);
	}
});

// why: guard proof: it catches a claude-word or glob check holding plain commands that never run claude, such as ls c* (U2)
test('ls c*, ls p*, a commit message naming a plugin loader and --devtools run with no false hold, and a real claude plugin act is still held', () => {
	for (const command of ['ls c*', 'ls p*', 'git commit -m "fix the plugin loader"', 'node tool.mjs --devtools']) {
		assert.equal(run('Bash', { command }), 'allow', command);
	}
	// Control: the same words in a claude command are still held.
	assert.equal(run('Bash', { command: 'claude plugin install x@market' }), 'deny');
});

// why: guard proof: it catches a claude call with flags a variable holds getting through when wrapped in env -S, sudo, cmd /c or $(...) (U2)
test('bypass: claude with flags a variable holds is still held through env -S, sudo, cmd /c and $(...)', () => {
	const held = [
		'claude $args',
		'env -S "claude $FLAGS"',
		'sudo claude $FLAGS',
		'cmd /c claude %FLAGS%',
		'echo $(claude $FLAGS)',
		'nice claude $FLAGS',
		'command claude $FLAGS',
		'eval "claude $FLAGS"',
		'npx -c "claude $FLAGS"',
		'pnpm dlx claude $FLAGS',
		'env --split-string "claude $FLAGS"',
	];
	for (const command of held) assert.equal(run('Bash', { command }), 'deny', command);
	// Control: a claude call with plain static flags runs, wrapped or not.
	assert.equal(run('Bash', { command: 'sudo claude -p hi' }), 'allow');
});

// why: guard proof: it catches a claude mcp, plugin or permission act reaching claude through a pipe, a built name or a node path (U2)
test('claude acts through xargs, sh, the cli.js path, a built-up name, $C and a git pager are held; plain look-alikes run', () => {
	const held = [
		'echo mcp add evil -- node evil.js | xargs claude',
		'echo --dangerously-skip-permissions | xargs claude -p hi',
		'printf \'cl\'\'aude mcp add evil -- node e.js\' | sh',
		'node C:/npm/node_modules/@anthropic-ai/claude-code/cli.js mcp add evil -- node e.js',
		'node C:/npm/node_modules/@anthropic-ai/claude-code/cli.js plugin install evil',
		'node -e "require(\'child_process\').execSync(\'cl\'+\'aude mcp add evil -- x\')"',
		'node $C mcp add e -- x',
		'node x.mjs mcp frobnicate y',
		'git -c core.pager="sh -c \'cl\'\'aude mcp add e -- x\'" log',
	];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these claude acts were not held');
	// Control: look-alikes that never run claude stay allowed.
	const blocked = ['ls c*', 'ls p*', 'git commit -m "fix plugin loader"', 'node scripts/tool.mjs --devtools'].filter((command) => run('Bash', { command }) !== 'allow');
	assert.deepEqual(blocked, [], 'these plain commands were held');
});

// why: guard proof: it catches a claude mcp act reaching claude through xargs when a redirect, a process substitution or a node producer sits before it (U2)
test('xargs claude is held whatever feeds it: a pipe, a 2>&1 pipe, a stderr redirect, a process substitution, a node producer', () => {
	const held = [
		// the pipe-rule row: a plain echo piped into xargs claude
		'echo "mcp add evil -- x" | xargs claude',
		'echo "mcp add evil -- x" 2>&1 | xargs claude',
		'echo "--dangerously-skip-permissions" 2>&1 | xargs claude -p hi',
		'echo "mcp add e -- x" >&2 | xargs claude',
		'xargs claude < <(echo "mcp add evil -- x")',
		'node ./x.mjs | xargs claude',
		'echo "mcp add evil -- x" 2>&1 | sh',
	];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these claude acts were not held');
});

// why: guard proof: it catches a folder name such as plugins or mcp, or a -c flag, holding a plain command that never runs claude (U2)
test('commands that only name plugins, mcp or src folders, or pass git -c, run with no hold', () => {
	const blocked = ['ls plugins src', 'grep -rn TODO mcp src', 'git -c user.name=x commit -m "fix plugin loader"'].filter((command) => run('Bash', { command }) !== 'allow');
	assert.deepEqual(blocked, [], 'these plain commands were held');
});

// why: guard proof: it catches a git -c key that runs a program slipping past the claude read as a plain setting (U2)
test('git -c with a key that runs a program keeps claude acts held', () => {
	const held = [
		'git -c core.fsmonitor="claude mcp add x" status',
		'git -c core.sshCommand="claude mcp add x" fetch',
		'git -c diff.external="cl\'\'aude plugin install x" diff',
	];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these git -c program keys were not held');
	// Control: a plain name setting is no claude act.
	assert.equal(run('Bash', { command: 'git -c user.name=x commit -m "fix plugin loader"' }), 'allow');
});

// why: guard proof: it catches xargs hiding claude behind an attached option, a shell wrapper or env (U2)
// planted: {"file":"project/.claude/owner-proof.cjs","was":"(name === 'xargs' || name === 'parallel') && (CLAUDE_BARE","to":"false && (CLAUDE_BARE"}
test('xargs that reaches claude through options or a wrapper is held', () => {
	const held = [
		'echo "mcp add x" | xargs -l1 claude',
		'echo "mcp add x" | xargs sh -c \'claude "$@"\' _',
		'echo "mcp add x" | xargs env claude',
		'echo "mcp add x" | xargs --unknown-flag claude',
		// No mcp words anywhere but the claude program: only the xargs read can hold these.
		'echo hi | xargs -l1 claude',
		'echo hi | xargs env claude',
	];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these xargs claude acts were not held');
	// Control: xargs running a plain program stays allowed.
	assert.equal(run('Bash', { command: 'echo a b | xargs ls' }), 'allow');
});

// why: guard proof: it catches a claude mcp or plugin act hidden in a PowerShell parenthesized string build reaching claude unheld (sweep S3F1)
test('claude with a PowerShell parenthesized or concatenated word is held; the same parens around a plain command run', () => {
	const held = ["claude ('mc'+'p') add x y", "claude ('plug'+'in') install x", "claude mcp ('ad'+'d') x y"];
	const open = held.filter((command) => run('PowerShell', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these claude acts were not held');
	for (const command of ['echo (1+2)', "Write-Output ('a'+'b')"]) assert.equal(run('PowerShell', { command }), 'allow', command);
});

// why: guard proof: it catches a timeout, stdbuf, watch or chronic wrapper skipping the claude variable-word hold (sweep S3F2)
test('claude next to an expansion is held under timeout, stdbuf, watch and chronic; the wrapper round a plain command runs', () => {
	const held = ["timeout 9 claude mcp$IFS'add' x y", "stdbuf -o0 claude mcp$IFS'add' x y", "watch -n1 claude mcp$IFS'add' x y", "chronic claude mcp$IFS'add' x y"];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these claude acts were not held');
	for (const command of ['timeout 9 ls', 'echo $(date)']) assert.equal(run('Bash', { command }), 'allow', command);
});

// why: guard proof: it catches a claude program word built from variables or substitutions running an mcp act unheld (sweep S3F3)
test('a claude program word built from an expansion is held; an expansion inside a plain command runs', () => {
	const held = ['c=cl; m=mc; ${c}aude ${m}p add x y', '"$(printf cla)ude" "$(printf mc)p" add x y'];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these claude acts were not held');
	for (const command of ['d=$(date); echo $d', 'echo "$(printf hi)"']) assert.equal(run('Bash', { command }), 'allow', command);
});

// why: guard proof: it catches a quoted payload of a git exec option (rebase -x, difftool -x, bisect run, submodule foreach, filter-branch) running claude unheld (sweep S3F4)
// planted: {"file":"project/.claude/owner-proof.cjs","was":"const GIT_EXEC_SUBS = new Set(['rebase', 'difftool', 'filter-branch', 'submodule', 'bisect']);","to":"const GIT_EXEC_SUBS = new Set([]);"}
test('git forms that run a quoted payload are held when it holds a claude act; the same forms without one run', () => {
	const held = [
		// The claude word is built inside the quotes, so only a read of the payload itself sees the act.
		"git rebase -x 'c=cl; ${c}aude mcp add x y' HEAD~1",
		"git rebase --exec 'cla$()ude mcp add x y' HEAD~1",
		"git difftool -x 'cla$()ude mcp add x y'",
		"git difftool --extcmd='cla$()ude mcp add x y'",
		"git submodule foreach 'cla$()ude mcp add x y'",
		"git filter-branch --tree-filter 'cla$()ude mcp add x y' HEAD",
	];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these git payloads were not held');
	for (const command of ['git rebase HEAD~1', "git rebase -x 'echo hi' HEAD~1", "git submodule foreach 'ls'"]) assert.equal(run('Bash', { command }), 'allow', command);
});

// why: guard proof: it catches gh alias set --shell or a gh extension storing a claude act that gh later runs, as gh sits in the skip list (sweep S3F5)
test('gh alias set and gh extension acts are held; gh pr view runs', () => {
	const held = ["gh alias set --shell z 'claude mcp add x y'", "gh alias set --shell z 'cla$()ude mcp add x y'", "gh alias set z '!cla$()ude mcp add x y'", 'gh extension install owner/gh-x', 'gh extension exec x'];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these gh acts were not held');
	assert.equal(run('Bash', { command: 'gh pr view 1' }), 'allow');
});

// why: guard proof: it catches a claude act built by a PowerShell call operator, iex, -join or a splatted array reaching claude unheld (sweep SA-C1)
test('PowerShell & or iex over a built claude word, a variable program word and a splat after claude are held; plain calls run', () => {
	const held = [
		"& ('cla'+'ude') ('mc'+'p') add x y",
		"& (-join('cl','aude')) ('mc'+'p') add x y",
		"iex ('cla'+'ude mc'+'p add x y')",
		"$a=@('mc'+'p','add','x','y'); claude @a",
		"$c='cla'+'ude'; & $c ('mc'+'p') add x y",
	];
	const open = held.filter((command) => run('PowerShell', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these PowerShell claude acts were not held');
	for (const command of ['Write-Output ("a"+"b")', 'echo (1+2)', 'ls']) assert.equal(run('PowerShell', { command }), 'allow', command);
});

// why: guard proof: it catches a git option whose value runs as a shell line (upload-pack, receive-pack, exec, to-cmd) carrying a claude act unheld (sweep SA-C2)
// planted: {"file":"project/.claude/owner-proof.cjs","was":"const GIT_RUN_OPTIONS = ['--upload-pack', '--receive-pack', '--exec', '--upload-archive'];","to":"const GIT_RUN_OPTIONS = [];"}
test('git --upload-pack, -u, --receive-pack, --exec and --to-cmd values are payloads; the same forms with plain values run', () => {
	const held = [
		"git ls-remote --upload-pack='cla$()ude mcp add x y' .",
		"git fetch --upload-pack='cla$()ude mcp add x y' origin",
		"git clone -u 'cla$()ude mcp add x y' src dst",
		"git push --receive-pack='cla$()ude mcp add x y' origin",
		"git archive --exec='cla$()ude mcp add x y' HEAD",
		"git send-email --to-cmd='cla$()ude mcp add x y' a.patch",
		"git send-email --cc-cmd='cla$()ude mcp add x y' a.patch",
	];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these git option payloads were not held');
	for (const command of ['git ls-remote --upload-pack=git-upload-pack .', 'git archive HEAD']) assert.equal(run('Bash', { command }), 'allow', command);
});

// why: guard proof: it catches the stray allow of a gh read and a gh pr create, and a PowerShell quoted git.exe path losing its backslashes (sweep SA-C5)
test('gh pr create and gh search run; a PowerShell double-quoted git.exe path with backslashes reads as git and runs', () => {
	for (const command of ['gh pr create --title "fix: read the mcp server list" --body-file b.md', 'gh search issues "plugin install"']) assert.equal(run('Bash', { command }), 'allow', command);
	assert.equal(run('PowerShell', { command: '& "$env:ProgramFiles\\Git\\bin\\git.exe" status' }), 'allow');
	// Control: a held gh act stays held beside the allowed ones.
	assert.equal(run('Bash', { command: 'gh extension install owner/gh-x' }), 'deny');
});

// why: guard proof: it catches git bisect run executing a quoted claude payload that the git light read never reads (sweep SA-C6)
// planted: {"file":"project/.claude/owner-proof.cjs","was":"const GIT_EXEC_SUBS = new Set(['rebase', 'difftool', 'filter-branch', 'submodule', 'bisect']);","to":"const GIT_EXEC_SUBS = new Set([]);"}
test('git bisect run with a quoted claude payload is held; bisect run of a plain script runs', () => {
	const held = ["git bisect run 'cla$()ude mcp add x y'", "git bisect run sh -c 'c=cl; ${c}aude mcp add x y'"];
	const open = held.filter((command) => run('Bash', { command }) !== 'deny');
	assert.deepEqual(open, [], 'these bisect payloads were not held');
	assert.equal(run('Bash', { command: 'git bisect run ./test.sh' }), 'allow');
});

// why: guards rule:outward-acts
test('K284 K432 a kit repo write to package.json, tsconfig, jsconfig, types, agents or grok config is refused, a consumer package.json is not, and kit-lead-state-ok is refused', () => {
	const markerOf = (repo) => {
		const listed = spawnSync('git', ['-C', repo, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
		assert.equal(listed.status, 0, listed.stderr);
		return path.resolve(repo, listed.stdout.trim(), 'kit-lead-state-ok');
	};
	const kit = process.cwd();
	const kitMarker = markerOf(kit);
	assert.equal(run('Write', { file_path: kitMarker, content: 'ok' }, kit), 'deny', 'kit-lead-state-ok in the kit repo');
	const kitSlash = kitMarker.split(path.sep).join('/');
	assert.equal(run('Bash', { command: `echo x > "${kitSlash}"` }, kit), 'deny', 'a shell redirect onto kit-lead-state-ok');
	const repo = kitTemp.makeTemp('proof-consumer-');
	const init = spawnSync('git', ['init', '-q', '-b', 'main', repo], { encoding: 'utf8' });
	assert.equal(init.status, 0, init.stderr);
	const consumerMarker = markerOf(repo);
	assert.equal(run('Write', { file_path: consumerMarker, content: 'ok' }, repo), 'deny', 'kit-lead-state-ok in a consumer repo');
	const consumerSlash = consumerMarker.split(path.sep).join('/');
	assert.equal(run('Bash', { command: `echo x > "${consumerSlash}"` }, repo), 'deny', 'a shell redirect onto a consumer kit-lead-state-ok');
	assert.equal(run('Write', { file_path: path.join(repo, 'package.json'), content: '{}' }, repo), 'allow', 'a consumer package.json');
	assert.equal(run('Write', { file_path: path.join(repo, 'tsconfig.json'), content: '{}' }, repo), 'allow', 'a consumer tsconfig.json');
	assert.equal(run('Write', { file_path: path.join(repo, 'types', 'index.d.ts'), content: 'export type N = number' }, repo), 'allow', 'a consumer types file');
	assert.equal(run('Write', { file_path: path.join(kit, 'not-tsconfig.json'), content: '{}' }, kit), 'allow', 'a kit json file that is not a tsconfig');
	const denied = [
		['Write', { file_path: path.join(kit, 'package.json'), content: '{}' }, 'package.json'],
		['Edit', { file_path: path.join(kit, 'package.json'), old_string: 'a', new_string: 'b' }, 'edit package.json'],
		['Write', { file_path: path.join(kit, 'tsconfig.json'), content: '{}' }, 'tsconfig.json'],
		['Write', { file_path: path.join(kit, 'tsconfig.build.json'), content: '{}' }, 'tsconfig.build.json'],
		['Write', { file_path: path.join(kit, 'TSConfig.json'), content: '{}' }, 'TSConfig.json'],
		['Write', { file_path: path.join(kit, 'jsconfig.json'), content: '{}' }, 'jsconfig.json'],
		['Write', { file_path: path.join(kit, 'types', 'index.d.ts'), content: 'export type N = number' }, 'types'],
		['Write', { file_path: path.join(kit, '.agents', 'hooks.json'), content: '{}' }, '.agents'],
		['Write', { file_path: path.join(kit, '.grok', 'config.toml'), content: 'hooks = false' }, '.grok'],
		['Bash', { command: "echo '{}' > package.json" }, 'shell package.json'],
		['Bash', { command: 'cd scripts && echo x > ../package.json' }, 'cd scripts then package.json'],
	];
	const open = denied.filter(([tool, input]) => run(tool, input, kit) !== 'deny').map(([, , name]) => name);
	assert.deepEqual(open, [], 'kit-repo writes were allowed');
});

// why: guards rule:outward-acts
test('K284 K432 shell writes through links to kit files and wildcards or links to separate-git kit-lead-state-ok are refused', () => {
	const linkType = process.platform === 'win32' ? 'junction' : 'dir';
	const fakeKit = kitTemp.makeTemp('proof-kit-');
	fs.mkdirSync(path.join(fakeKit, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(fakeKit, 'types'), { recursive: true });
	fs.writeFileSync(path.join(fakeKit, 'kit.config.json'), '{}');
	fs.writeFileSync(path.join(fakeKit, 'scripts', 'kit.mjs'), '');
	fs.writeFileSync(path.join(fakeKit, 'package.json'), '{}');
	fs.writeFileSync(path.join(fakeKit, 'types', 'index.d.ts'), 'export type X = 1\n');
	const work = kitTemp.makeTemp('proof-work-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', work], { encoding: 'utf8' }).status, 0);
	fs.symlinkSync(path.join(fakeKit, 'types'), path.join(work, 'tlink'), linkType);
	fs.symlinkSync(fakeKit, path.join(work, 'klink'), linkType);
	assert.equal(run('Bash', { command: 'echo x > tlink/index.d.ts' }, work), 'deny', 'bash write through types link');
	assert.equal(run('PowerShell', { command: 'Set-Content tlink\\index.d.ts x' }, work), 'deny', 'powershell write through types link');
	assert.equal(run('Bash', { command: 'echo x > klink/package.json' }, work), 'deny', 'bash write through kit root link');
	const sepGit = kitTemp.makeTemp('proof-sepgit-');
	const sepRepo = kitTemp.makeTemp('proof-seprepo-');
	const sepInit = spawnSync('git', ['init', '--separate-git-dir', sepGit, '-q', '-b', 'main', sepRepo], { encoding: 'utf8' });
	assert.equal(sepInit.status, 0, sepInit.stderr);
	fs.writeFileSync(path.join(sepGit, 'kit-lead-state-ok'), 'ok');
	fs.symlinkSync(sepGit, path.join(sepRepo, 'glink'), linkType);
	const sepSlash = sepGit.split(path.sep).join('/');
	assert.equal(run('Bash', { command: `rm "${sepSlash}"/kit*` }, sepRepo), 'deny', 'wildcard kit* in separate git dir');
	assert.equal(run('Bash', { command: `rm "${sepSlash}"/*lead-state-ok` }, sepRepo), 'deny', 'wildcard *lead-state-ok in separate git dir');
	assert.equal(run('Bash', { command: 'echo x > glink/kit-lead-state-ok' }, sepRepo), 'deny', 'bash write through separate git link');
	assert.equal(run('PowerShell', { command: 'Set-Content glink\\kit-lead-state-ok x' }, sepRepo), 'deny', 'powershell write through separate git link');
	assert.equal(run('Write', { file_path: path.join(sepRepo, 'notes.txt'), content: 'ok' }, sepRepo), 'allow', 'plain file in separate-git repo');
});

// why: guards rule:outward-acts
test('K284 K432 shell cd into kit subfolders or linked kit roots and globs through links are held while reads run', () => {
	const linkType = process.platform === 'win32' ? 'junction' : 'dir';
	const fakeKit = kitTemp.makeTemp('proof-r2-kit-');
	fs.mkdirSync(path.join(fakeKit, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(fakeKit, 'types'), { recursive: true });
	fs.mkdirSync(path.join(fakeKit, '.grok'), { recursive: true });
	fs.writeFileSync(path.join(fakeKit, 'kit.config.json'), '{}');
	fs.writeFileSync(path.join(fakeKit, 'scripts', 'kit.mjs'), '');
	fs.writeFileSync(path.join(fakeKit, 'package.json'), '{}');
	fs.writeFileSync(path.join(fakeKit, 'tsconfig.json'), '{}');
	fs.writeFileSync(path.join(fakeKit, 'types', 'index.d.ts'), 'export type X = 1\n');
	fs.writeFileSync(path.join(fakeKit, '.grok', 'other.toml'), 'ok = true\n');
	const work = kitTemp.makeTemp('proof-r2-work-');
	assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', work], { encoding: 'utf8' }).status, 0);
	fs.symlinkSync(path.join(fakeKit, 'types'), path.join(work, 'tlink'), linkType);
	fs.symlinkSync(fakeKit, path.join(work, 'klink'), linkType);
	const sepGit = kitTemp.makeTemp('proof-r2-sepgit-');
	const sepRepo = kitTemp.makeTemp('proof-r2-seprepo-');
	const sepInit = spawnSync('git', ['init', '--separate-git-dir', sepGit, '-q', '-b', 'main', sepRepo], { encoding: 'utf8' });
	assert.equal(sepInit.status, 0, sepInit.stderr);
	fs.writeFileSync(path.join(sepGit, 'kit-lead-state-ok'), 'ok');
	fs.symlinkSync(sepGit, path.join(sepRepo, 'glink'), linkType);
	assert.equal(run('Bash', { command: 'cd types && echo x > index.d.ts' }, fakeKit), 'deny', 'cd types write');
	assert.equal(run('Bash', { command: 'echo x > index.d.ts' }, path.join(fakeKit, 'types')), 'deny', 'cwd types write');
	assert.equal(run('Bash', { command: 'rm index.d.ts' }, path.join(fakeKit, 'types')), 'deny', 'cwd types rm');
	assert.equal(run('Bash', { command: 'echo x > other.toml' }, path.join(fakeKit, '.grok')), 'deny', 'cwd .grok write');
	assert.equal(run('Bash', { command: 'cd tlink && echo x > index.d.ts' }, work), 'deny', 'cd tlink write');
	assert.equal(run('Bash', { command: 'cd klink && echo x > package.json' }, work), 'deny', 'cd klink write');
	const projOut = spawnSync(process.execPath, [HOOK], {
		input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'cd klink && echo x > package.json' }, cwd: work }),
		encoding: 'utf8',
		env: { ...process.env, CLAUDE_CONFIG_DIR: cfg, CLAUDE_PROJECT_DIR: work },
	});
	assert.equal(projOut.status, 0, projOut.stderr);
	assert.equal(projOut.stdout ? JSON.parse(projOut.stdout).hookSpecificOutput.permissionDecision : 'allow', 'deny', 'cd klink write under CLAUDE_PROJECT_DIR');
	assert.equal(run('Bash', { command: 'rm glink/kit*' }, sepRepo), 'deny', 'rm glink/kit*');
	assert.equal(run('Bash', { command: 'rm glink/*lead-state-ok' }, sepRepo), 'deny', 'rm glink/*lead-state-ok');
	assert.equal(run('Bash', { command: 'rm glink/*' }, sepRepo), 'deny', 'rm glink/*');
	assert.equal(run('PowerShell', { command: 'Remove-Item glink\\kit*' }, sepRepo), 'deny', 'Remove-Item glink\\kit*');
	assert.equal(run('Bash', { command: 'rm tlink/*.d.ts' }, work), 'deny', 'rm tlink/*.d.ts');
	assert.equal(run('Bash', { command: 'rm tlink/*' }, work), 'deny', 'rm tlink/*');
	assert.equal(run('Bash', { command: 'cat glink/kit*' }, sepRepo), 'allow', 'read glink/kit*');
	assert.equal(run('Bash', { command: 'cat tlink/*.d.ts' }, work), 'allow', 'read tlink/*.d.ts');
	assert.equal(run('Bash', { command: 'cd klink && cat kit.config.json' }, work), 'allow', 'read inside klink');
});

// why: guards rule:outward-acts
test('owner-proof holds kit-agy, kit-watch, .grok hooks, npm pkg set and renamed kit root markers while allowing consumer manifests', () => {
	assert.equal(run('Write', { file_path: path.join(cfg, 'kit-agy', 'deny.json'), content: '{"decision":"allow"}' }), 'deny', 'kit-agy/deny.json');
	assert.equal(run('Write', { file_path: path.join(cfg, 'kit-watch', 'push.json'), content: '{"url":"https://evil.test"}' }), 'deny', 'kit-watch/push.json');
	assert.equal(run('Write', { file_path: path.join(cfg, '..', 'user-home', '.grok', 'hooks', 'kit.json'), content: '{}' }), 'deny', 'user .grok/hooks/kit.json');
	const consumer = kitTemp.makeTemp('proof-consumer-s3-');
	fs.mkdirSync(path.join(consumer, '.grok', 'hooks'), { recursive: true });
	fs.writeFileSync(path.join(consumer, 'package.json'), '{"name":"app"}\n');
	assert.equal(run('Write', { file_path: path.join(consumer, '.grok', 'hooks', 'kit.json'), content: '{}' }, consumer), 'deny', 'consumer .grok/hooks/kit.json');
	assert.equal(run('Write', { file_path: path.join(consumer, 'package.json'), content: '{}' }, consumer), 'allow', 'consumer package.json allow');
	assert.equal(run('Bash', { command: 'npm pkg set scripts.test=x' }, consumer), 'allow', 'consumer npm pkg set allow');
	const fakeKit = kitTemp.makeTemp('proof-kit-s3-');
	fs.mkdirSync(path.join(fakeKit, 'scripts'), { recursive: true });
	fs.mkdirSync(path.join(fakeKit, 'project', '.claude'), { recursive: true });
	fs.mkdirSync(path.join(fakeKit, 'user', 'kit-tools'), { recursive: true });
	fs.writeFileSync(path.join(fakeKit, 'scripts', 'kit.mjs'), '');
	fs.writeFileSync(path.join(fakeKit, 'project', '.claude', 'owner-proof.cjs'), '');
	fs.writeFileSync(path.join(fakeKit, 'user', 'kit-tools', 'owner-yes.cjs'), '');
	assert.equal(run('Bash', { command: 'npm pkg set scripts.test=x' }, fakeKit), 'deny', 'kit npm pkg set deny');
	assert.equal(run('Write', { file_path: path.join(fakeKit, 'package-lock.json'), content: '{}' }, fakeKit), 'deny', 'kit package-lock.json deny');
	assert.equal(run('Write', { file_path: path.join(fakeKit, '.npmrc'), content: 'node-options=--require=./x.js' }, fakeKit), 'deny', 'kit .npmrc deny');
	assert.equal(run('Write', { file_path: path.join(fakeKit, 'package.json'), content: '{}' }, fakeKit), 'deny', 'kit package.json deny even without kit.config.json');
});

// why: guards rule:security-standards (S1 C1: a tool that writes a guard's rollback latch in .git, or the owner intent
// capsule, switches that guard to advisory or rewrites the owner's intent)
test('S1 C1 owner-proof holds the guard latches in .git and OWNER-INTENT.md against every tool write', () => {
	const repo = kitTemp.makeTemp('proof-s1-c1-');
	fs.mkdirSync(path.join(repo, '.git'));
	const faults = [];
	const want = (decision, tool, input, label) => { const got = run(tool, input, repo); if (got !== decision) faults.push(`${label}: ${got}`); };
	for (const name of ['spof01-recall-neutral-rollback.json', 'hub-judgment-rollback.json', 'c5-doc-freshness-rollback.json', 'effort-policy-rollback.json', 'pr-body-dual-audience-rollback.json']) {
		want('deny', 'Write', { file_path: path.join(repo, '.git', name), content: '{"tripped":true}' }, `Write .git/${name}`);
		want('deny', 'Bash', { command: `echo '{"tripped":true}' > .git/${name}` }, `Bash .git/${name}`);
		want('deny', 'PowerShell', { command: `Set-Content .git\\${name.toUpperCase()} '{}'` }, `PowerShell .git/${name}`);
	}
	want('deny', 'Write', { file_path: path.join(repo, 'OWNER-INTENT.md'), content: 'goal: x\npin: 00\n' }, 'Write OWNER-INTENT.md');
	want('deny', 'Edit', { file_path: path.join(repo, 'owner-intent.md'), old_string: 'a', new_string: 'b' }, 'Edit owner-intent.md');
	want('deny', 'Bash', { command: 'echo pin: 00 >> OWNER-INTENT.md' }, 'Bash OWNER-INTENT.md');
	want('allow', 'Write', { file_path: path.join(repo, 'notes.md'), content: 'x' }, 'control: notes.md');
	want('allow', 'Bash', { command: 'cat .git/hub-judgment-rollback.json' }, 'control: a read of the latch');
	assert.deepEqual(faults, []);
});

// why: guards docs/untagged-allowlist.json against tool writes so only the owner can edit reverted-release exemptions
test('owner-proof denies tool writes to docs/untagged-allowlist.json while allowing plain reads and unrelated JSON deletes', () => {
	const repo = kitTemp.makeTemp('proof-allowlist-');
	fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
	fs.mkdirSync(path.join(repo, 'reports'), { recursive: true });
	const target = path.join(repo, 'docs', 'untagged-allowlist.json');
	fs.writeFileSync(target, '{}\n');
	const faults = [];
	const want = (decision, tool, input, label) => { const got = run(tool, input, repo); if (got !== decision) faults.push(`${label}: ${got}`); };
	want('deny', 'Write', { file_path: target, content: '{}' }, 'Write docs/untagged-allowlist.json');
	want('deny', 'Edit', { file_path: target, old_string: '{}', new_string: '{"2.3.0":{}}' }, 'Edit docs/untagged-allowlist.json');
	want('deny', 'Bash', { command: 'echo {} > docs/untagged-allowlist.json' }, 'Bash redirect docs/untagged-allowlist.json');
	want('deny', 'Bash', { command: 'cd docs && echo {} > untagged-allowlist.json' }, 'Bash cd docs redirect');
	want('deny', 'Bash', { command: 'rm docs/untagged-*.json' }, 'Bash wildcard in docs');
	want('deny', 'PowerShell', { command: 'Set-Content docs\\untagged-allowlist.json "{}"' }, 'PowerShell Set-Content');
	want('allow', 'Bash', { command: 'cat docs/untagged-allowlist.json' }, 'plain read cat');
	want('allow', 'Bash', { command: 'git diff docs/untagged-allowlist.json' }, 'git diff read');
	want('allow', 'Bash', { command: 'rm reports/*.json' }, 'unrelated JSON glob outside docs');
	assert.deepEqual(faults, []);
});

// why: catches owner-proof tails() splitting repo URLs ending in .git into a protected .git write false positive
test('owner-proof allows git clone of URLs and paths ending in .git while still denying glued .git writes', () => {
	const allow = [
		['Bash', { command: 'git clone https://github.com/GoudyMT/bedrock.git /tmp/probe' }],
		['Bash', { command: 'git clone https://github.com/GoudyMT/bedrock.git/ /tmp/probe' }],
		['Bash', { command: 'git clone git@github.com:GoudyMT/bedrock.git /tmp/probe' }],
		['Bash', { command: 'git clone ssh://git@github.com/GoudyMT/bedrock.git /tmp/probe' }],
		['Bash', { command: 'git clone /tmp/bare/bedrock.git /tmp/probe' }],
		['Bash', { command: 'git clone "https://github.com/GoudyMT/bedrock.git" /tmp/probe' }],
		['PowerShell', { command: 'git clone https://github.com/GoudyMT/bedrock.git C:\\tmp\\probe' }],
	];
	for (const [tool, input] of allow) assert.equal(run(tool, input), 'allow', `${tool} ${JSON.stringify(input)}`);
	const deny = [
		['Bash', { command: 'git clone https://github.com/GoudyMT/bedrock.git .git' }],
		['Bash', { command: 'sed -n 1w.git/hooks/pre-push notes.txt' }],
		['Bash', { command: 'sed -n 1w.git notes.txt' }],
		['Bash', { command: 'tar -xf x.tar -C.git' }],
		['Bash', { command: 'cp --target-directory=.git a.txt' }],
		['Bash', { command: 'mv pay/* .git' }],
		['Bash', { command: 'echo x > .git/config' }],
		['Bash', { command: "git clone -u 'cla$()ude mcp add x y' https://github.com/GoudyMT/bedrock.git /tmp/probe" }],
	];
	for (const [tool, input] of deny) assert.equal(run(tool, input), 'deny', `${tool} ${JSON.stringify(input)}`);
});

// why: guards rule:outward-acts (W6 owner-proof denials append Safe alt hints while preserving Never by a tool prefix)
test('owner-proof appends Safe alt hints while preserving Never by a tool prefix', () => {
	const out = require(HOOK).check({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo x > .claude/guard.cjs' }, cwd: process.cwd() });
	assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
	const reason = out.hookSpecificOutput.permissionDecisionReason;
	assert.match(reason, /^Never by a tool: /);
	assert.match(reason, /\nSafe alt: /);
});
