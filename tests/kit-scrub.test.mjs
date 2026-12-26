// Tests for kit.mjs scrub(): the #221-P4 fast path (patterns compiled once, a whole-file precheck, a parent-folder cache)
// must report exactly the hits, in exactly the order, that the per-line scan it replaces reported.

import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { scrub, walkSafe } from '../scripts/kit.mjs';

// Built by joining so this file is never a hit in the kit's own scrub.
const WIN_HOME = 'C:\\' + 'Users\\' + 'pat\\notes';
const UNIX_HOME = '/' + 'home/' + 'pat/work';
const ARROW = '\u2192';
const SKIP_DIRS = new Set(['.git', 'node_modules', 'reports', 'vendor']);
const PATH_PATTERN = /[A-Za-z]:\\+Users\\+|\/Users\/[^/\s]+|\/home\/[^/\s]+/;
const CLEAN_ENV = { ...process.env, NODE_TEST_CONTEXT: '1' };

kitTemp.sessionRoot();
function tmp(label) {
  return kitTemp.makeTemp(`kit-scrub-${label}-`);
}
function put(dir, rel, data) {
  const full = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
}
const posixRel = (dir, file) => path.relative(dir, file).split(path.sep).join('/');

// The scan scrub() ran before #221-P4, kept here word for word as the reference the fast path must match.
function referenceScrub(dir, files, words) {
  const hits = [];
  for (const file of files) {
    const rel = posixRel(dir, file);
    if (rel === 'kit.config.json' || rel === 'scrub.local.json' || rel === '.git') continue;
    const raw = /\.png$/i.test(rel) ? pngTextReference(fs.readFileSync(file)) : fs.readFileSync(file, 'utf8');
    const seen = new Set();
    const hit = (kind, i) => { if (!seen.has(kind)) { seen.add(kind); hits.push({ file: rel, line: i + 1, kind }); } };
    raw.split('\n').forEach((line, i) => {
      for (const w of words) {
        const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(^|[^A-Za-z0-9])${esc}([^A-Za-z0-9]|$)`).test(line)) hit(`word:${w}`, i);
      }
      if (PATH_PATTERN.test(line)) hit('path', i);
      if (/[^\x00-\x7F]/.test(line)) hit('non-ascii', i);
    });
  }
  return hits;
}
function pngTextReference(buf) {
  const out = [];
  for (let at = 8; at + 8 <= buf.length;) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === 'tEXt') out.push(data.toString('latin1'));
    at += 12 + len;
  }
  return out.join('\n');
}

const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
}
function png(text) {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
    chunk('IDAT', Buffer.from([0x78, 0x9c, 0xff, 0xfe, 0x80, 0x00])),
    ...(text ? [chunk('tEXt', Buffer.from(text, 'latin1'))] : []),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const WORDS = ['Pat', 'alpha', 'beta', 'a.b+c', 'pat@example.com', 'x(y)', 'C++'];

// A tree of adversarial files: every one is a case where a naive \b rewrite or a flat whole-file match would drift.
function buildFixture(dir) {
  put(dir, 'scrub.local.json', JSON.stringify({ words: WORDS }));
  put(dir, 'docs/adv-underscore.txt', 'first line\nfoo_Pat_bar is a hit because underscore is a boundary\n');
  put(dir, 'docs/adv-regex-meta.txt', 'aXb+c is not a hit\nthe word a.b+c is a hit\nand x(y) too\n');
  put(dir, 'docs/adv-substring.txt', 'Patrick and Patty and alphabet and betamax are not hits\n');
  put(dir, 'docs/adv-adjacent.txt', 'alpha,beta\n(alpha)\n[beta]\n');
  put(dir, 'docs/adv-plus.txt', 'we use C++ daily\nC+++ is odd\n');
  put(dir, 'docs/order.md', `plain\n${ARROW} arrow on line 2\nPat on line 3\n${WIN_HOME} on line 4\nbeta on line 5\nPat again, ${UNIX_HOME}, ${ARROW}\n`);
  put(dir, 'docs/crlf.md', 'one\r\nalpha here\r\n' + WIN_HOME + '\r\n');
  put(dir, 'docs/no-trailing-newline.md', 'Pat');
  put(dir, 'docs/empty.md', '');
  put(dir, 'docs/line-edges.md', 'Pat\nbeta\n\nalpha');
  put(dir, 'docs/clean.md', 'nothing personal here\nstill nothing\n');
  put(dir, 'docs/email.md', 'mail pat@example.com now\n');
  put(dir, 'src/deep/nested/a.js', '// owner Pat\nconst x = 1;\n');
  put(dir, 'src/deep/nested/b.js', 'const y = 2;\n');
  fs.writeFileSync(path.join(dir, 'chart.png'), png('Source\0' + WIN_HOME + ' for Pat'));
  fs.writeFileSync(path.join(dir, 'clean.png'), png('Software\0drawn by the kit'));
  fs.writeFileSync(path.join(dir, 'bare.png'), png(''));
  fs.writeFileSync(path.join(dir, 'zipped.bin'), zlib.deflateSync(Buffer.from('Pat')));
}

// why: guards rule:security-standards; the #221-P4 fast path must report what the per-line scan reported, hit for hit and in order
// planted: {"file":"scripts/kit.mjs","was":"if (!needCount) continue;","to":"if (needCount) continue;"}
test('scrub fast path matches the per-line scan hit for hit and in order (folder without git)', () => {
  const dir = tmp('plain');
  try {
    buildFixture(dir);
    const files = walkSafe(dir, SKIP_DIRS, dir);
    const want = referenceScrub(dir, files, WORDS);
    const got = scrub({ kit: dir, env: CLEAN_ENV });
    assert.ok(want.length >= 15, `the fixture must produce hits (got ${want.length})`);
    assert.deepEqual(got, want);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// why: guards rule:security-standards; the git-aware listing (parent-folder cache) must scan the same files as before
test('scrub fast path matches the per-line scan in a git folder with the parent-folder cache', () => {
  const dir = tmp('git');
  try {
    const init = spawnSync('git', ['init', '-q', '-b', 'main', dir], { encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    buildFixture(dir);
    put(dir, '.gitignore', 'ignored/\n');
    put(dir, 'ignored/leak.md', `Pat ${WIN_HOME}\n`);
    const files = [];
    const all = walkSafe(dir, SKIP_DIRS, dir).filter((f) => !posixRel(dir, f).startsWith('ignored/'));
    for (const f of all.sort((a, b) => (posixRel(dir, a) < posixRel(dir, b) ? -1 : 1))) files.push(f);
    const want = referenceScrub(dir, files, WORDS);
    const got = scrub({ kit: dir, env: CLEAN_ENV });
    assert.deepEqual(got, want);
    assert.equal(got.some((h) => h.file.startsWith('ignored/')), false, 'an ignored file is not scanned');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// why: guards rule:security-standards; a \b boundary would miss a word beside an underscore, a dot or a plus sign
// planted: {"file":"scripts/kit.mjs","was":"(^|[^A-Za-z0-9])${escWord(w)}([^A-Za-z0-9]|$)","to":"\\\\b${escWord(w)}\\\\b"}
test('scrub counts an underscore, a comma and a bracket as a word boundary and never uses \\b', () => {
  const dir = tmp('boundary');
  try {
    put(dir, 'scrub.local.json', JSON.stringify({ words: ['Pat', 'alpha', 'beta', 'a.b+c'] }));
    put(dir, 'u.txt', 'x\nfoo_Pat_bar\n');
    put(dir, 'm.txt', 'a.b+c\n');
    put(dir, 'n.txt', 'aXb+c Patrick alphabet\n');
    put(dir, 'c.txt', 'alpha,beta\n');
    const got = scrub({ kit: dir, env: CLEAN_ENV }).map((h) => `${h.file}:${h.line}:${h.kind}`).sort();
    assert.deepEqual(got, ['c.txt:1:word:alpha', 'c.txt:1:word:beta', 'm.txt:1:word:a.b+c', 'u.txt:2:word:Pat']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// why: guards rule:security-standards; a PNG is read by its text chunks, and the fast path must still read them
// planted: {"file":"scripts/kit.mjs","was":"/\\.png$/i.test(rel) ? pngText(fs.readFileSync(file))","to":"false ? pngText(fs.readFileSync(file))"}
test('scrub reads a PNG tEXt chunk for a home path and a personal word, and passes a clean PNG', () => {
  const dir = tmp('png');
  try {
    put(dir, 'scrub.local.json', JSON.stringify({ words: ['Pat'] }));
    fs.writeFileSync(path.join(dir, 'a.png'), png('Source\0' + WIN_HOME + ' by Pat'));
    fs.writeFileSync(path.join(dir, 'b.png'), png('Software\0drawn by the kit'));
    const got = scrub({ kit: dir, env: CLEAN_ENV }).map((h) => `${h.file}:${h.line}:${h.kind}`);
    assert.deepEqual(got, ['a.png:1:word:Pat', 'a.png:1:path']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// why: guards rule:security-standards; a tree with no personal word list still reports paths and non-ASCII, one per file and kind
// planted: {"file":"scripts/kit.mjs","was":"const needAscii = NON_ASCII.test(text);","to":"const needAscii = false;"}
test('scrub without a word list reports one path hit and one non-ASCII hit per file', () => {
  const dir = tmp('nowords');
  try {
    put(dir, 'x.md', `${WIN_HOME}\n${UNIX_HOME}\n${ARROW}\n${ARROW}\n`);
    put(dir, 'y.md', 'clean\n');
    assert.deepEqual(scrub({ kit: dir, env: CLEAN_ENV }), [
      { file: 'x.md', line: 1, kind: 'path' },
      { file: 'x.md', line: 3, kind: 'non-ascii' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// why: guards rule:security-standards; a clean tree stays clean on the fast path (exit-0 case of the CLI)
// planted: {"file":"scripts/kit.mjs","was":"if (!needCount) continue;","to":"hits.push({ file: rel, line: 1, kind: 'word:clean' }); if (!needCount) continue;"}
test('scrub returns no hits for a clean tree with a word list', () => {
  const dir = tmp('clean');
  try {
    put(dir, 'scrub.local.json', JSON.stringify({ words: WORDS }));
    put(dir, 'a.md', 'nothing here\n');
    put(dir, 'sub/b.md', 'Patrick is not Pat-free? yes: Patrick\n'.replace('Pat-free', 'free'));
    assert.deepEqual(scrub({ kit: dir, env: CLEAN_ENV }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
