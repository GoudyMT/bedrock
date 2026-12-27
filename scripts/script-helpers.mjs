// Shared zero-dependency helpers for scripts/ (#221-P6-CLEANUP-A Part 2).
import crypto from 'node:crypto';

/** Compute canonical SHA-256 hex for a shadow row object (excluding rowSha256). */
export function computeRowSha256(row) {
	const keys = Object.keys(row || {}).filter((k) => k !== 'rowSha256').sort();
	const canon = {};
	for (const k of keys) canon[k] = row[k];
	return crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}
