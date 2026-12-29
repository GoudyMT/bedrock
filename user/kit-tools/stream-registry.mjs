// SSE Stream Registry and Router (#207-P1): zero-dep, pure ASCII.
// Enforces max concurrent SSE clients (default 8, 503 on overflow), periodic :ping keepalive,
// schemaVersion: 1 stamping, stream slug filtering, per-client drain-timeout backpressure eviction,
// and leak-free cleanup on client disconnect or registry close().

export const SSE_MAX_CLIENTS = 8;
export const SSE_PING_MS = 15000;
export const SSE_DRAIN_TIMEOUT_MS = 5000;
export const SSE_SCHEMA_VERSION = 1;

const SSE_STREAM_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_DROPPED_LOG = 1000;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sanitizeHeaderValue = (v) => String(v).replace(/[\r\n]+/g, ' ').trim();

function normalizeStreams(stream) {
	if (stream === undefined || stream === null || stream === '' || stream === 'all' || stream === '*') {
		return null;
	}
	const raw = typeof stream === 'string'
		? stream.split(',').map((s) => s.trim()).filter(Boolean)
		: (Array.isArray(stream) || stream instanceof Set ? [...stream] : null);
	if (!raw || raw.length === 0) return null;
	const set = new Set();
	for (const item of raw) {
		if (typeof item !== 'string') continue;
		const slug = item.trim();
		if (!slug) continue;
		if (slug === 'all' || slug === '*') return null;
		if (SSE_STREAM_RE.test(slug)) set.add(slug);
	}
	return set.size > 0 ? set : null;
}

/**
 * Shallow-clones an event object and stamps schemaVersion: 1 when absent.
 *
 * Args:
 *     event: plain event object
 *
 * Returns:
 *     cloned event object carrying schemaVersion
 */
export function stampEvent(event) {
	if (!isObject(event)) return { schemaVersion: SSE_SCHEMA_VERSION, data: event };
	return event.schemaVersion === undefined
		? { ...event, schemaVersion: SSE_SCHEMA_VERSION }
		: { ...event };
}

/**
 * Formats an event object as a single SSE wire frame with schemaVersion stamped.
 *
 * Args:
 *     event: event object to serialize
 *     opts: optional { eventName, id }
 *
 * Returns:
 *     SSE frame string ending with "\n\n"
 */
export function formatSseFrame(event, opts = {}) {
	const payload = stampEvent(event);
	const rawName = opts.eventName !== undefined
		? opts.eventName
		: (payload.event ?? payload.kind ?? payload.type ?? 'message');
	const eventName = sanitizeHeaderValue(rawName) || 'message';
	const rawId = opts.id !== undefined ? opts.id : payload.id;
	const idLine = rawId !== undefined && rawId !== null && String(rawId).trim() !== ''
		? `id: ${sanitizeHeaderValue(rawId)}\n`
		: '';
	const data = JSON.stringify(payload).replace(/[\r\n]/g, '');
	return `${idLine}event: ${eventName}\ndata: ${data}\n\n`;
}

/**
 * Creates a bounded SSE client registry with keepalive pings and stalled-client eviction.
 *
 * Args:
 *     opts: { maxClients?, pingMs?, drainTimeoutMs?, onDrop?, defaultHeaders? }
 *
 * Returns:
 *     { addClient, register, removeClient, hasClient, listClientIds, broadcast, ping, close, getStats }
 */
