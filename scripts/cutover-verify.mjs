#!/usr/bin/env node
// A read-only check of the pointers a cutover moves: the install record, the kit folder and node it names, and every
// file it records. It writes nothing, so it can run as often as wanted.
//   node scripts/cutover-verify.mjs [--home <claude folder>]   exit 0 when every check passes, 1 when one fails
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RECORD = 'kit-install.json';

/**
 * Check the install a Claude folder records.
 *
 * Args:
 *     home: the Claude config folder holding kit-install.json
 *
 * Returns:
 *     { ok, checks: [{ name, ok, detail }] }
 */
export function verifyCutover({ home }) {
	const checks = [];
	const add = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
	const done = () => ({ ok: checks.every((c) => c.ok), checks });
	let record = null;
	try { record = JSON.parse(fs.readFileSync(path.join(home, RECORD), 'utf8')); } catch (e) {
		add('record', false, `${RECORD} could not be read (${e.code || 'not JSON'})`);
		return done();
	}
	if (!record || typeof record !== 'object') {
		add('record', false, `${RECORD} holds no record`);
		return done();
	}
	add('record', true, RECORD);
	const kit = String(record.kitDir || '');
	add('kit folder', kit && fs.existsSync(path.join(kit, 'scripts', 'kit.mjs')), kit ? `${kit} holds scripts/kit.mjs` : 'no kitDir recorded');
	const node = String(record.node || '');
	add('node', node && fs.existsSync(node), node || 'no node recorded');
	const files = Object.entries(record.files || {});
	add('file list', files.length, `${files.length} file(s) recorded`);
	for (const [rel, want] of files) {
		let bytes = null;
		try { bytes = fs.readFileSync(path.join(home, rel)); } catch { /* gone */ }
		// Install hashes the text it wrote, so the bytes on disk hash the same.
		const same = bytes && crypto.createHash('sha256').update(bytes).digest('hex') === want;
		add(rel, same, same ? 'as recorded' : bytes ? 'changed since install' : 'missing');
	}
	return done();
}

function main(argv) {
	const at = argv.indexOf('--home');
	const home = (at >= 0 && argv[at + 1]) || process.env.KIT_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
	const r = verifyCutover({ home });
	for (const c of r.checks.filter((x) => !x.ok)) console.log(`FAIL ${c.name}: ${c.detail}`);
	console.log(r.ok ? `cutover-verify: ${r.checks.length} check(s) passed` : 'cutover-verify: failed');
	process.exitCode = r.ok ? 0 : 1;
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
