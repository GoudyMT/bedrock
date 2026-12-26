// Tests for kit.mjs retentionPeriodFaults (#221-P1): a read-only advisory that names a cleanupPeriodDays under 180 in the
// Claude folder's settings.json. 11 fixtures: 2 that pass (one with a UTF-8 BOM) and 9 that must be named.

import { test } from './harness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import kitTemp from '../project/.claude/kit-temp.cjs';
import { retentionPeriodFaults } from '../scripts/kit.mjs';

kitTemp.sessionRoot();

// A value with no key shape, so no scanner reads it as a credential; the test only needs to see it never printed.
const SENTINEL = 'sentinel-value-never-echoed-0000';

function homeWith(settingsText, { bom = false } = {}) {
  const home = kitTemp.makeTemp('kit-retention-');
  if (settingsText !== null) fs.writeFileSync(path.join(home, 'settings.json'), (bom ? '\uFEFF' : '') + settingsText);
  return home;
}
const clean = (home) => fs.rmSync(home, { recursive: true, force: true });

function matrix() {
  return [
    { name: 'valid 180', make: () => homeWith('{"cleanupPeriodDays":180}'), ok: true },
    { name: 'valid 365 with a UTF-8 BOM', make: () => homeWith('{"cleanupPeriodDays":365}', { bom: true }), ok: true },
    { name: 'unset key', make: () => homeWith('{"model":"x"}'), ok: false, says: /unset/ },
    { name: 'under 180', make: () => homeWith('{"cleanupPeriodDays":30}'), ok: false, says: /is 30/ },
    { name: 'zero', make: () => homeWith('{"cleanupPeriodDays":0}'), ok: false, says: /is 0/ },
    { name: 'a string "180"', make: () => homeWith('{"cleanupPeriodDays":"180"}'), ok: false, says: /not a whole number/ },
    { name: 'a fraction 180.5', make: () => homeWith('{"cleanupPeriodDays":180.5}'), ok: false, says: /not a whole number/ },
    { name: 'corrupt JSON', make: () => homeWith('{"cleanupPeriodDays": 18'), ok: false, says: /not valid JSON/ },
    { name: 'missing file', make: () => homeWith(null), ok: false, says: /unset/ },
    {
      name: 'a linked Claude folder',
      make: () => {
        const real = homeWith('{"cleanupPeriodDays":365}');
        const link = path.join(kitTemp.makeTemp('kit-retention-link-'), 'claude-home');
        fs.symlinkSync(real, link, 'junction');
        return link;
      },
      ok: false,
      says: /link/,
      after: (link) => { const real = fs.realpathSync(link); if (process.platform === 'win32') fs.rmdirSync(link); else fs.unlinkSync(link); clean(real); clean(path.dirname(link)); },
    },
    { name: 'a secret sentinel beside a short period', make: () => homeWith(`{"env":{"ANY_VALUE":"${SENTINEL}"},"cleanupPeriodDays":30}`), ok: false, says: /is 30/, noEcho: SENTINEL },
  ];
}

// why: guards rule:security-standards and NG-221-P1a..d; the check names a short history setting, reads nothing else and writes nothing
test('retentionPeriodFaults: the 11-fixture matrix passes 2 controls and names the other 9', () => {
  const rows = matrix();
  assert.equal(rows.length, 11);
  for (const row of rows) {
    const home = row.make();
    try {
      const before = fs.existsSync(path.join(home, 'settings.json')) ? fs.readFileSync(path.join(home, 'settings.json'), 'utf8') : null;
      const out = retentionPeriodFaults(home, { minDays: 180 });
      if (row.ok) assert.deepEqual(out, [], `${row.name} must pass`);
      else {
        assert.equal(out.length, 1, `${row.name} must be named once`);
        assert.match(out[0], row.says, row.name);
      }
      if (row.noEcho) assert.equal(out.join('\n').includes(row.noEcho), false, `${row.name}: no other key's value is echoed`);
      const after = fs.existsSync(path.join(home, 'settings.json')) ? fs.readFileSync(path.join(home, 'settings.json'), 'utf8') : null;
      assert.equal(after, before, `${row.name}: the settings file is never written`);
    } finally {
      if (row.after) row.after(home); else clean(home);
    }
  }
});

// why: catches NG-221-P1c regressions where a symlinked settings.json is read through instead of named
test('retentionPeriodFaults: a settings.json that is a link is named and never read through', (t) => {
  const home = homeWith(null);
  const outside = path.join(home, 'elsewhere.json');
  fs.writeFileSync(outside, '{"cleanupPeriodDays":365}');
  try {
    try { fs.symlinkSync(outside, path.join(home, 'settings.json'), 'file'); } catch { fs.symlinkSync(path.dirname(outside), path.join(home, 'settings.json'), 'junction'); }
    const out = retentionPeriodFaults(home, { minDays: 180 });
    assert.equal(out.length, 1);
    assert.match(out[0], /link/);
  } finally {
    clean(home);
  }
});

// why: catches minDays default drift below the 180-day advisory floor or missed naming of a 180 setting
test('retentionPeriodFaults: minDays defaults to 180 and a higher floor names a 180 setting', () => {
  const home = homeWith('{"cleanupPeriodDays":179}');
  try {
    assert.equal(retentionPeriodFaults(home).length, 1);
    fs.writeFileSync(path.join(home, 'settings.json'), '{"cleanupPeriodDays":180}');
    assert.deepEqual(retentionPeriodFaults(home), []);
    assert.equal(retentionPeriodFaults(home, { minDays: 365 }).length, 1);
  } finally {
    clean(home);
  }
});
