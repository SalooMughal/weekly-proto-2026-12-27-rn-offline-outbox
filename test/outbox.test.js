import test from 'node:test';
import assert from 'node:assert/strict';
import { createOutbox, OfflineError, overlay, PermanentError } from '../src/outbox.js';
import { asyncStorageAdapter, memoryAsyncStorage } from '../src/storage.js';
import { createMockServer } from '../src/mockServer.js';

/** Outbox with a manual clock; timers are captured rather than run. */
async function setup({ send, disk = memoryAsyncStorage(), ...options } = {}) {
  const env = { time: 0, timer: null, disk, sent: [], server: createMockServer() };
  const handler = send ?? env.server.send;
  env.outbox = await createOutbox({
    storage: asyncStorageAdapter(disk),
    send: (op) => {
      env.sent.push(op);
      return handler(op);
    },
    now: () => env.time,
    random: () => 1,
    schedule: (fn, ms) => {
      env.timer = { fn, ms };
      return () => { env.timer = null; };
    },
    ...options,
  });
  env.ops = () => env.outbox.getSnapshot().ops;
  env.add = (entity, type, payload) => env.outbox.enqueue({ entity, type, payload });
  return env;
}

test('unsent edits merge into one op; create then delete cancels out', async () => {
  const e = await setup({ online: false });
  await e.add('a', 'create', { title: 'x', tag: 1 });
  await e.add('a', 'update', { title: 'y' });
  await e.add('b', 'create', { title: 'temp' });
  await e.add('b', 'delete');
  await e.add('c', 'update', { title: 'z' });
  await e.add('c', 'delete');
  assert.deepEqual(e.ops().map((o) => [o.entity, o.type, o.payload]), [
    ['a', 'create', { title: 'y', tag: 1 }],
    ['c', 'delete', {}],
  ]);
  assert.equal(e.sent.length, 0);
});

test('an edit made while its create is in flight becomes a separate op', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const e = await setup({ send: () => gate });
  await e.add('a', 'create', { title: 'x' });
  while (e.sent.length === 0) await new Promise(setImmediate);
  await e.add('a', 'update', { title: 'y' });
  assert.equal(e.ops().length, 2);
  release();
  await e.outbox.flush();
  assert.deepEqual(e.sent.map((o) => [o.type, o.payload.title]), [['create', 'x'], ['update', 'y']]);
  assert.equal(e.ops().length, 0);
});

test('queue survives a restart', async () => {
  const first = await setup({ online: false });
  await first.add('a', 'create', { title: 'x' });
  first.outbox.close();
  const second = await setup({ disk: first.disk });
  await second.outbox.flush();
  assert.deepEqual(second.server.list(), [{ id: 'a', title: 'x' }]);
  assert.equal(second.disk.data.get('outbox:v1'), '[]');
});

test('lost response: resent with the same id and applied once', async () => {
  const e = await setup({ online: false });
  await e.add('a', 'create', { title: 'x' });
  e.server.dropNextResponse = true;
  await e.outbox.setOnline(true);
  assert.equal(e.ops().length, 1);

  // The server may have the create, so this edit must not be folded into it.
  await e.add('a', 'update', { title: 'y' });
  assert.equal(e.ops().length, 2);

  await e.outbox.setOnline(true);
  assert.equal(e.sent[0].id, e.sent[1].id);
  assert.equal(e.server.duplicates, 1);
  assert.deepEqual(e.server.list(), [{ id: 'a', title: 'y' }]);
});

test('being offline pauses the queue without using up attempts', async () => {
  const e = await setup({ send: () => { throw new OfflineError('down'); }, maxAttempts: 2 });
  await e.add('a', 'create', {});
  await e.add('b', 'create', {});
  await e.outbox.flush();
  assert.equal(e.sent.length, 1, 'does not hammer the network once per op');
  for (let i = 0; i < 5; i++) await e.outbox.setOnline(true);
  assert.ok(e.ops().every((o) => o.status === 'pending' && o.attempts === 0));
  assert.equal(e.timer.ms, 15_000);
});

