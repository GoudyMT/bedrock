// Consolidation Target 1 (v2.6.1): user/kit-tools/safe-read.mjs, the shared bounded safe reader and redactor. These tests pin
// the bounded read (<= 512 KiB, O_NOFOLLOW, lstat/fstat dev+ino, nlink 1), every hasSymlinkAncestor invariant (fail closed on
// an unknown error, Windows junctions through readlink, macOS /var /tmp /etc skipped, stopAt folded to lower case on win32 and
// darwin only), and the host-path and secret scrub. Real folders and real links where the OS allows; the platform-specific
// invariants run through the module's { platform, fs } seam so they are checked on every OS the suite runs on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { test } from './harness.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAFE_READ = path.join(HERE, '..', 'user', 'kit-tools', 'safe-read.mjs');
const SECRET_PATTERNS = path.join(HERE, '..', 'user', 'kit-tools', 'secret-patterns.mjs');
const mod = fs.existsSync(SAFE_READ) ? await import(pathToFileURL(SAFE_READ).href) : null;
const { SAFE_READ_MAX_BYTES, SafeReadError, HOST_PATH_RE, REDACTED_PATH, REDACTED_SECRET } = mod || {};
const needSr = (name) => { assert.ok(mod && typeof mod[name] === 'function', `${name} is exported`); return mod[name]; };
const hasSymlinkAncestor = (...a) => needSr('hasSymlinkAncestor')(...a);
const isDarwinSystemLink = (...a) => needSr('isDarwinSystemLink')(...a);
const readBoundedFile = (...a) => needSr('readBoundedFile')(...a);
const readBoundedText = (...a) => needSr('readBoundedText')(...a);
const scrubText = (...a) => needSr('scrubText')(...a);

function tmp() {
	return fs.realpathSync.native(kitTemp.makeTemp('safe-read-'));
}

