#!/usr/bin/env node
// U6 (SCANNERS-RECALL v2.5.0): CLI for Intake #141 trajectory evals and #172 shadow graduation checks.
// Usage:
//   node user/kit-tools/trajectory-eval.mjs eval <jsonl-file> [--threshold <0..1>] [--json]
//   node user/kit-tools/trajectory-eval.mjs events <common-dir> [--run <id>] [--gate <id>] [--threshold <0..1>] [--json]
//   node user/kit-tools/trajectory-eval.mjs shadow <receipt-file> [--gate <id>]
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readTrajectoryEvents } from './event-log.mjs';
import { verifyGraduationReceiptFile } from './shadow-graduation.mjs';
import { evaluateTrajectory, formatTrajectorySummary, scoreTrajectoryFile } from './trajectory-eval-core.mjs';

const USAGE = 'usage: node trajectory-eval.mjs eval <jsonl-file> [--threshold <0..1>] [--json] | events <common-dir> [--run <id>] [--gate <id>] [--threshold <0..1>] [--json] | shadow <receipt-file> [--gate <id>]';

function parseFlags(args) {
	const out = { json: false };
	for (let i = 0; i < args.length; i += 1) {
		const a = args[i];
		if (a === '--json') out.json = true;
		else if (a === '--threshold' && args[i + 1] !== undefined) {
			const n = Number(args[++i]);
			if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error('--threshold must be a number in [0, 1]');
			out.threshold = n;
		} else if (a === '--run' && args[i + 1] !== undefined) {
			out.runId = args[++i];
		} else if (a === '--gate' && args[i + 1] !== undefined) {
			out.gateId = args[++i];
		} else {
			throw new Error(`unknown option: ${a}`);
		}
	}
	return out;
}

function cli(argv) {
	const [cmd, target, ...rest] = argv;
	if (!cmd || !target || !['eval', 'events', 'shadow'].includes(cmd)) {
		process.stderr.write(`${USAGE}\n`);
		return 2;
	}
	try {
		const flags = parseFlags(rest);
		if (cmd === 'shadow') {
			const verdict = verifyGraduationReceiptFile(target, flags.gateId ? { expectedGateId: flags.gateId } : {});
			process.stdout.write(`${JSON.stringify(verdict)}\n`);
			return verdict.ok ? 0 : 1;
		}
		let result;
		if (cmd === 'eval') {
			result = scoreTrajectoryFile(target, { threshold: flags.threshold });
		} else {
			const { rows, malformed } = readTrajectoryEvents(target, { runId: flags.runId, gateId: flags.gateId });
			result = evaluateTrajectory(rows, { threshold: flags.threshold, malformedCount: malformed });
		}
		const output = flags.json || cmd === 'events' || cmd === 'eval'
			? `${JSON.stringify(result)}\n`
			: `${formatTrajectorySummary(result)}\n`;
		process.stdout.write(output);
		return result.ok && !result.triggered ? 0 : 1;
	} catch (e) {
		process.stderr.write(`trajectory-eval: ${e.message}\n`);
		return 2;
	}
}

function runDirectly() {
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (runDirectly()) process.exitCode = cli(process.argv.slice(2));
