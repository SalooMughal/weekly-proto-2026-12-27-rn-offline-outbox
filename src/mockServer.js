import { OfflineError, PermanentError } from './outbox.js';

/** Tiny fake API that dedupes by idempotency key and can misbehave on demand. */
export function createMockServer({ latencyMs = 0 } = {}) {
  const rows = new Map();
  const processed = new Set();
  const server = {
    reachable: true,
    dropNextResponse: false, // apply the write, then lose the reply
    requests: 0,
    duplicates: 0,
    list: () => [...rows.values()],
    async send(op) {
      if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
      if (!server.reachable) throw new OfflineError('network request failed');
      server.requests += 1;
      if (processed.has(op.id)) {
        server.duplicates += 1;
        return;
      }
      if (op.type !== 'delete' && op.payload.title === '') {
        throw new PermanentError('422: title must not be empty');
      }
      if (op.type === 'delete') rows.delete(op.entity);
      else rows.set(op.entity, { ...rows.get(op.entity), ...op.payload, id: op.entity });
      processed.add(op.id);
      if (server.dropNextResponse) {
        server.dropNextResponse = false;
        throw new OfflineError('connection lost before the response arrived');
      }
    },
  };
  return server;
}
