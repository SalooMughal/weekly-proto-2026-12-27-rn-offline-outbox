import { createOutbox } from '../src/outbox.js';
import { asyncStorageAdapter, memoryAsyncStorage } from '../src/storage.js';
import { createMockServer } from '../src/mockServer.js';

const disk = memoryAsyncStorage();
const server = createMockServer();
const open = (online) =>
  createOutbox({ storage: asyncStorageAdapter(disk), send: server.send, online });

function show(title, outbox) {
  const { ops } = outbox.getSnapshot();
  console.log(`\n${title}`);
  console.log('  queue :', ops.map((o) => `${o.type} ${o.entity} ${JSON.stringify(o.payload)}${o.status === 'failed' ? ` FAILED (${o.error})` : ''}`).join(' | ') || '(empty)');
  console.log('  server:', JSON.stringify(server.list()));
}

let outbox = await open(false);
await outbox.enqueue({ entity: 'n1', type: 'create', payload: { title: 'Buy mlik' } });
await outbox.enqueue({ entity: 'n1', type: 'update', payload: { title: 'Buy milk' } });
await outbox.enqueue({ entity: 'n2', type: 'create', payload: { title: 'Never mind' } });
await outbox.enqueue({ entity: 'n2', type: 'delete' });
show('1. Offline: four taps collapse into one request', outbox);

outbox.close();
outbox = await open(false);
show('2. App killed and reopened: the queue was on disk', outbox);

server.dropNextResponse = true;
await outbox.setOnline(true);
show('3. Back online, but the reply got lost: saved on the server, still queued here', outbox);

await outbox.setOnline(true);
show(`4. Retried with the same id: server ignored ${server.duplicates} duplicate`, outbox);

await outbox.enqueue({ entity: 'n3', type: 'create', payload: { title: '' } });
await outbox.enqueue({ entity: 'n4', type: 'create', payload: { title: 'Call the bank' } });
await outbox.flush();
show('5. A rejected note is parked; the next note still syncs', outbox);
outbox.close();
