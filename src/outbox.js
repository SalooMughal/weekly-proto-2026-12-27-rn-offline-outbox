// Persistent offline outbox. No React, no React Native, no dependencies.
//
// Op shape: { id, entity, type, payload, sent, attempts, nextAt, status, error }
//   id      idempotency key; it never changes across retries or app restarts
//   sent    true once a send was *started*, so the server may already have it
//   status  'pending' | 'failed' (failed ops wait for retry() or discard())

/** Throw from send() when the server was unreachable. Does not use up an attempt. */
export class OfflineError extends Error {}

/** Throw from send() when retrying cannot help, e.g. a 4xx validation error. */
export class PermanentError extends Error {}

const TYPES = new Set(['create', 'update', 'delete']);

function defaultId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const r = () => Math.random().toString(36).slice(2, 12);
  return `${Date.now().toString(36)}-${r()}${r()}`;
}

/**
 * Add an op to the queue, merging it into the entity's last op when that is safe.
 * Only ops that were never sent may be merged: once a request has left the
 * device, changing what its idempotency key means could silently lose an edit.
 */
export function coalesce(ops, op) {
  const own = ops.filter((o) => o.entity === op.entity);
  const last = own.at(-1);

  if (last?.type === 'delete') {
    throw new Error(`"${op.entity}" is already queued for deletion`);
  }
  if (last && op.type === 'create') {
    throw new Error(`"${op.entity}" already has queued changes`);
  }
  if (!last || last.sent || last.status !== 'pending') return [...ops, op];

  if (op.type === 'update') {
    const merged = { ...last, payload: { ...last.payload, ...op.payload } };
    return ops.map((o) => (o === last ? merged : o));
  }
  // A delete makes the unsent op pointless. If that op was the create, the
  // server never heard of the entity, so the delete can vanish as well.
  const rest = ops.filter((o) => o !== last);
  return last.type === 'create' ? rest : [...rest, op];
}

/** Overlay queued ops on the last known server rows, for optimistic rendering. */
export function overlay(rows, ops) {
  const view = new Map(rows.map((r) => [r.id, { ...r, sync: 'synced' }]));
  for (const op of ops) {
    const current = view.get(op.entity);
    const failed = op.status === 'failed' || current?.sync === 'failed';
    const sync = failed ? 'failed' : 'pending';
    if (op.type === 'delete' && op.status !== 'failed') view.delete(op.entity);
    else view.set(op.entity, { ...current, ...op.payload, id: op.entity, sync });
  }
  return [...view.values()];
}

/**
 * @param storage  { load(): Promise<op[]|null>, save(ops): Promise<void> }
 * @param send     async (op) => void. Resolve = accepted. Throw = see errors above;
 *                 any other error is treated as temporary and retried with backoff.
 */
