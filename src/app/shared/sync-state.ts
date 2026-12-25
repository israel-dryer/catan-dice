const STORAGE_KEY = 'CatanDice.syncedDocs';

interface SyncState {
  uid: string;
  /** Hash of the last known cloud version of each document, e.g. {'rolls/12': 'x1y2z3'} */
  docs: Record<string, string>;
}

/** Hash of the data that doesn't depend on the order of the keys. */
export function hashDoc(data: unknown): string {
  const text = JSON.stringify(data, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1))
      : value
  );
  // cyrb53
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function getSyncedDocs(uid: string): Record<string, string> {
  const json = localStorage.getItem(STORAGE_KEY);
  if (!json) return {};
  const state: SyncState = JSON.parse(json);
  return state.uid === uid ? state.docs : {};
}

export function setSyncedDocs(uid: string, docs: Record<string, string>) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({uid, docs}));
}

export function clearSyncedDocs() {
  localStorage.removeItem(STORAGE_KEY);
}