test('temporary errors back off exponentially, then park the op', async () => {
  const e = await setup({ send: () => { throw new Error('503'); }, maxAttempts: 3 });
  await e.add('a', 'create', {});
  await e.outbox.flush();
  assert.equal(e.timer.ms, 1000);
  e.time = 999;
  await e.outbox.flush();
  assert.equal(e.sent.length, 1, 'not retried early');
  e.time = 1000;
  await e.outbox.flush();
  assert.equal(e.timer.ms, 2000);
  e.time = 3000;
  e.timer.fn();
  await e.outbox.flush();
  assert.equal(e.ops()[0].status, 'failed');
  assert.equal(e.timer, null);
});

test('a rejected op blocks only its own entity', async () => {
  const e = await setup({
    online: false,
    send: (op) => { if (op.payload.bad) throw new PermanentError('422'); },
  });
  await e.add('a', 'create', { bad: true });
  await e.add('b', 'create', {});
  await e.outbox.setOnline(true);
  await e.add('a', 'update', { title: 'later' });
  await e.outbox.flush();
  assert.deepEqual(e.ops().map((o) => [o.type, o.status]), [['create', 'failed'], ['update', 'pending']]);
  assert.deepEqual(e.sent.map((o) => o.entity), ['a', 'b']);

  await e.outbox.discard(e.ops()[0].id);
  assert.equal(e.ops().length, 0, 'edits to a discarded create go with it');
});

test('retry() resumes a failed op with its original id', async () => {
  let healthy = false;
  const e = await setup({ send: () => { if (!healthy) throw new PermanentError('403'); } });
  await e.add('a', 'update', {});
  await e.outbox.flush();
  healthy = true;
  await e.outbox.retry(e.ops()[0].id);
  assert.equal(e.ops().length, 0);
  assert.equal(e.sent[0].id, e.sent[1].id);
});

test('a failed disk write rejects enqueue and leaves the queue untouched', async () => {
  const e = await setup({ online: false });
  await e.add('a', 'create', { title: 'x' });
  const { setItem } = e.disk;
  e.disk.setItem = async () => { throw new Error('disk full'); };
  await assert.rejects(e.add('a', 'update', { title: 'y' }), /disk full/);
  assert.equal(e.ops()[0].payload.title, 'x');
  e.disk.setItem = setItem;
  await e.add('a', 'update', { title: 'z' });
  assert.equal(e.ops()[0].payload.title, 'z');
});

test('concurrent enqueues all persist and each is sent once', async () => {
  const e = await setup();
  await Promise.all(Array.from({ length: 50 }, (_, i) => e.add(`n${i}`, 'create', { title: `${i}` })));
  await e.outbox.flush();
  assert.equal(e.server.list().length, 50);
  assert.equal(e.sent.length, 50);
  assert.equal(e.ops().length, 0);
});

test('invalid sequences are refused', async () => {
  const e = await setup({ online: false });
  await e.add('a', 'delete');
  await assert.rejects(e.add('a', 'update', {}), /queued for deletion/);
  await assert.rejects(e.add('b', 'upsert', {}), /unknown op type/);
});

test('overlay shows pending, failed and deleted rows optimistically', () => {
  const rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }];
  const op = (entity, type, payload, status = 'pending') => ({ entity, type, payload, status });
  assert.deepEqual(overlay(rows, [
    op('a', 'update', { title: 'A2' }),
    op('b', 'delete', {}),
    op('c', 'update', { title: '' }, 'failed'),
  ]), [
    { id: 'a', title: 'A2', sync: 'pending' },
    { id: 'c', title: '', sync: 'failed' },
  ]);
});

test('unreadable stored data is set aside, not overwritten', async () => {
  const disk = memoryAsyncStorage();
  disk.data.set('outbox:v1', '{oops');
  const e = await setup({ disk });
  assert.deepEqual(e.ops(), []);
  assert.equal(disk.data.get('outbox:v1:corrupt'), '{oops');
});
