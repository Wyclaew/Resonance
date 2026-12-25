// Tarayıcı ortamının testlere yeten kadarı. Her testin İLK içe aktarması olmalı.
const store = new Map<string, string>();
const g = globalThis as any;
g.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
};
const target = new EventTarget();
g.window = Object.assign(target, {
  __TAURI_INTERNALS__: {},
  localStorage: g.localStorage,
});
export const net = { onLine: true };
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    userAgent: "Mac",
    language: "tr",
    get onLine() {
      return net.onLine;
    },
  },
});
export function goOnline(): void {
  net.onLine = true;
  target.dispatchEvent(new Event("online"));
}