export async function createOutbox({
  storage,
  send,
  online = true,
  maxAttempts = 5,
  baseDelayMs = 1000,
  maxDelayMs = 60_000,
  offlineProbeMs = 15_000,
  now = Date.now,
  random = Math.random,
  newId = defaultId,
  schedule = (fn, ms) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
}) {
  let ops = (await storage.load()) ?? [];
  let pausedUntil = 0;
  let draining = null;
  let wakeRequested = false;
  let cancelTimer = null;
  let closed = false;
  let sendingId = null;
  let lock = Promise.resolve();
  let snapshot;
  const listeners = new Set();

  function publish() {
    // Replaced, never mutated: useSyncExternalStore compares by identity.
    snapshot = { ops, online, sendingId };
    for (const l of listeners) l();
  }

  /** Serialised write: persist first, then expose. A failed save changes nothing. */
  function commit(change) {
    const run = lock.then(async () => {
      const next = change(ops);
      if (next === ops) return;
      await storage.save(next);
      ops = next;
      publish();
    });
    lock = run.catch(() => {});
    return run;
  }

  const patch = (id, fields) =>
    commit((all) => all.map((o) => (o.id === id ? { ...o, ...fields } : o)));

  /** First sendable op. Order is kept per entity; other entities may overtake. */
  function nextReady() {
    if (closed || !online || pausedUntil > now()) return null;
    const seen = new Set();
    for (const op of ops) {
      if (seen.has(op.entity)) continue;
      seen.add(op.entity);
      if (op.status === 'pending' && op.nextAt <= now()) return op;
    }
    return null;
  }

  function armTimer() {
    cancelTimer?.();
    cancelTimer = null;
    if (closed || !online) return;
    const seen = new Set();
    let at = Infinity;
    for (const op of ops) {
      if (seen.has(op.entity)) continue;
      seen.add(op.entity);
      if (op.status === 'pending') at = Math.min(at, op.nextAt);
    }
    if (at === Infinity) return;
    cancelTimer = schedule(() => void flush(), Math.max(0, Math.max(at, pausedUntil) - now()));
  }

  async function sendOne(op) {
    // Recorded before the request leaves, so a crash mid-request is recoverable.
    if (!op.sent) await patch(op.id, { sent: true });
    // The payload may have been merged into while we waited for the lock.
    const current = ops.find((o) => o.id === op.id);
    if (!current || closed) return;

    sendingId = op.id;
    publish();
    try {
      await send(current);
    } catch (err) {
      sendingId = null;
      const error = String(err?.message ?? err);
      if (err instanceof OfflineError) {
        // Not this op's fault. Pause everything and probe again later.
        pausedUntil = now() + offlineProbeMs;
        publish();
        return;
      }
      const attempts = current.attempts + 1;
      if (err instanceof PermanentError || attempts >= maxAttempts) {
        await patch(op.id, { status: 'failed', attempts, error });
        return;
      }
      const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempts - 1));
      const delay = cap / 2 + random() * (cap / 2);
      await patch(op.id, { attempts, error, nextAt: now() + delay });
      return;
    }
    sendingId = null;
    await commit((all) => all.filter((o) => o.id !== op.id));
  }

  async function drain() {
    try {
      do {
        wakeRequested = false;
        await lock;
        for (let op = nextReady(); op; op = nextReady()) await sendOne(op);
      } while (wakeRequested);
    } catch {
      // Storage failed. The op is still queued with the same id: try again later.
      pausedUntil = now() + offlineProbeMs;
    } finally {
      sendingId = null;
      draining = null;
      publish();
      armTimer();
    }
  }

  /** Send everything that is ready. Safe to call at any time; runs are shared. */
  function flush() {
    if (draining) wakeRequested = true;
    else draining = drain();
    return draining;
  }

  publish();

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Resolves once the change is on disk, not once it has been synced. */
    async enqueue({ entity, type, payload = {} }) {
      if (!entity) throw new Error('entity is required');
      if (!TYPES.has(type)) throw new Error(`unknown op type "${type}"`);
      const op = {
        id: newId(), entity, type, payload,
        sent: false, attempts: 0, nextAt: 0, status: 'pending', error: null,
      };
      await commit((all) => coalesce(all, op));
      void flush();
    },

    flush,

    setOnline(value) {
      online = value;
      if (value) pausedUntil = 0;
      publish();
      if (value) return flush();
      armTimer();
      return Promise.resolve();
    },

    /** Put a failed op back in line. Keeps its id, so the server can still dedupe. */
    async retry(id) {
      await commit((all) => all.map((o) =>
        o.id === id && o.status === 'failed'
          ? { ...o, status: 'pending', attempts: 0, nextAt: 0, error: null }
          : o));
      return flush();
    },

    /** Drop a failed op. Dropping a create drops everything queued behind it too. */
    async discard(id) {
      await commit((all) => {
        const op = all.find((o) => o.id === id && o.status === 'failed');
        if (!op) return all;
        return all.filter((o) =>
          op.type === 'create' ? o.entity !== op.entity : o !== op);
      });
      return flush();
    },

    close() {
      closed = true;
      cancelTimer?.();
      listeners.clear();
    },
  };
}