export function createStreamRegistry(opts = {}) {
	const maxClients = Number.isInteger(opts.maxClients) && opts.maxClients >= 1
		? Math.min(opts.maxClients, SSE_MAX_CLIENTS)
		: SSE_MAX_CLIENTS;
	const pingMs = opts.pingMs === 0 || opts.pingMs === false || opts.pingMs === null
		? 0
		: (typeof opts.pingMs === 'number' && Number.isFinite(opts.pingMs) && opts.pingMs > 0
			? opts.pingMs
			: SSE_PING_MS);
	const drainTimeoutMs = typeof opts.drainTimeoutMs === 'number' && Number.isFinite(opts.drainTimeoutMs) && opts.drainTimeoutMs > 0
		? opts.drainTimeoutMs
		: SSE_DRAIN_TIMEOUT_MS;
	const onDrop = typeof opts.onDrop === 'function' ? opts.onDrop : null;
	const defaultHeaders = isObject(opts.defaultHeaders) ? { ...opts.defaultHeaders } : null;

	const clients = new Map();
	const droppedStalledIds = [];
	let totalDropped = 0;
	let seq = 0;
	let pingTimer = null;
	let closed = false;

	function stopPingTimerIfIdle() {
		if (clients.size === 0 && pingTimer !== null) {
			clearInterval(pingTimer);
			pingTimer = null;
		}
	}

	function ensurePingTimer() {
		if (pingMs <= 0 || closed || pingTimer !== null || clients.size === 0) return;
		pingTimer = setInterval(() => {
			ping();
		}, pingMs);
		if (typeof pingTimer.unref === 'function') pingTimer.unref();
	}

	function clearDrainTimer(client) {
		if (client.drainTimer !== null) {
			clearTimeout(client.drainTimer);
			client.drainTimer = null;
		}
	}

	function detachListeners(client) {
		const { res, onClose, onError, onDrain } = client;
		const off = typeof res.off === 'function'
			? (ev, fn) => res.off(ev, fn)
			: (typeof res.removeListener === 'function' ? (ev, fn) => res.removeListener(ev, fn) : null);
		if (!off) return;
		try {
			off('close', onClose);
			off('error', onError);
			off('drain', onDrain);
		} catch { /* ignore listener cleanup errors */ }
	}

	function removeClient(clientId, reason = 'manual', endMode = 'none') {
		const client = clients.get(clientId);
		if (!client) return false;
		clients.delete(clientId);
		client.closed = true;
		clearDrainTimer(client);
		detachListeners(client);
		stopPingTimerIfIdle();

		totalDropped += 1;
		if (reason === 'drain_timeout') {
			droppedStalledIds.push(clientId);
			if (droppedStalledIds.length > MAX_DROPPED_LOG) droppedStalledIds.shift();
		}

		if (endMode === 'destroy') {
			try {
				if (typeof client.res.destroy === 'function') client.res.destroy();
				else if (typeof client.res.end === 'function' && !client.res.writableEnded) client.res.end();
			} catch { /* ignore close errors */ }
		} else if (endMode === 'end') {
			try {
				if (typeof client.res.end === 'function' && !client.res.writableEnded) client.res.end();
				else if (typeof client.res.destroy === 'function') client.res.destroy();
			} catch { /* ignore close errors */ }
		}

		if (onDrop) {
			try { onDrop(clientId, reason); } catch { /* callback errors never break cleanup */ }
		}
		return true;
	}

	function writeToClient(client, chunk) {
		if (client.closed || client.res.destroyed || client.res.writableEnded) {
			removeClient(client.id, 'close', 'none');
			return false;
		}
		let ok;
		try {
			ok = client.res.write(chunk);
		} catch {
			removeClient(client.id, 'write_error', 'destroy');
			return false;
		}
		const needsDrain = ok === false || client.res.writableNeedDrain === true;
		if (needsDrain && client.drainTimer === null && !client.closed) {
			const timer = setTimeout(() => {
				client.drainTimer = null;
				removeClient(client.id, 'drain_timeout', 'destroy');
			}, drainTimeoutMs);
			if (typeof timer.unref === 'function') timer.unref();
			client.drainTimer = timer;
		}
		return true;
	}

	function writeOverflow(res, reason, status) {
		const body = JSON.stringify({ ok: false, error: reason, maxClients });
		try {
			if (typeof res.writeHead === 'function' && !res.headersSent) {
				res.writeHead(status, {
					'Content-Type': 'application/json; charset=utf-8',
					'Cache-Control': 'no-store',
					'X-Content-Type-Options': 'nosniff',
				});
			}
			if (typeof res.end === 'function' && !res.writableEnded) {
				res.end(body);
			}
		} catch { /* ignore response errors on overflow */ }
	}

	function addClient(res, clientOpts = {}) {
		if (!res || typeof res.write !== 'function') {
			return { ok: false, clientId: null, status: 400, reason: 'INVALID_RESPONSE' };
		}
		if (closed) {
			if (clientOpts.writeError !== false) writeOverflow(res, 'REGISTRY_CLOSED', 503);
			return { ok: false, clientId: null, status: 503, reason: 'REGISTRY_CLOSED' };
		}
		if (clients.size >= maxClients) {
			if (clientOpts.writeError !== false) writeOverflow(res, 'SSE_MAX_CLIENTS', 503);
			return { ok: false, clientId: null, status: 503, reason: 'SSE_MAX_CLIENTS' };
		}

		seq += 1;
		const requestedId = typeof clientOpts.id === 'string' && clientOpts.id.trim() !== ''
			? sanitizeHeaderValue(clientOpts.id)
			: '';
		let clientId = requestedId || `sse-${seq}`;
		while (clients.has(clientId)) {
			seq += 1;
			clientId = requestedId ? `${requestedId}-${seq}` : `sse-${seq}`;
		}
		const streams = normalizeStreams(clientOpts.stream);

		if (typeof res.writeHead === 'function' && !res.headersSent) {
			const headers = {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-store',
				'Connection': 'keep-alive',
				'X-Content-Type-Options': 'nosniff',
				...(defaultHeaders || {}),
				...(isObject(clientOpts.headers) ? clientOpts.headers : {}),
			};
			res.writeHead(200, headers);
			if (typeof res.flushHeaders === 'function') {
				try { res.flushHeaders(); } catch { /* ignore flush errors */ }
			}
		}

		const client = {
			id: clientId,
			res,
			streams,
			drainTimer: null,
			closed: false,
			onClose: () => removeClient(clientId, 'close', 'none'),
			onError: () => removeClient(clientId, 'error', 'destroy'),
			onDrain: () => clearDrainTimer(client),
		};

		if (typeof res.on === 'function') {
			res.on('close', client.onClose);
			res.on('error', client.onError);
			res.on('drain', client.onDrain);
		}

		clients.set(clientId, client);
		ensurePingTimer();
		return { ok: true, clientId, status: 200, reason: null };
	}

	function ping() {
		if (closed || clients.size === 0) return { sent: 0 };
		let sent = 0;
		for (const client of [...clients.values()]) {
			if (writeToClient(client, ':ping\n\n')) sent += 1;
		}
		return { sent };
	}

	function broadcast(event, broadcastOpts = {}) {
		if (closed || !isObject(event)) {
			return { sent: 0, skipped: 0, stalled: 0, schemaVersion: SSE_SCHEMA_VERSION };
		}
		const payload = stampEvent(event);
		const eventStream = typeof broadcastOpts.stream === 'string' && broadcastOpts.stream.trim() !== ''
			? broadcastOpts.stream.trim()
			: (typeof payload.stream === 'string' && payload.stream.trim() !== '' ? payload.stream.trim() : null);
		const frame = formatSseFrame(payload, broadcastOpts);

		let sent = 0;
		let skipped = 0;
		let stalled = 0;
		for (const client of [...clients.values()]) {
			if (client.streams !== null && (!eventStream || !client.streams.has(eventStream))) {
				skipped += 1;
				continue;
			}
			if (writeToClient(client, frame)) {
				sent += 1;
				if (client.drainTimer !== null) stalled += 1;
			}
		}
		return { sent, skipped, stalled, payload, frame, schemaVersion: payload.schemaVersion };
	}

	function close() {
		closed = true;
		if (pingTimer !== null) {
			clearInterval(pingTimer);
			pingTimer = null;
		}
		for (const clientId of [...clients.keys()]) {
			const client = clients.get(clientId);
			const endMode = client && client.drainTimer !== null ? 'destroy' : 'end';
			removeClient(clientId, 'registry_close', endMode);
		}
		clients.clear();
		return { ok: true, closed: true };
	}

	function getStats() {
		return {
			activeClients: clients.size,
			maxClients,
			droppedStalledIds: [...droppedStalledIds],
			totalDropped,
			schemaVersion: SSE_SCHEMA_VERSION,
			closed,
		};
	}

	return {
		addClient,
		register: addClient,
		removeClient: (clientId, reason = 'manual') => removeClient(clientId, reason, 'end'),
		hasClient: (clientId) => clients.has(clientId),
		listClientIds: () => [...clients.keys()],
		broadcast,
		ping,
		close,
		getStats,
	};
}
