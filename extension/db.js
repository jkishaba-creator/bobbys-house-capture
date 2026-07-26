// Tiny IndexedDB promise wrapper, shared by the service worker (importScripts)
// and the offscreen document (<script>). Everything hangs off globalThis.BobbyDB.
//
// Stores:
//   steps  — one record per captured step, key = step index (number)
//   shots  — screenshot PNG blobs, key = step index (number)
//   chunks — MediaRecorder webm chunks, autoincrement key (insertion order)
//   meta   — small session values (t0, recording settings…), string keys
(() => {
  const DB_NAME = "bobby-capture";
  const DB_VERSION = 1;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("steps")) db.createObjectStore("steps");
        if (!db.objectStoreNames.contains("shots")) db.createObjectStore("shots");
        if (!db.objectStoreNames.contains("chunks"))
          db.createObjectStore("chunks", { autoIncrement: true });
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function tx(store, mode, fn) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const t = db.transaction(store, mode);
          const s = t.objectStore(store);
          const out = fn(s);
          t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : undefined);
          t.onerror = () => reject(t.error);
          t.onabort = () => reject(t.error);
        })
    );
  }

  globalThis.BobbyDB = {
    put: (store, key, value) => tx(store, "readwrite", (s) => s.put(value, key)),
    add: (store, value) => tx(store, "readwrite", (s) => s.add(value)),
    get: (store, key) =>
      open().then(
        (db) =>
          new Promise((resolve, reject) => {
            const req = db.transaction(store).objectStore(store).get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          })
      ),
    getAll: (store) =>
      open().then(
        (db) =>
          new Promise((resolve, reject) => {
            const req = db.transaction(store).objectStore(store).getAll();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          })
      ),
    getAllKeys: (store) =>
      open().then(
        (db) =>
          new Promise((resolve, reject) => {
            const req = db.transaction(store).objectStore(store).getAllKeys();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          })
      ),
    clear: (store) => tx(store, "readwrite", (s) => s.clear()),
    clearAll: () =>
      Promise.all(["steps", "shots", "chunks", "meta"].map((s) => globalThis.BobbyDB.clear(s))),
  };
})();