// A symlink that works on every OS: a junction for a folder on Windows (no privilege needed), a plain symlink elsewhere.
// Returns false when the OS refuses (a file symlink on Windows without developer mode), so the caller can skip.
function link(target, at, kind) {
	try {
		fs.symlinkSync(target, at, kind === 'dir' ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
		return true;
	} catch {
		return false;
	}
}

function codeOf(fn) {
	assert.equal(typeof SafeReadError, 'function', 'SafeReadError is exported');
	try { fn(); } catch (err) { return err instanceof SafeReadError ? err.code : `other:${err && err.code}`; }
	return null;
}

// A minimal fs for the platform seam: the table maps an absolute path to { link, junction, lstatCode, readlinkCode }.
function fakeFs(table) {
	const entry = (p) => table[p] || null;
	return {
		lstatSync(p) {
			const e = entry(p);
			if (e && e.lstatCode) throw Object.assign(new Error(e.lstatCode), { code: e.lstatCode });
			if (!e || e.absent) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			return { isSymbolicLink: () => Boolean(e.link) };
		},
		readlinkSync(p) {
			const e = entry(p);
			if (e && e.readlinkCode) throw Object.assign(new Error(e.readlinkCode), { code: e.readlinkCode });
			if (e && e.junction) return 'C:\\elsewhere';
			throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
		},
	};
}

// ---------------------------------------------------------------------------------------------------------------------
// Module shape and the one secret home

// why: guards rule:security-standards safe-read exports its reader, ancestor check, scrub, and 512 KiB ceiling
test('exports the reader, the ancestor check and the scrub; the cap is 512 KiB', () => {
	assert.equal(SAFE_READ_MAX_BYTES, 512 * 1024);
	for (const name of ['hasSymlinkAncestor', 'readBoundedFile', 'readBoundedText', 'scrubText', 'isDarwinSystemLink']) assert.equal(typeof mod[name], 'function', name);
	assert.ok(HOST_PATH_RE instanceof RegExp);
	assert.equal(HOST_PATH_RE.global, false, 'HOST_PATH_RE is non-global so .test() holds no state between calls');
});

// why: guards rule:security-standards safe-read imports SECRET_VALUE from secret-patterns.mjs with zero duplicate regexes
test('the secret patterns come from secret-patterns.mjs: the module declares no secret regex of its own', () => {
	assert.equal(fs.existsSync(SAFE_READ), true, 'safe-read.mjs exists');
	const src = fs.readFileSync(SAFE_READ, 'utf8');
	assert.match(src, /import \{ SECRET_VALUE \} from '\.\/secret-patterns\.mjs'/);
	for (const shape of ['sk-ant-', 'AKIA', 'ghp_', 'BEGIN [A-Z ]*PRIVATE KEY', 'xox[abposr]']) assert.ok(!src.includes(shape), `no copy of the ${shape} pattern`);
});

// ---------------------------------------------------------------------------------------------------------------------
// Bounded read

// why: guards rule:security-standards readBoundedFile and readBoundedText read plain files cleanly
test('reads a plain file whole, as a Buffer and as text', () => {
	const dir = tmp();
	try {
		const f = path.join(dir, 'a.txt');
		fs.writeFileSync(f, 'hello bounded\n');
		assert.ok(Buffer.isBuffer(readBoundedFile(f)));
		assert.equal(readBoundedText(f), 'hello bounded\n');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches missing files and directories so readBoundedFile returns structured SafeReadError codes
test('a missing file is MISSING_FILE, a folder is NOT_REGULAR_FILE', () => {
	const dir = tmp();
	try {
		assert.equal(codeOf(() => readBoundedFile(path.join(dir, 'nope.txt'))), 'MISSING_FILE');
		assert.equal(codeOf(() => readBoundedFile(dir)), 'NOT_REGULAR_FILE');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards the 512 KiB hard ceiling rejects oversize files
test('the 512 KiB ceiling holds: the last allowed byte reads, one more is FILE_OVERSIZE', () => {
	assert.equal(typeof SAFE_READ_MAX_BYTES, 'number', 'SAFE_READ_MAX_BYTES is exported');
	const dir = tmp();
	try {
		const at = path.join(dir, 'at-cap.bin');
		const over = path.join(dir, 'over-cap.bin');
		fs.writeFileSync(at, Buffer.alloc(SAFE_READ_MAX_BYTES, 0x61));
		fs.writeFileSync(over, Buffer.alloc(SAFE_READ_MAX_BYTES + 1, 0x61));
		assert.equal(readBoundedFile(at).length, SAFE_READ_MAX_BYTES);
		assert.equal(codeOf(() => readBoundedFile(over)), 'FILE_OVERSIZE');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards maxBytes clamps above 512 KiB and treats null, empty, boolean, NaN, negative, and Infinity as 512 KiB
test('a caller maxBytes below the ceiling wins; one above it is clamped to 512 KiB', () => {
	assert.equal(typeof SAFE_READ_MAX_BYTES, 'number', 'SAFE_READ_MAX_BYTES is exported');
	const dir = tmp();
	try {
		const small = path.join(dir, 's.txt');
		const big = path.join(dir, 'b.bin');
		fs.writeFileSync(small, 'x'.repeat(100));
		fs.writeFileSync(big, Buffer.alloc(SAFE_READ_MAX_BYTES + 1, 0x62));
		assert.equal(readBoundedFile(small, { maxBytes: 100 }).length, 100);
		assert.equal(codeOf(() => readBoundedFile(small, { maxBytes: 99 })), 'FILE_OVERSIZE');
		assert.equal(codeOf(() => readBoundedFile(big, { maxBytes: 10 * 1024 * 1024 })), 'FILE_OVERSIZE', 'a 10 MiB ask is still 512 KiB');
		for (const bad of [null, '', false, Number.NaN, -1, Infinity, 'abc']) {
			let got;
			assert.doesNotThrow(() => { got = readBoundedFile(small, { maxBytes: bad }); }, `small reads with maxBytes=${String(bad)}`);
			assert.equal(got.length, 100, `small reads with maxBytes=${String(bad)}`);
			assert.equal(codeOf(() => readBoundedFile(big, { maxBytes: bad })), 'FILE_OVERSIZE', `big rejected with maxBytes=${String(bad)}`);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: catches TOCTOU dev/ino swap, O_NOFOLLOW ELOOP, post-open ancestor swap, and READ_FAULT through opts.fs
test('readBoundedFile honors opts.fs and catches TOCTOU swap, O_NOFOLLOW ELOOP, parent swap, and READ_FAULT', () => {
	const target = path.resolve(path.parse(HERE).root, 'sr-toctou', 'a.txt');
	const plainStat = (over = {}) => ({ isSymbolicLink: () => false, isFile: () => true, nlink: 1, size: 3, dev: 1, ino: 10, ...over });
	const baseMock = (over = {}) => ({
		lstatSync: (p) => (p === target ? plainStat() : { isSymbolicLink: () => false }),
		readlinkSync: () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); },
		openSync: () => 42,
		fstatSync: () => plainStat(),
		readSync: (_fd, buf) => { buf.write('abc'); return 3; },
		closeSync: () => {},
		...over,
	});
	assert.equal(codeOf(() => readBoundedFile(target, { fs: baseMock({ fstatSync: () => plainStat({ ino: 99 }) }) })), 'FILE_CHANGED');
	assert.equal(codeOf(() => readBoundedFile(target, { fs: baseMock({ openSync: () => { throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' }); } }) })), 'SYMLINK_REJECTED');
	assert.equal(codeOf(() => readBoundedFile(target, { fs: baseMock({ readSync: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } }) })), 'READ_FAULT');
	// Post-open parent-folder swap to symlink/junction must be caught as FILE_CHANGED.
	let opened = false;
	const parentDir = path.dirname(target);
	const swapMock = baseMock({
		lstatSync: (p) => {
			if (p === target) return plainStat();
			if (p === parentDir && opened) return { isSymbolicLink: () => true };
			return { isSymbolicLink: () => false };
		},
		openSync: () => { opened = true; return 42; },
	});
	assert.equal(codeOf(() => readBoundedFile(target, { fs: swapMock })), 'FILE_CHANGED');
	// Unresolved OS aliases (macOS /var -> /private/var, Win32 8.3 short names) with stopAt=null must succeed when realpath stays stable, and fail closed if realpath shifts across open.
	const stableAliasMock = baseMock({
		realpathSync: () => path.join(path.dirname(target), '..', 'private', 'sr-toctou', 'a.txt'),
		statSync: () => plainStat(),
	});
	assert.equal(readBoundedText(target, { platform: 'darwin', fs: stableAliasMock }), 'abc');
	assert.equal(readBoundedText(target, { platform: 'win32', fs: stableAliasMock }), 'abc');
	let realCalls = 0;
	const shiftedRealMock = baseMock({
		realpathSync: () => (++realCalls === 1 ? target : path.join(path.dirname(target), 'other.txt')),
		statSync: () => plainStat(),
	});
	assert.equal(codeOf(() => readBoundedFile(target, { platform: 'darwin', fs: shiftedRealMock })), 'FILE_CHANGED');
});

// why: guards rule:security-standards symlinked leaf files are refused before reading
test('a file that is a symlink is refused and its target is never read', (t) => {
	assert.equal(typeof SafeReadError, 'function', 'SafeReadError is exported');
	const dir = tmp();
	try {
		const real = path.join(dir, 'real.txt');
		const lnk = path.join(dir, 'lnk.txt');
		fs.writeFileSync(real, 'secret target');
		if (!link(real, lnk, 'file')) return t.skip('this OS will not create a file symlink here');
		assert.equal(codeOf(() => readBoundedFile(lnk)), 'SYMLINK_REJECTED');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards files behind symlinked or junctioned folders are refused
test('a file behind a symlinked or junctioned folder is refused', { windows: 'also' }, (t) => {
	const dir = tmp();
	try {
		const realDir = path.join(dir, 'real');
		const lnkDir = path.join(dir, 'lnk');
		fs.mkdirSync(realDir);
		fs.writeFileSync(path.join(realDir, 'a.txt'), 'x');
		if (!link(realDir, lnkDir, 'dir')) return t.skip('this OS will not create a folder link here');
		assert.equal(codeOf(() => readBoundedFile(path.join(lnkDir, 'a.txt'))), 'SYMLINK_REJECTED');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards hardlinked files (nlink > 1) are rejected
test('a hardlinked file (nlink 2) is HARDLINK_REJECTED, on the path and not only by a later check', { windows: 'also' }, (t) => {
	const dir = tmp();
	try {
		const a = path.join(dir, 'a.txt');
		const b = path.join(dir, 'b.txt');
		fs.writeFileSync(a, 'x');
		try { fs.linkSync(a, b); } catch { return t.skip('this filesystem has no hardlinks'); }
		assert.equal(codeOf(() => readBoundedFile(a)), 'HARDLINK_REJECTED');
		assert.equal(codeOf(() => readBoundedFile(b)), 'HARDLINK_REJECTED');
		fs.unlinkSync(b);
		assert.equal(readBoundedText(a), 'x', 'back to one link, it reads');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards stopAt bounds the ancestor walk so links above stopAt are allowed
test('stopAt ends the ancestor walk: a link above it does not refuse the read', { windows: 'also' }, (t) => {
	const dir = tmp();
	try {
		const realDir = path.join(dir, 'real');
		const lnkDir = path.join(dir, 'lnk');
		fs.mkdirSync(realDir);
		fs.mkdirSync(path.join(realDir, 'inner'));
		fs.writeFileSync(path.join(realDir, 'inner', 'a.txt'), 'ok');
		if (!link(realDir, lnkDir, 'dir')) return t.skip('this OS will not create a folder link here');
		const viaLink = path.join(lnkDir, 'inner', 'a.txt');
		assert.equal(codeOf(() => readBoundedFile(viaLink)), 'SYMLINK_REJECTED');
		assert.equal(readBoundedText(viaLink, { stopAt: path.join(lnkDir, 'inner') }), 'ok');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: pin: SafeReadError carries a structured code and inherits from Error
test('SafeReadError carries a code and is an Error', () => {
	assert.equal(typeof SafeReadError, 'function', 'SafeReadError is exported');
	const err = new SafeReadError('boom', 'FILE_OVERSIZE');
	assert.ok(err instanceof Error);
	assert.equal(err.code, 'FILE_OVERSIZE');
	assert.equal(err.name, 'SafeReadError');
	assert.equal(new SafeReadError('x').code, 'SAFE_READ_FAULT');
});

// ---------------------------------------------------------------------------------------------------------------------
// hasSymlinkAncestor on the real filesystem

// why: guards rule:security-standards hasSymlinkAncestor returns false for plain directories and missing leaves
test('hasSymlinkAncestor: a plain chain and a missing leaf are not links', () => {
	const dir = tmp();
	try {
		fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
		assert.equal(hasSymlinkAncestor(path.join(dir, 'a', 'b')), false);
		assert.equal(hasSymlinkAncestor(path.join(dir, 'a', 'b', 'not-yet', 'file.txt')), false, 'ENOENT is not a link');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards hasSymlinkAncestor detects links on the target and any ancestor
test('hasSymlinkAncestor: a link on the path, or as the target itself, is found', { windows: 'also' }, (t) => {
	const dir = tmp();
	try {
		const realDir = path.join(dir, 'real');
		const lnkDir = path.join(dir, 'lnk');
		fs.mkdirSync(path.join(realDir, 'sub'), { recursive: true });
		if (!link(realDir, lnkDir, 'dir')) return t.skip('this OS will not create a folder link here');
		assert.equal(hasSymlinkAncestor(lnkDir), true, 'the target is itself a link');
		assert.equal(hasSymlinkAncestor(path.join(lnkDir, 'sub')), true, 'a link above the target');
		assert.equal(hasSymlinkAncestor(path.join(lnkDir, 'sub', 'missing.txt')), true, 'a link above a missing leaf');
		assert.equal(hasSymlinkAncestor(path.join(realDir, 'sub')), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards hasSymlinkAncestor checks stopAt inclusively and stops above it
test('hasSymlinkAncestor: stopAt is inclusive and ends the walk', { windows: 'also' }, (t) => {
	const dir = tmp();
	try {
		const realDir = path.join(dir, 'real');
		const lnkDir = path.join(dir, 'lnk');
		fs.mkdirSync(path.join(realDir, 'sub'), { recursive: true });
		if (!link(realDir, lnkDir, 'dir')) return t.skip('this OS will not create a folder link here');
		const below = path.join(lnkDir, 'sub');
		assert.equal(hasSymlinkAncestor(below, below), false, 'stopped at the target before the link above it');
		assert.equal(hasSymlinkAncestor(below, lnkDir), true, 'stopAt is itself checked');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------------------------------------------------------------
// hasSymlinkAncestor invariants through the { platform, fs } seam

// why: guards rule:security-standards hasSymlinkAncestor fails closed on every non-ENOENT error
test('invariant 1: fail closed on any error that is not ENOENT', () => {
	const base = path.resolve(path.parse(HERE).root, 'sr-fail');
	const leaf = path.join(base, 'a', 'b');
	for (const code of ['EACCES', 'EPERM', 'EIO', 'ELOOP', 'ENOTDIR', 'UNKNOWN']) {
		const fsImpl = fakeFs({ [path.join(base, 'a')]: { lstatCode: code } });
		for (const platform of ['linux', 'win32', 'darwin']) {
			assert.equal(hasSymlinkAncestor(leaf, null, { platform, fs: fsImpl }), true, `${code} on ${platform} refuses`);
		}
	}
	assert.equal(hasSymlinkAncestor(leaf, null, { platform: 'linux', fs: fakeFs({}) }), false, 'ENOENT everywhere is not a link');
	const thrownNonError = { lstatSync() { throw 'a string, not an Error'; }, readlinkSync() { throw new Error('unused'); } };
	assert.equal(hasSymlinkAncestor(leaf, null, { platform: 'linux', fs: thrownNonError }), true, 'an unknown thrown value refuses');
});

// why: guards rule:security-standards hasSymlinkAncestor detects Windows junctions through readlink
test('invariant 2: a Windows junction that lstat calls plain is found through readlink', () => {
	const base = path.resolve(path.parse(HERE).root, 'sr-junction');
	const junction = path.join(base, 'jct');
	const leaf = path.join(junction, 'file.txt');
	const fsImpl = fakeFs({ [junction]: { junction: true } });
	assert.equal(hasSymlinkAncestor(leaf, null, { platform: 'win32', fs: fsImpl }), true, 'readlink answers on win32');
	assert.equal(hasSymlinkAncestor(leaf, null, { platform: 'linux', fs: fsImpl }), false, 'lstat alone decides off win32');
	const denied = fakeFs({ [junction]: { readlinkCode: 'EACCES' } });
	assert.equal(hasSymlinkAncestor(leaf, null, { platform: 'win32', fs: denied }), true, 'a readlink fault on win32 refuses');
	for (const code of ['EINVAL', 'ENOENT', 'ENOTDIR', 'EISDIR']) {
		const plain = fakeFs({ [junction]: { readlinkCode: code } });
		assert.equal(hasSymlinkAncestor(junction, null, { platform: 'win32', fs: plain, }), false, `${code} from readlink means "not a link"`);
	}
});

// why: guards rule:security-standards live Windows junctions are detected as links while plain folders are not
test('invariant 2 (live): on Windows a real junction is found and a real folder is not', { windows: true }, (t) => {
	if (process.platform !== 'win32') return t.skip('junctions are a Windows object');
	const dir = tmp();
	try {
		const realDir = path.join(dir, 'real');
		const jct = path.join(dir, 'jct');
		fs.mkdirSync(realDir);
		fs.symlinkSync(realDir, jct, 'junction');
		assert.equal(hasSymlinkAncestor(jct), true);
		assert.equal(hasSymlinkAncestor(path.join(jct, 'x.txt')), true);
		assert.equal(hasSymlinkAncestor(realDir), false);
		assert.equal(hasSymlinkAncestor(path.parse(dir).root), false, 'a drive root is not a link');
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// why: guards rule:security-standards macOS /var, /tmp, and /etc system links are skipped on darwin only
test('invariant 3: macOS /var, /tmp and /etc are skipped on darwin and only there', () => {
	for (const p of ['/var', '/tmp', '/etc']) {
		assert.equal(isDarwinSystemLink(p, 'darwin'), true, p);
		assert.equal(isDarwinSystemLink(p, 'linux'), false, `${p} on linux`);
		assert.equal(isDarwinSystemLink(p, 'win32'), false, `${p} on win32`);
	}
	assert.equal(isDarwinSystemLink('/var/folders', 'darwin'), false, 'only the three links themselves');
	assert.equal(isDarwinSystemLink('/usr', 'darwin'), false);
	if (path.sep !== '/') return;
	const fsImpl = fakeFs({ '/var': { link: true }, '/tmp': { link: true }, '/etc': { link: true } });
	for (const p of ['/var/x/y', '/tmp/x/y', '/etc/x/y']) {
		assert.equal(hasSymlinkAncestor(p, null, { platform: 'darwin', fs: fsImpl }), false, `${p} on darwin`);
		assert.equal(hasSymlinkAncestor(p, null, { platform: 'linux', fs: fsImpl }), true, `${p} on linux is a real link`);
	}
	const other = fakeFs({ '/usr': { link: true } });
	assert.equal(hasSymlinkAncestor('/usr/x', null, { platform: 'darwin', fs: other }), true, 'darwin skips only the three');
});

// why: guards rule:security-standards stopAt compares case-insensitively on win32 and darwin only
test('invariant 4: stopAt compares case-insensitively on win32 and darwin only', () => {
	const base = path.resolve(path.parse(HERE).root, 'sr-case');
	const target = path.join(base, 'stop', 'leaf.txt');
	const stopUpper = path.join(base, 'STOP');
	const fsImpl = fakeFs({ [base]: { link: true } });
	assert.equal(hasSymlinkAncestor(target, stopUpper, { platform: 'win32', fs: fsImpl }), false, 'win32 folds, so it stops at stop');
	assert.equal(hasSymlinkAncestor(target, stopUpper, { platform: 'darwin', fs: fsImpl }), false, 'darwin folds, so it stops at stop');
	assert.equal(hasSymlinkAncestor(target, stopUpper, { platform: 'linux', fs: fsImpl }), true, 'linux is case-sensitive: stop never matches, the walk reaches the link');
	assert.equal(hasSymlinkAncestor(target, path.join(base, 'stop'), { platform: 'linux', fs: fsImpl }), false, 'an exact match stops on linux');
});

// ---------------------------------------------------------------------------------------------------------------------
// HOST_PATH_RE and the scrub

// why: guards rule:security-standards HOST_PATH_RE matches drive, UNC, and home paths while ignoring relative paths
test('HOST_PATH_RE matches drive, UNC and home-folder paths and leaves relative paths alone', () => {
	assert.ok(HOST_PATH_RE instanceof RegExp, 'HOST_PATH_RE is exported');
	const winU = ['C:', 'Users', 'Example', 'Desktop', 'x.txt'].join('\\');
	const winSlash = ['c:', 'Users', 'example', 'x'].join('/');
	const macU = ['', 'Users', 'example', 'Desktop', 'x'].join('/');
	const nixU = ['', 'home', 'example', '.ssh', 'id'].join('/');
	for (const p of [winU, winSlash, '\\\\server\\share\\dir\\f', macU, nixU, '/root/.bashrc']) {
		assert.ok(HOST_PATH_RE.test(`opened ${p} ok`), p);
	}
	for (const p of ['tests/safe-read.test.mjs', './user/kit-tools/a.mjs', ['user/kit-tools', 'Users', 'x'].join('/'), ['https://example.com', 'home', 'page'].join('/'), 'a:b', 'v2.6.1']) {
		assert.ok(!HOST_PATH_RE.test(p), p);
	}
});

// why: guards rule:security-standards scrubText redacts host paths without swallowing the rest of the line
test('scrubText replaces host paths and keeps the rest of the line', () => {
	const out = scrubText(`cannot read ${['C:', 'Users', 'Alice', 'a.txt'].join('\\')} and ${['', 'home', 'alice', 'x.log'].join('/')} now`);
	assert.ok(!/Alice|home\/alice/.test(out), out);
	assert.ok(out.includes(REDACTED_PATH));
	assert.ok(out.startsWith('cannot read '));
	assert.equal(out, `cannot read ${REDACTED_PATH} and ${REDACTED_PATH} now`);
	assert.equal(scrubText('nothing to hide here'), 'nothing to hide here');
});

// why: guards rule:security-standards scrubText removes secret shapes from secret-patterns.mjs without leaking
test('scrubText removes every secret shape secret-patterns.mjs knows, and none leaks', async () => {
	const { SECRET_VALUE } = await import(pathToFileURL(SECRET_PATTERNS).href);
	const samples = {
		'anthropic key': `sk-ant-${'a1B2'.repeat(8)}`,
		'github token': `ghp_${'x9Y8'.repeat(9)}`,
		// Built at run time so this file holds no secret-shaped literal for the commit scan to flag.
		'aws access key': ['AKIA', 'ABCDEFGHIJKLMNOP'].join(''),
		'private key block': ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' '),
		'slack token': `xoxb-${'1234567890'.repeat(3)}`,
		'jwt': ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcdefghijklmnop'].join('.'),
	};
	for (const [name, secret] of Object.entries(samples)) {
		assert.ok(SECRET_VALUE.some(([n, re]) => n === name && re.test(secret)), `sample for ${name} is a real match`);
		const out = scrubText(`log line before ${secret} after`);
		assert.ok(!out.includes(secret), `${name} leaked: ${out}`);
		assert.ok(out.includes(REDACTED_SECRET), name);
		assert.ok(out.startsWith('log line before ') && out.endsWith(' after'), name);
	}
});

// why: pin: scrubText stays stateless across repeated calls with no global-regex lastIndex carry-over
test('scrubText is stateless across calls (no global-regex lastIndex carry-over)', () => {
	const line = `token ghp_${'x9Y8'.repeat(9)} at ${['C:', 'Users', 'Example', 'f'].join('\\')}`;
	const first = scrubText(line);
	for (let i = 0; i < 5; i += 1) assert.equal(scrubText(line), first);
	assert.ok(!SECRET_RE_LEAK(first));
});

function SECRET_RE_LEAK(text) {
	return /ghp_|Example/.test(text);
}

// why: catches secret prefix leakage when scrubText truncates output with maxLength
test('scrubText takes any value and can cut the result after scrubbing', () => {
	assert.equal(scrubText(null), '');
	assert.equal(scrubText(undefined), '');
	assert.equal(scrubText(42), '42');
	assert.equal(scrubText('abcdefghij', { maxLength: 4 }), 'abcd');
	const secret = `ghp_${'x9Y8'.repeat(9)}`;
	const cut = scrubText(`${secret} ${secret}`, { maxLength: 12 });
	assert.ok(cut.length <= 12 && !cut.includes('ghp_') && !cut.includes('x9Y8'), 'the cut comes after the scrub, so a cut never leaves a secret prefix');
});
