import { useSyncExternalStore } from 'react';

/** Subscribe a component to an outbox: { ops, online, sendingId }. */
export function useOutbox(outbox) {
  return useSyncExternalStore(outbox.subscribe, outbox.getSnapshot, outbox.getSnapshot);
}
