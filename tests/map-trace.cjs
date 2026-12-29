'use strict';
// Loaded with --require into every process of a coverage-map run (scripts/test-run.mjs --map): records each file
// or folder a test reads, so a change to a rule, a template or a JSON file selects the tests that read it.
// It writes to <KIT_TRACE_DIR>/<KIT_MAP_TEST>/reads-<pid>.txt, read at each call, so the harness can switch tests.
const fs = require('fs');
const path = require('path');
const { syncBuiltinESMExports } = require('module');
const { fileURLToPath } = require('url');

const append = fs.appendFileSync;
const buffers = new Map();
let activeKey = null;
const where = (p) => {
	if (Buffer.isBuffer(p)) p = p.toString();
	if (p instanceof URL) p = fileURLToPath(p);
	return typeof p === 'string' ? path.resolve(p) : null;
};
function flushKey(file) {
	const set = buffers.get(file);
	if (!set || !set.size) return;
	buffers.delete(file);
	try {
		append(file, [...set].join(''));
	} catch { /* the test's folder is gone (a test that ended): its reads no longer matter */ }
}
function flushAll() {
	for (const file of [...buffers.keys()]) flushKey(file);
	activeKey = null;
}
process.on('exit', flushAll);
function note(p, dir) {
	const dirName = process.env.KIT_TRACE_DIR || process.env.KIT_MAP_DIR;
	const test = process.env.KIT_MAP_TEST;
	const key = dirName && test ? path.join(dirName, test, `reads-${process.pid}.txt`) : null;
	if (activeKey && activeKey !== key) flushKey(activeKey);
	activeKey = key;
	if (!key) return;
	const abs = where(p);
	if (!abs) return;
	let set = buffers.get(key);
	if (!set) {
		set = new Set();
		buffers.set(key, set);
	}
	set.add(abs + (dir ? path.sep : '') + '\n');
}
const wrap = (obj, name, dir = false) => {
	const orig = obj[name];
	obj[name] = function (p, ...rest) {
		note(p, dir);
		return orig.call(this, p, ...rest);
	};
};
for (const n of ['readFileSync', 'readFile', 'copyFileSync', 'copyFile', 'createReadStream']) wrap(fs, n);
for (const n of ['readdirSync', 'readdir', 'cpSync', 'cp']) wrap(fs, n, true);
wrap(fs.promises, 'readFile');
wrap(fs.promises, 'readdir', true);
wrap(fs.promises, 'cp', true);

// A child process is part of the test that starts it: a script it runs counts as read (a shell hook too), and a
// child given an env of its own still gets the map's variables, so its coverage and reads land with the test.
const cp = require('child_process');
const MAP_VARS = ['KIT_TRACE_DIR', 'KIT_MAP_TEST', 'NODE_V8_COVERAGE', 'NODE_OPTIONS'];
const isFile = (p) => { try { return typeof p === 'string' && fs.statSync(p).isFile(); } catch { return false; } };
function child(name) {
	const orig = cp[name];
	cp[name] = function (cmd, args, options, ...rest) {
		if (!Array.isArray(args)) { rest.unshift(options); options = args; args = []; }
		if (process.env.KIT_MAP_TEST) {
			for (const a of [cmd, ...args]) if (isFile(a)) note(a, false);
			// A runner started by a test turns the map off for its own children (KIT_MAP_OFF): theirs is not this test's.
			if (options && typeof options === 'object' && options.env && !options.env.KIT_MAP_OFF) {
				const add = Object.fromEntries(MAP_VARS.filter((k) => process.env[k] !== undefined && options.env[k] === undefined).map((k) => [k, process.env[k]]));
				options = { ...options, env: { ...options.env, ...add } };
			}
		}
		return orig.call(this, cmd, args, options, ...rest);
	};
}
for (const n of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) child(n);
syncBuiltinESMExports();
