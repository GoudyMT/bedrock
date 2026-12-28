'use strict';
// PreToolUse workflow rail shim for project/.claude/guard.cjs -> user/kit-tools/state-gate.mjs (#232-D R4).
// Scoped strictly to armed autonomous-fix runs (.git/kit-state-gate[.armed] or KIT_AUTONOMOUS_FIX / KIT_STATE_GATE_ARMED)
// so normal non-armed AI feature-branch pushes and gh pr create pass freely (honoring AGENTS.md Non-Negotiable #6).
// When armed: gates gh pr/release/api, merge-gate.mjs/release-check.mjs, git push, git update-ref / alias. / remote
// tampering, xargs / eval / $() / backtick wrappers, and kit-state-gate tamper attempts; deleting kit-state-gate/
// under an armed autonomous-fix session FAILS CLOSED.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal']);
const GIT_VALUE_OPTS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--shallow-file']);
const GIT_OUTWARD_SUBS = new Set(['push', 'send-pack', 'send-email', 'request-pull']);
const SHELL_WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'sudo', 'doas', 'timeout', 'nice', 'ionice', 'stdbuf', 'setsid', 'taskset', 'chrt', 'unbuffer']);
const ENV_VALUE_OPTS = new Set(['-u', '--unset', '-C', '--chdir', '-P', '--block-signal', '--default-signal', '--ignore-signal', '--argv0']);
const ENV_SHORT_VALS = new Set(['u', 'C', 'P', 'S']);
const TIMEOUT_VALUE_OPTS = new Set(['-s', '--signal', '-k', '--kill-after']);
const TIMEOUT_SHORT_VALS = new Set(['s', 'k']);
const SUDO_VALUE_OPTS = new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--chdir', '--host', '--prompt', '--role', '--type', '--command-timeout', '--other-user', '--close-from']);
const SUDO_SHORT_VALS = new Set(['u', 'g', 'C', 'D', 'h', 'p', 'r', 't', 'T', 'U']);
const NICE_VALUE_OPTS = new Set(['-n', '--adjustment']);
const NICE_SHORT_VALS = new Set(['n']);
const IONICE_VALUE_OPTS = new Set(['-c', '-n', '-p', '-P', '-u', '--class', '--classdata']);
const IONICE_SHORT_VALS = new Set(['c', 'n', 'p', 'P', 'u']);
const STDBUF_VALUE_OPTS = new Set(['-i', '-o', '-e', '--input', '--output', '--error']);
const STDBUF_SHORT_VALS = new Set(['i', 'o', 'e']);
const TIME_VALUE_OPTS = new Set(['-o', '--output', '-f', '--format']);
const TIME_SHORT_VALS = new Set(['o', 'f']);
const EXEC_SHORT_VALS = new Set(['a']);
const TASKSET_VALUE_OPTS = new Set(['-c', '--cpu-list']);
const TASKSET_SHORT_VALS = new Set(['c']);
const XARGS_VALUE_OPTS = new Set(['-I', '-L', '-n', '-P', '-s', '-a', '-d', '-E', '--replace', '--max-lines', '--max-args', '--max-procs', '--max-chars', '--arg-file', '--delimiter', '--eof']);

