// Load guard: refuses to start the commit hook or the full gate while the CPU is busy, and names what is using it.
// Why: a starved machine times tests out and crashes runners, and those false failures cost more than the wait.
// Usage: node .claude/load-guard.cjs [--force] && <the check>. LOAD_GUARD_MAX sets the busy limit in percent
// (default 40, averaged over 3 s). --force is the owner's override: it skips the check.
// Exit 0 = quiet enough (prints nothing); exit 1 = busy (the reason goes to stderr).
const os = require('os');
const path = require('node:path');
const { spawnSync } = require('child_process');

const DEFAULT_MAX = 40;
const DEFAULT_GPU_MAX = 50;
const SAMPLE_MS = 3000;
const MIN_SAMPLE_MS = 250;

/** Parse --sample-ms <n> (or --sample-ms=<n>) from argv, clamped to [MIN_SAMPLE_MS, SAMPLE_MS], defaulting to SAMPLE_MS. */
function parseSampleMs(argv = process.argv) {
	let raw;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--sample-ms' && i + 1 < argv.length) { raw = argv[i + 1]; break; }
		if (typeof argv[i] === 'string' && argv[i].startsWith('--sample-ms=')) { raw = argv[i].slice(12); break; }
	}
	if (raw === undefined || raw === '') return SAMPLE_MS;
	const n = Number(raw);
	if (!Number.isFinite(n)) return SAMPLE_MS;
	return Math.max(MIN_SAMPLE_MS, Math.min(SAMPLE_MS, Math.round(n)));
}

/** Percent of CPU time spent busy across all cores over one sample window. */
async function busyPercent(ms = SAMPLE_MS) {
	const snap = () => os.cpus().reduce((t, c) => {
		const all = Object.values(c.times).reduce((a, b) => a + b, 0);
		return { idle: t.idle + c.times.idle, all: t.all + all };
	}, { idle: 0, all: 0 });
	const a = snap();
	await new Promise((r) => setTimeout(r, ms));
	const b = snap();
	const all = b.all - a.all;
	return all > 0 ? Math.round(100 * (1 - (b.idle - a.idle) / all)) : 0;
}

/** Percent utilization of each NVIDIA GPU via nvidia-smi, or [] when absent or unavailable. */
function gpuBusy() {
	const r = require('./safe-spawn.cjs').tool('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 5000 });
	if (r.error || r.status !== 0) return [];
	return String(r.stdout || '').split(/\r?\n/).map((s) => s.replace(/%/g, '').trim()).filter((s) => /^\d+(?:\.\d+)?$/.test(s)).map(Number);
}

/** The ps arguments that list program names, busiest first: macOS ps has no GNU --sort or --no-headers. */
function psArgs(platform = process.platform) {
	return platform === 'darwin' ? ['-Ao', 'comm', '-r'] : ['-eo', 'comm', '--sort=-pcpu', '--no-headers'];
}

/** The processes with the most CPU time, by name - a hint for the owner, not an exact live reading. */
function topProcesses(n = 3) {
	const r = process.platform === 'win32'
		? spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command',
			`Get-Process | Sort-Object CPU -Descending | Select-Object -First ${n} -ExpandProperty ProcessName`], { cwd: path.dirname(process.execPath), shell: false, windowsHide: true, encoding: 'utf8', timeout: 10000 })
		// ps runs off Windows only, where no folder is searched first; it starts from node's own folder all the same, so
		// the spawn check (scripts/spawn-check.mjs) can see it is safe rather than take it on trust (build 23).
		: require('./safe-spawn.cjs').tool('ps', psArgs(), { encoding: 'utf8', timeout: 10000 });
	// macOS ps keeps its COMM header line.
	return (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && s !== 'COMM').slice(0, n);
}

/**
 * Decide whether the machine is quiet enough to run checks.
 *
 * Args:
 *     input: { busy: percent busy, threshold: CPU limit, top: process names, gpus: GPU percents, gpuThreshold: GPU limit }
 *
 * Returns:
 *     { ok, message } - message explains a refusal and names the processes or GPU load
 */
function checkLoad({ busy, threshold = DEFAULT_MAX, top = [], gpus = [], gpuThreshold = DEFAULT_GPU_MAX }) {
	if (busy > threshold) {
		const who = top.length ? top.join(', ') : 'unknown';
		return { ok: false, message: `CPU is ${busy}% busy (limit ${threshold}%). Using it most: ${who}. Free the CPU or wait, then run again.` };
	}
	const hotGpu = gpus.length ? Math.max(...gpus) : -1;
	if (hotGpu >= gpuThreshold) {
		return { ok: false, message: `GPU is ${hotGpu}% busy (limit ${gpuThreshold}%). Free the GPU or wait, then run again.` };
	}
	return { ok: true, message: '' };
}

async function main() {
	if (process.argv.includes('--force')) return;
	if (process.env.KIT_LOAD_GUARD_OFF === '1' && process.env.LOAD_GUARD_MAX === undefined) return;
	const threshold = process.env.LOAD_GUARD_MAX !== undefined ? Number(process.env.LOAD_GUARD_MAX) : DEFAULT_MAX;
	const gpuThreshold = process.env.LOAD_GUARD_GPU_MAX !== undefined
		? Number(process.env.LOAD_GUARD_GPU_MAX)
		: process.env.LOAD_GUARD_MAX !== undefined ? Math.max(DEFAULT_GPU_MAX, threshold) : DEFAULT_GPU_MAX;
	const busy = await busyPercent(parseSampleMs(process.argv));
	const gpus = gpuBusy();
	const r = checkLoad({ busy, threshold, top: busy > threshold ? topProcesses() : [], gpus, gpuThreshold });
	if (!r.ok) {
		process.stderr.write(r.message + '\n');
		process.exitCode = 1;
	}
}

module.exports = { psArgs, checkLoad, busyPercent, gpuBusy, topProcesses, parseSampleMs, DEFAULT_MAX, DEFAULT_GPU_MAX, SAMPLE_MS, MIN_SAMPLE_MS };
if (require.main === module) main();
