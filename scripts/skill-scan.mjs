#!/usr/bin/env node
// Static skill supply-chain scanner CLI (Weekly #8/#9/#18, Intake #3/#183).
// Exit codes: 0 = clean, 2 = policy block, 4 = preflight / corrupt vendor-index / scanner error (fail-closed, logged).
import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT_CODES,
  SKILL_SCAN_CONFIG,
  scanSkillTree,
  computeSkillSnapshot,
  verifySkillSnapshot,
  loadVendorIndex,
  verifyVendorEntry,
  checkCommandSupplyChain,
  quarantineGitArchive,
  logSkillScanError,
  buildShadowSoakRow,
} from '../user/kit-tools/skill-scan-core.mjs';

function flagValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function emit(obj, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  } else {
    const status = obj.decision === 'allow' ? 'CLEAN' : obj.exitCode === EXIT_CODES.ERROR ? 'ERROR' : 'BLOCK';
    const detail = obj.error || obj.reason || (Array.isArray(obj.findings) && obj.findings.length ? `${obj.findings.length} finding(s)` : 'ok');
    process.stdout.write(`skill-scan: ${status} (${detail})\n`);
  }
}

function main(argv) {
  const asJson = argv.includes('--json');
  const logPath = flagValue(argv, '--log');

  try {
    const verifyIndexPath = flagValue(argv, '--verify-index');
    if (verifyIndexPath !== null) {
      const loaded = loadVendorIndex(verifyIndexPath, { logPath });
      if (!loaded.ok) {
        emit(loaded, asJson);
        return EXIT_CODES.ERROR;
      }
      const vendorDir = flagValue(argv, '--vendor-dir');
      if (vendorDir) {
        const failures = [];
        for (const section of ['plugins', 'skillGroups']) {
          for (const name of Object.keys(loaded.index[section])) {
            const res = verifyVendorEntry(vendorDir, loaded.index, section, name);
            if (!res.ok) failures.push({ section, name, reason: res.reason });
          }
        }
        if (failures.length) {
          emit({ ok: false, decision: 'deny', exitCode: EXIT_CODES.POLICY_BLOCK, failures, config: SKILL_SCAN_CONFIG }, asJson);
          return EXIT_CODES.POLICY_BLOCK;
        }
      }
      emit({ ok: true, decision: 'allow', exitCode: EXIT_CODES.CLEAN, schemaVersion: loaded.index.schemaVersion, config: SKILL_SCAN_CONFIG }, asJson);
      return EXIT_CODES.CLEAN;
    }

    const rehashDir = flagValue(argv, '--rehash');
    if (rehashDir !== null) {
      const baselinePath = flagValue(argv, '--baseline');
      if (!baselinePath || !fs.existsSync(baselinePath)) {
        const err = 'missing or unreadable baseline snapshot for --rehash';
        logSkillScanError({ logPath, cause: err, code: 'REHASH_BASELINE' });
        emit({ ok: false, decision: 'deny', exitCode: EXIT_CODES.ERROR, error: err }, asJson);
        return EXIT_CODES.ERROR;
      }
      const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      const res = verifySkillSnapshot([rehashDir], baseline);
      emit(res, asJson);
      return res.exitCode;
    }

    const snapDir = flagValue(argv, '--snapshot');
    if (snapDir !== null) {
      const snap = computeSkillSnapshot([snapDir]);
      emit({ ok: true, decision: 'allow', exitCode: EXIT_CODES.CLEAN, snapshot: snap }, asJson);
      return EXIT_CODES.CLEAN;
    }

    const cmdCheck = flagValue(argv, '--check-command');
    if (cmdCheck !== null) {
      const res = checkCommandSupplyChain(cmdCheck);
      const exitCode = res.decision === 'allow' ? EXIT_CODES.CLEAN : EXIT_CODES.POLICY_BLOCK;
      emit({ ok: res.decision === 'allow', ...res, exitCode }, asJson);
      return exitCode;
    }

    if (argv.includes('--quarantine')) {
      const repo = flagValue(argv, '--repo');
      const commitSha = flagValue(argv, '--sha');
      const destDir = flagValue(argv, '--dest');
      const quarantineRoot = flagValue(argv, '--quarantine-root');
      const res = quarantineGitArchive({ repo, commitSha, destDir, quarantineRoot });
      emit(res, asJson);
      return res.exitCode;
    }

    const vendorIdxFlag = flagValue(argv, '--vendor-index');
    if (vendorIdxFlag !== null) {
      const loaded = loadVendorIndex(vendorIdxFlag, { logPath });
      if (!loaded.ok) {
        emit(loaded, asJson);
        return EXIT_CODES.ERROR;
      }
    }

    const hashesFile = flagValue(argv, '--allow-script-hashes');
    let allowedScriptHashes = null;
    if (hashesFile !== null) {
      allowedScriptHashes = JSON.parse(fs.readFileSync(path.resolve(hashesFile), 'utf8'));
    }

    const flagSet = new Set(['--vendor-index', '--allow-script-hashes', '--log', '--soak-log', '--verify-index', '--vendor-dir', '--rehash', '--baseline', '--snapshot', '--check-command', '--repo', '--sha', '--dest', '--quarantine-root']);
    let target = null;
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (flagSet.has(a)) { i++; continue; }
      if (a.startsWith('-')) continue;
      target = a;
      break;
    }

    if (!target || !fs.existsSync(target)) {
      const err = `target skill directory missing or unreadable: ${target || '(none)'}`;
      logSkillScanError({ logPath, cause: err, code: 'TARGET_UNREADABLE' });
      emit({ ok: false, decision: 'deny', exitCode: EXIT_CODES.ERROR, error: err }, asJson);
      return EXIT_CODES.ERROR;
    }

    const res = scanSkillTree(target, { allowedScriptHashes });
    const soakLog = flagValue(argv, '--soak-log');
    if (soakLog) {
      const targetSoak = path.resolve(soakLog);
      const row = buildShadowSoakRow({ clean: res.ok, fp: 0, blocked: res.ok ? 0 : res.findings.length });
      const line = JSON.stringify(row);
      if (Buffer.byteLength(line, 'utf8') <= 400 && !/[^\x00-\x7F]/.test(line)) {
        fs.mkdirSync(path.dirname(targetSoak), { recursive: true });
        let safe = true;
        try {
          const st = fs.lstatSync(targetSoak);
          if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) safe = false;
        } catch (e) {
          if (e && e.code !== 'ENOENT') safe = false;
        }
        if (safe) fs.appendFileSync(targetSoak, `${line}\n`, 'utf8');
      }
    }
    emit(res, asJson);
    return res.exitCode;
  } catch (err) {
    const msg = `scanner error: ${err && err.message ? err.message : String(err)}`;
    logSkillScanError({ logPath, cause: msg, code: 'SCANNER_FAULT' });
    emit({ ok: false, decision: 'deny', exitCode: EXIT_CODES.ERROR, error: msg }, asJson);
    return EXIT_CODES.ERROR;
  }
}

process.exitCode = main(process.argv.slice(2));
