/** Storage backed by @react-native-async-storage/async-storage (or any lookalike). */
export function asyncStorageAdapter(AsyncStorage, key = 'outbox:v1') {
  return {
    async load() {
      const raw = await AsyncStorage.getItem(key);
      if (raw == null) return null;
      try {
        const ops = JSON.parse(raw);
        if (Array.isArray(ops)) return ops;
      } catch {
        // fall through
      }
      // Keep unreadable data for inspection instead of overwriting it.
      await AsyncStorage.setItem(`${key}:corrupt`, raw);
      return null;
    },
    save: (ops) => AsyncStorage.setItem(key, JSON.stringify(ops)),
  };
}

/** In-memory stand-in for AsyncStorage, used by the tests and demos. */
export function memoryAsyncStorage() {
  const data = new Map();
  return {
    data,
    getItem: async (k) => data.get(k) ?? null,
    setItem: async (k, v) => void data.set(k, v),
  };
}
