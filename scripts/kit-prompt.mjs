// The prompt hook's version banner, kept small so the banner needs nothing from kit.mjs (U6). The hook in
// project/.claude/kit-hook.cjs imports this file from the kit folder, and runs its own inline copy when a kit has none.
// The hook still loads kit.mjs on a prompt for the closeout cue and the rule cues.
import fs from 'node:fs';
import path from 'node:path';
import { semverAbove } from './script-util-core.mjs';

const STAMP_PROJECT = path.join('.kit', 'kit-version.json');
const NOTICE = path.join('.kit', 'last-kit-notice.json');
const skillCommand = (env) => (env.CLAUDE_PLUGIN_ROOT ? '/kit:methodology-kit' : '/methodology-kit');

/**
 * Tells a running session that the kit has a newer release than the project's stamp, once per kit version.
 *
 * Args:
 *     ctx: { kit, projectDir, env }
 *
 * Returns:
 *     the banner text, or '' when there is nothing to say
 */
export function promptCheckReport({ kit, projectDir, env = process.env }) {
  let stamp = {};
  try { stamp = JSON.parse(fs.readFileSync(path.join(projectDir, STAMP_PROJECT), 'utf8')); } catch { return ''; }
  if (!stamp.version) return '';
  const kitVersion = fs.readFileSync(path.join(kit, 'VERSION'), 'utf8').trim();
  if (!semverAbove(kitVersion, stamp.version)) return '';
  const noticePath = path.join(projectDir, NOTICE);
  const last = fs.existsSync(noticePath) ? JSON.parse(fs.readFileSync(noticePath, 'utf8')).version : null;
  if (last === kitVersion) return '';
  fs.mkdirSync(path.join(projectDir, '.kit'), { recursive: true });
  fs.writeFileSync(noticePath, JSON.stringify({ version: kitVersion }) + '\n');
  const log = fs.readFileSync(path.join(kit, 'CHANGELOG.md'), 'utf8');
  const newer = [...log.matchAll(/^## (\d+\.\d+\.\d+)/gm)].filter((m) => semverAbove(m[1], stamp.version)).length;
  return `Kit ${kitVersion} was released while this session ran: ${newer} newer change(s) than this project (${stamp.version}). Run ${skillCommand(env)} update at the next stopping point.`;
}

export default promptCheckReport;
