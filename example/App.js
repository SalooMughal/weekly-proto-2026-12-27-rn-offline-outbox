// Drop-in screen for a fresh Expo app (see README). Uses a mock server and an
// in-memory disk, so there is no backend and no native module to install.
import { useEffect, useMemo, useState } from 'react';
import {
  Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';
import { createOutbox, overlay } from '../src/outbox.js';
import { createMockServer } from '../src/mockServer.js';
import { asyncStorageAdapter, memoryAsyncStorage } from '../src/storage.js';
import { useOutbox } from '../src/useOutbox.js';

const server = createMockServer({ latencyMs: 600 });
const storage = asyncStorageAdapter(memoryAsyncStorage());
let nextNote = 1;

export default function App() {
  const [outbox, setOutbox] = useState(null);
  useEffect(() => {
    let live = true;
    let box;
    createOutbox({ storage, send: server.send }).then((created) => {
      box = created;
      if (live) setOutbox(box);
      else box.close();
    });
    return () => {
      live = false;
      box?.close();
    };
  }, []);
  return outbox ? <Notes outbox={outbox} /> : null;
}

function Notes({ outbox }) {
  const { ops, online } = useOutbox(outbox);
  const [draft, setDraft] = useState('');
  const [message, setMessage] = useState(null);
  const notes = useMemo(() => overlay(server.list(), ops), [ops]);

  const run = (promise) =>
    promise.then(() => setMessage(null), (err) => setMessage(err.message));

  const toggle = (value) => {
    server.reachable = value;
    run(outbox.setOnline(value));
  };
  const add = () => {
    run(outbox.enqueue({
      entity: `note-${nextNote++}`, type: 'create', payload: { title: draft.trim() },
    }));
    setDraft('');
  };

  return (
    <View style={s.screen}>
      <View style={s.row}>
        <Text style={s.heading}>Notes</Text>
        <Text style={s.muted}>{online ? 'Online' : 'Offline'}</Text>
        <Switch accessibilityLabel="Network" value={online} onValueChange={toggle} />
      </View>
      <View style={s.row}>
        <TextInput
          style={s.input} value={draft} onChangeText={setDraft} onSubmitEditing={add}
          placeholder="New note (leave empty to see a rejection)"
        />
        <Button label="Add" onPress={add} />
      </View>
      <Text style={s.muted}>
        {ops.length === 0 ? 'Everything is synced' : `${ops.length} waiting to sync`}
      </Text>
      {message ? <Text style={s.failed}>{message}</Text> : null}
      <ScrollView>
        {notes.map((note) => {
          const failed = ops.find((o) => o.entity === note.id && o.status === 'failed');
          return (
            <View key={note.id} style={s.card}>
              <View style={s.grow}>
                <Text style={s.title}>{note.title || '(empty)'}</Text>
                <Text style={s[note.sync]}>{failed ? failed.error : note.sync}</Text>
              </View>
              {failed ? (
                <Button label="Discard" onPress={() => run(outbox.discard(failed.id))} />
              ) : (
                <>
                  <Button label="Edit" onPress={() => run(outbox.enqueue({
                    entity: note.id, type: 'update', payload: { title: `${note.title}!` },
                  }))} />
                  <Button label="Delete" onPress={() => run(outbox.enqueue({
                    entity: note.id, type: 'delete',
                  }))} />
                </>
              )}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

function Button({ label, onPress }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={s.button}>
      <Text style={s.buttonText}>{label}</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, padding: 16, paddingTop: 64, backgroundColor: '#f6f7f9' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 },
  heading: { flex: 1, fontSize: 28, fontWeight: '700', color: '#16202c' },
  grow: { flex: 1 },
  input: {
    flex: 1, minWidth: 0, minHeight: 44, paddingHorizontal: 12, borderRadius: 8,
    borderWidth: 1, borderColor: '#c5ccd6', backgroundColor: '#fff',
  },
  card: {
    flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, marginTop: 8,
    borderRadius: 8, backgroundColor: '#fff',
  },
  title: { fontSize: 16, color: '#16202c' },
  muted: { color: '#556070' },
  synced: { color: '#1b7a43' },
  pending: { color: '#8a5a00' },
  failed: { color: '#b3261e' },
  button: {
    minHeight: 44, justifyContent: 'center', paddingHorizontal: 12,
    borderRadius: 8, backgroundColor: '#e4e9f0',
  },
  buttonText: { color: '#16202c', fontWeight: '600' },
});
