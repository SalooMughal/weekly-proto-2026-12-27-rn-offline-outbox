# React Native offline outbox

A small demo of the **outbox pattern** on mobile: edits made without a connection are saved to disk, shown in the UI straight away, and sent when the network returns, without duplicates and without losing edits.

This is a standalone prototype built to explore the pattern. It is not a published library and has not been used in production.

## Why it's interesting

"Queue it and retry later" sounds simple until you look at the failure cases:

| Situation | What this does |
|---|---|
| The app is killed while offline | The queue is on disk before `enqueue()` resolves, so it is still there on reopen |
| The server saved the change but the reply was lost | The op is resent with the **same id**, so a server that dedupes on it applies it once |
| The user edits a note five times offline | Unsent edits merge into one request; create + delete cancels out completely |
| The user edits while a request may already have landed | **No merge.** The edit becomes a new op, because changing the payload behind a used id could silently drop it |
| The server is unreachable | The whole queue pauses, and no retry attempts are used up |
| A 5xx or other temporary error | Exponential backoff with jitter for that entity only; others carry on |
| A 4xx rejection | The op is parked as `failed` for the user to retry or discard; other entities keep syncing |

Order is guaranteed per entity, not across entities.

## Run it

The core has no dependencies. You need Node 20 or later:

```bash
npm test       # 13 tests, using a manual clock
npm run demo   # scripted offline -> restart -> lost reply -> rejection walkthrough
```

### The React Native screen

`example/App.js` is a notes screen with a network switch and a sync status on each row. It runs against a mock server and an in-memory disk, so it needs no backend or native modules:

```bash
npx create-expo-app@latest outbox-app --template blank
cp -r src example outbox-app/
cd outbox-app
echo "export { default } from './example/App.js';" > App.js
npx expo start
```

Turn the switch off, add and edit a few notes, then turn it back on. Add an empty note to see a rejection.

I checked this screen's flow in a simulated browser DOM through `react-native-web`, not on a physical device.

## Using the core

```js
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { createOutbox, OfflineError, PermanentError } from './src/outbox.js';
import { asyncStorageAdapter } from './src/storage.js';

const outbox = await createOutbox({
  storage: asyncStorageAdapter(AsyncStorage),
  send: async (op) => {
    let res;
    try {
      res = await fetch('https://api.example.com/ops', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': op.id },
        body: JSON.stringify(op),
      });
    } catch {
      throw new OfflineError('unreachable');
    }
    if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
    if (!res.ok) throw new PermanentError(`HTTP ${res.status}`);
  },
});

NetInfo.addEventListener((state) => outbox.setOnline(Boolean(state.isConnected)));

await outbox.enqueue({ entity: 'note-1', type: 'create', payload: { title: 'Buy milk' } });
```

In a component, `useOutbox(outbox)` returns `{ ops, online, sendingId }`, and `overlay(serverRows, ops)` gives the optimistic list to render.

## Layout

```
src/outbox.js       queue, merging, retries, optimistic overlay (no React)
src/storage.js      AsyncStorage adapter and an in-memory stand-in
src/useOutbox.js    React binding via useSyncExternalStore
src/mockServer.js   fake API that dedupes by id and can drop replies
example/App.js      React Native screen
demo/cli.js         terminal walkthrough
test/               node:test suite
```

## What it demonstrates

- Offline-first mobile design, with sync logic kept apart from the UI so it can be tested without a simulator
- At-least-once delivery plus idempotency keys, and where merging queued writes becomes unsafe
- Crash-safe ordering: write to disk first, then update memory, then send

## Limits

- The server must dedupe on the op id; the client alone cannot guarantee a change is applied once.
- No conflict resolution between devices: the last write to arrive wins.
- The whole queue is saved as one JSON value, which suits tens or hundreds of ops, not thousands.
- It syncs only while the app is running; there is no background task.

## License

MIT
