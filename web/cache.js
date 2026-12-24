// An inbox checkpoint includes every row at its revision. Loading only the
// visible rows would lose unchanged sessions on the next incremental watch.
function database() {
  return new Promise(resolve => {
    const request = indexedDB.open("romacs-web", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("snapshots");
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = request.onblocked = () => resolve(null);
  }).catch(() => null);
}

const ready = database();

async function read(key) {
  const db = await ready;
  if (!db) return;
  return new Promise((resolve, reject) => {
    const request = db.transaction("snapshots").objectStore("snapshots").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = reject;
  });
}

// Never keep a live connection waiting for unavailable or blocked storage.
// A slow read still beats the full list it saves asking for, megabytes long.
export function cached(key) {
  return Promise.race([read(key).catch(() => null), new Promise(resolve => setTimeout(resolve, 1000))]);
}

export async function save(key, value) {
  try {
    const db = await ready;
    if (db) db.transaction("snapshots", "readwrite").objectStore("snapshots").put(value, key);
  } catch {
    // Storage is optional. A failed transaction leaves the last checkpoint intact.
  }
}