function isDynamicShellToken(tok) {
  const s = String(tok || '');
  return /^\$|\$\(|\x60/.test(s);
}

function consumeShortFlagGroup(opt, valueLetters) {
  if (!opt.startsWith('-') || opt.startsWith('--') || opt.length <= 2) {
    return { needsNext: false, letter: '', attached: '' };
  }
  for (let j = 1; j < opt.length; j++) {
    const ch = opt[j];
    if (valueLetters.has(ch)) {
      if (j === opt.length - 1) return { needsNext: true, letter: ch, attached: '' };
      return { needsNext: false, letter: ch, attached: opt.slice(j + 1) };
    }
  }
  return { needsNext: false, letter: '', attached: '' };
}

function unwrapStartProcessArgs(rest) {
  const valueSkip = new Set(['-workingdirectory', '-wd', '-verb', '-windowstyle', '-credential', '-redirectstandardinput', '-redirectstandardoutput', '-redirectstandarderror']);
  let filePath = '';
  const argParts = [];
  for (let k = 0; k < rest.length; k++) {
    const w = rest[k];
    const wl = w.toLowerCase();
    if (wl === '-filepath' && k + 1 < rest.length) { filePath = rest[++k]; continue; }
    if ((wl === '-argumentlist' || wl === '-args') && k + 1 < rest.length) { argParts.push(rest[++k]); continue; }
    if (valueSkip.has(wl) && k + 1 < rest.length) { k++; continue; }
    if (w.startsWith('-')) continue;
    if (!filePath) filePath = w;
    else argParts.push(w);
  }
  return [filePath, ...argParts].filter(Boolean).join(' ');
}

function findGitDirsNoSpawn(startDir) {
  if (typeof startDir !== 'string' || !startDir.trim() || !path.isAbsolute(startDir)) return null;
  let dir = path.resolve(startDir);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let st = null;
    try {
      st = fs.lstatSync(dotGit);
    } catch (e) {
      if (e && e.code !== 'ENOENT') return { fault: true, gitDir: dotGit, commonDir: dotGit };
    }
    if (st) {
      if (st.isSymbolicLink()) return { fault: true, gitDir: dotGit, commonDir: dotGit };
      if (st.isDirectory()) return { fault: false, gitDir: dotGit, commonDir: dotGit };
      if (st.isFile()) {
        try {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
          if (!m) return { fault: true, gitDir: dotGit, commonDir: dotGit };
          const gitDir = path.resolve(dir, m[1].trim());
          let commonDir = gitDir;
          const cdFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(cdFile)) {
            commonDir = path.resolve(gitDir, fs.readFileSync(cdFile, 'utf8').trim());
          }
          return { fault: false, gitDir, commonDir };
        } catch {
          return { fault: true, gitDir: dotGit, commonDir: dotGit };
        }
      }
      return { fault: true, gitDir: dotGit, commonDir: dotGit };
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function pathExistsOrFault(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    return Boolean(e && e.code !== 'ENOENT');
  }
}

function isEnvStateGateArmed(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  for (const k of ['KIT_AUTONOMOUS_FIX', 'KIT_STATE_GATE_ARMED']) {
    const v = String(env[k] ?? '').trim();
    if (v && v !== '0') return true;
  }
  return false;
}

function isStateGateArmed(repoDir, env = process.env) {
  if (isEnvStateGateArmed(env)) return true;
  const dirs = findGitDirsNoSpawn(repoDir);
  if (!dirs) return false;
  if (dirs.fault) return true;
  for (const d of new Set([dirs.gitDir, dirs.commonDir])) {
    if (pathExistsOrFault(path.join(d, 'kit-state-gate')) || pathExistsOrFault(path.join(d, 'kit-state-gate.armed'))) {
      return true;
    }
  }
  return false;
}

function isStateGateTamperCommand(cmd) {
  const s = String(cmd || '');
  const flat = s.replace(/['"\\\x60^]/g, '');
  if (/\bkit-state-gate(?:\.armed)?\b/i.test(flat)) return true;
  if (/(?:^|[\s/\\'"=])kit-state(?:-[a-z0-9.*?\[\]{}_-]*|[*?\[\]])/i.test(s) || /kit-state(?:-[a-z0-9.*?\[\]{}_-]*|[*?\[\]])/i.test(flat)) return true;
  if (/\b(?:unset\b|remove-item\b)[^\n;|&]*\bKIT_(?:AUTONOMOUS_FIX|STATE_GATE_ARMED)\b/i.test(flat)) return true;
  if (/(?:^|[\s;|&(])(?:-u|--unset)(?:=|\s+)\s*KIT_(?:AUTONOMOUS_FIX|STATE_GATE_ARMED)\b/i.test(flat)) return true;
  if (/(?:\$env:)?\bKIT_(?:AUTONOMOUS_FIX|STATE_GATE_ARMED)\s*=\s*(?:\$null|0|false|''|""|\s|$)/i.test(s)) return true;
  if (/(?:^|[\s;|&(])env\s+(?:-[a-zA-Z]*i[a-zA-Z]*|--ignore-environment)\b[^\n;|&]*(?:\bgit\b|\bgh\b|\bnode\b)/i.test(flat)) return true;
  return false;
}

function extractSubstitutions(raw) {
  const subs = [];
  let unclosed = false;
  let q = '';
  const s = String(raw || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") {
      if (ch === "'") q = '';
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (q === '"') {
      if (ch === '"') { q = ''; continue; }
    } else if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if (ch === '\x60') {
      let j = i + 1;
      let inner = '';
      let closed = false;
      while (j < s.length) {
        if (s[j] === '\\' && j + 1 < s.length) {
          if (s[j + 1] === '\x60' || s[j + 1] === '\\' || s[j + 1] === '$') {
            inner += s[j + 1];
            j += 2;
            continue;
          }
          inner += s[j] + s[j + 1];
          j += 2;
          continue;
        }
        if (s[j] === '\x60') { closed = true; break; }
        inner += s[j++];
      }
      if (!closed) { unclosed = true; break; }
      if (inner.trim()) subs.push(inner);
      i = j;
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && s[i + 1] === '(') {
      if (ch === '$' && s[i + 2] === '(') continue;
      let depth = 1;
      let j = i + 2;
      let sq = '';
      while (j < s.length && depth > 0) {
        const c = s[j];
        if (sq === "'") {
          if (c === "'") sq = '';
          j++;
          continue;
        }
        if (c === '\\' && j + 1 < s.length) { j += 2; continue; }
        if (sq === '"') {
          if (c === '"') sq = '';
          j++;
          continue;
        }
        if (c === "'" || c === '"') { sq = c; j++; continue; }
        if (c === '(') depth++;
        else if (c === ')') depth--;
        j++;
      }
      if (depth !== 0) { unclosed = true; break; }
      const inner = s.slice(i + 2, j - 1);
      if (inner.trim()) subs.push(inner);
      i = j - 1;
    }
  }
  return { subs, unclosed };
}

function splitShellSegments(raw) {
  const segs = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (q) {
      if (ch === q) q = '';
      else if (ch === '\\' && q === '"' && i + 1 < raw.length) { cur += ch + raw[++i]; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|') {
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      if (ch === '|' && raw[i + 1] === '|') i++;
      continue;
    }
    if (ch === '&') {
      const prev = raw[i - 1] || '';
      const next = raw[i + 1] || '';
      if (prev === '>' || prev === '<' || next === '>') {
        cur += ch;
        continue;
      }
      if (cur.trim()) segs.push(cur.trim());
      cur = '';
      if (next === '&') i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

function tokenizeSegment(seg) {
  const trimmed = String(seg || '').trim().replace(/^[({&\s]+/, '').replace(/[)}\s]+$/, '');
  const toks = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (q) {
      if (ch === q) q = '';
      else if (ch === '\\' && q === '"' && i + 1 < trimmed.length) cur += trimmed[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '\\' && i + 1 < trimmed.length) { cur += trimmed[++i]; continue; }
    if (/\s/.test(ch)) {
      if (cur) { toks.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) toks.push(cur);
  return toks;
}

function programBase(tok) {
  return String(tok || '').replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

function isOutwardSegment(seg, depth = 0) {
  if (depth > 6) return true;
  const toks = tokenizeSegment(seg);
  if (toks.length === 0) return false;
  let i = 0;
  let viaXargs = false;
  let xargsHasReplace = false;
  while (i < toks.length) {
    if (toks[i] === '&' || toks[i] === '.') { i++; continue; }
    if (/^[A-Za-z_]\w*=/.test(toks[i])) { i++; continue; }
    const b = programBase(toks[i]);
    if (b === 'start-process' || b === 'saps') {
      const inner = unwrapStartProcessArgs(toks.slice(i + 1));
      return inner ? isOutwardCommand(inner, depth + 1) : false;
    }
    if (SHELL_WRAPPERS.has(b)) {
      i++;
      if (b === 'env') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (/^[A-Za-z_]\w*=/.test(opt)) { i++; continue; }
          if (opt === '-S' || opt === '--split-string') {
            return isOutwardCommand(toks.slice(i + 1).join(' '), depth + 1);
          }
          if (opt.startsWith('--split-string=')) {
            const val = opt.slice('--split-string='.length);
            return isOutwardCommand([val, ...toks.slice(i + 1)].join(' '), depth + 1);
          }
          if (ENV_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            const grp = consumeShortFlagGroup(opt, ENV_SHORT_VALS);
            if (grp.letter === 'S') {
              if (grp.needsNext) return isOutwardCommand(toks.slice(i + 1).join(' '), depth + 1);
              return isOutwardCommand([grp.attached, ...toks.slice(i + 1)].join(' '), depth + 1);
            }
            i += grp.needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'timeout') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (TIMEOUT_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, TIMEOUT_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        if (i < toks.length) i++;
        continue;
      }
      if (b === 'sudo' || b === 'doas') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (/^[A-Za-z_]\w*=/.test(opt)) { i++; continue; }
          if (SUDO_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, SUDO_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'nice') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (NICE_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, NICE_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'ionice') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (IONICE_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, IONICE_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'stdbuf') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (STDBUF_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, STDBUF_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'time') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (TIME_VALUE_OPTS.has(opt)) { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, TIME_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'exec') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (opt === '-a') { i += 2; continue; }
          if (opt.startsWith('-')) {
            i += consumeShortFlagGroup(opt, EXEC_SHORT_VALS).needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (b === 'taskset') {
        let hadCpuList = false;
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (TASKSET_VALUE_OPTS.has(opt)) { hadCpuList = true; i += 2; continue; }
          if (opt.startsWith('-')) {
            const grp = consumeShortFlagGroup(opt, TASKSET_SHORT_VALS);
            if (grp.letter === 'c') hadCpuList = true;
            i += grp.needsNext ? 2 : 1;
            continue;
          }
          break;
        }
        if (!hadCpuList && i < toks.length) i++;
        continue;
      }
      if (b === 'chrt') {
        while (i < toks.length) {
          const opt = toks[i];
          if (opt === '--') { i++; break; }
          if (opt.startsWith('-')) { i++; continue; }
          break;
        }
        if (i < toks.length) i++;
        continue;
      }
      while (i < toks.length) {
        const opt = toks[i];
        if (opt === '--') { i++; break; }
        if (opt.startsWith('-') || /^[A-Za-z_]\w*=/.test(opt)) { i++; continue; }
        break;
      }
      continue;
    }
    if (b === 'xargs') {
      viaXargs = true;
      i++;
      while (i < toks.length && toks[i].startsWith('-')) {
        const opt = toks[i];
        if (opt === '--') { i++; break; }
        if (/^(?:-[A-Za-z0-9]*[Ii]|--replace(?:=|$))/.test(opt)) xargsHasReplace = true;
        if (XARGS_VALUE_OPTS.has(opt)) { i += 2; continue; }
        i++;
      }
      continue;
    }
    if (b === 'eval' || b === 'invoke-expression' || b === 'iex') {
      const innerRaw = toks.slice(i + 1).join(' ');
      if (!innerRaw.trim()) return false;
      if (/\$[A-Za-z_{]/.test(seg)) return true;
      return isOutwardCommand(innerRaw, depth + 1);
    }
    if ((b === 'bash' || b === 'sh' || b === 'zsh' || b === 'dash' || b === 'ksh' || b === 'pwsh' || b === 'powershell') && i + 2 < toks.length) {
      const f = toks[i + 1].toLowerCase();
      if (f === '-c' || f === '-lc' || f === '-command') {
        return isOutwardCommand(toks.slice(i + 2).join(' '), depth + 1);
      }
    }
    if (b === 'cmd' && i + 2 < toks.length && /^\/[ck]$/i.test(toks[i + 1])) {
      return isOutwardCommand(toks.slice(i + 2).join(' '), depth + 1);
    }
    break;
  }
  if (i >= toks.length) return false;
  if (isDynamicShellToken(toks[i])) return true;
  const prog = programBase(toks[i]);
  const rest = toks.slice(i + 1);

  if (viaXargs) {
    if (/^(?:sh|bash|zsh|dash|ksh|cmd|pwsh|powershell|eval|iex|invoke-expression)$/.test(prog)) return true;
    if ((prog === 'git' || prog === 'gh' || prog === 'node') && (xargsHasReplace || rest.length === 0)) return true;
    if (prog === 'node' && !rest.some((x) => !x.startsWith('-'))) return true;
  }

  if (prog === 'git') {
    let k = 0;
    while (k < rest.length) {
      const a = rest[k];
      if (a === '-c') {
        if (/^(?:alias|remote|url|core\.hookspath)\b/i.test(String(rest[k + 1] || ''))) return true;
        k += 2;
        continue;
      }
      if (/^-c/i.test(a) && a.length > 2) {
        if (/^-c(?:alias|remote|url|core\.hookspath)\b/i.test(a)) return true;
        k += 1;
        continue;
      }
      if (a.startsWith('--') && a.includes('=')) { k += 1; continue; }
      if (GIT_VALUE_OPTS.has(a)) { k += 2; continue; }
      if (a.startsWith('-')) { k += 1; continue; }
      break;
    }
    const rawSub = String(rest[k] || '');
    if (isDynamicShellToken(rawSub)) return true;
    const sub = rawSub.toLowerCase();
    const subArgs = rest.slice(k + 1);
    if (viaXargs && (!sub || sub === 'config' || sub === 'remote' || sub === 'branch')) return true;
    if (GIT_OUTWARD_SUBS.has(sub)) return true;
    if ((sub === 'lfs' || sub === 'subtree') && String(subArgs[0] || '').toLowerCase() === 'push') return true;
    if (sub === 'update-ref' || sub === 'replace') return true;
    if (sub === 'config' && subArgs.some((x) => /(?:^|\.)alias\.|^remote\.|^url\.|^core\.hookspath$/i.test(x))) return true;
    if (sub === 'remote' && /^(?:set-url|add|remove|rm|rename)$/i.test(String(subArgs[0] || ''))) return true;
    if (sub === 'branch' && subArgs.some((x) => /^-(?:f|M|D|-force)$/.test(x)) && subArgs.some((x) => /^(?:main|master|origin\/main)$/i.test(x))) return true;
    return false;
  }

  if (prog === 'gh') {
    let k = 0;
    while (k < rest.length) {
      const a = rest[k];
      if (a === '-R' || a === '--repo' || a === '--hostname') { k += 2; continue; }
      if (/^--(?:repo|hostname)=/.test(a)) { k += 1; continue; }
      break;
    }
    const rawSub = String(rest[k] || '');
    const rawAct = String(rest[k + 1] || '');
    if (isDynamicShellToken(rawSub) || isDynamicShellToken(rawAct)) return true;
    const sub = rawSub.toLowerCase();
    const act = rawAct.toLowerCase();
    if (viaXargs && (!sub || (sub === 'pr' && !act) || sub === 'release' || sub === 'api')) return true;
    if (sub === 'alias' && /^(?:set|import|delete)$/i.test(act)) return true;
    if (sub === 'pr' && /^(?:create|merge|ready|edit|reopen|comment|review|close)$/.test(act)) return true;
    if (sub === 'release' && !/^(?:list|view|download)$/.test(act)) return true;
    if (sub === 'api') {
      for (let m = k + 1; m < rest.length; m++) {
        const w = rest[m];
        const wl = w.toLowerCase();
        if (w === '-X' || wl === '--method') {
          const verb = String(rest[m + 1] || '').toUpperCase();
          if (verb !== 'GET' && verb !== 'HEAD') return true;
          m++;
          continue;
        }
        if (/^-X.+/.test(w) && !/^-X(?:GET|HEAD)$/i.test(w)) return true;
        if (/^--method=/i.test(w) && !/^--method=(?:GET|HEAD)$/i.test(w)) return true;
        if (/^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/.test(w)) return true;
        if (/\/(?:merge|pulls|releases)(?:\/|$|\?)/i.test(w)) return true;
      }
      return false;
    }
    return false;
  }

  if (prog === 'node') {
    const joined = rest.join(' ');
    if (/(?:^|[\s\\/])merge-gate\.mjs(?:\s|$)/i.test(joined)) return true;
    if (/(?:^|[\s\\/])release-check\.mjs(?:\s|$)/i.test(joined)) return true;
    return false;
  }

  return false;
}

function isOutwardCommand(cmd, depth = 0) {
  if (depth > 6) return true;
  const s = String(cmd || '').trim();
  if (!s) return false;
  const { subs, unclosed } = extractSubstitutions(s);
  if (unclosed) return true;
  for (const sub of subs) {
    if (isOutwardCommand(sub, depth + 1)) return true;
  }
  for (const seg of splitShellSegments(s)) {
    if (isOutwardSegment(seg, depth)) return true;
  }
  return false;
}

function check(input, env = process.env) {
  const safe = input && typeof input === 'object' ? input : {};
  if (!SHELL_TOOLS.has(String(safe.tool_name || ''))) return null;
  const cmd = String((safe.tool_input && safe.tool_input.command) || '');
  const tamper = isStateGateTamperCommand(cmd);
  const outward = !tamper && isOutwardCommand(cmd);
  if (!tamper && !outward) return null;

  const envRepo = typeof (env && env.CLAUDE_PROJECT_DIR) === 'string' ? env.CLAUDE_PROJECT_DIR.trim() : '';
  const cwdRepo = typeof safe.cwd === 'string' ? safe.cwd.trim() : '';
  const repoDir = envRepo || cwdRepo;
  const armed = isStateGateArmed(repoDir, env) || Boolean(cwdRepo && cwdRepo !== repoDir && isStateGateArmed(cwdRepo, env));
  if (!armed) return null;

  if (tamper) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'State gate blocked (TAMPER_STATE_GATE_BLOCKED): cannot tamper with kit-state-gate or disarm env while armed',
      },
    };
  }

  const toolScript = path.resolve(__dirname, '..', 'kit-tools', 'state-gate.mjs');
  if (!fs.existsSync(toolScript)) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'State gate blocked: state-gate.mjs missing (fail-closed)',
      },
    };
  }
  const r = cp.spawnSync(process.execPath, [toolScript, '--hook'], {
    input: JSON.stringify(safe),
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
    env,
  });
  if (r.status !== 0) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'State gate blocked: hook subprocess failed closed',
      },
    };
  }
  const out = String(r.stdout || '').trim();
  if (!out) return null;
  try {
    return JSON.parse(out);
  } catch {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'State gate blocked: invalid hook output (fail-closed)',
      },
    };
  }
}

module.exports = { check, isOutwardCommand, isStateGateArmed, isStateGateTamperCommand };
