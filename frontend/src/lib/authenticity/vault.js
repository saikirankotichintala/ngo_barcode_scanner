// IndexedDB transactions keep the entire encrypted chain append atomic.
const DB_NAME = "ngo-authenticity-v1";
function open() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("vault");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function read(key) {
  const db = await open();
  try { return await new Promise((resolve, reject) => {
    const request = db.transaction("vault").objectStore("vault").get(key);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  }); } finally { db.close(); }
}
async function write(key, value) {
  const db = await open();
  try { await new Promise((resolve, reject) => {
    const tx = db.transaction("vault", "readwrite"); tx.objectStore("vault").put(value, key);
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error("Storage transaction aborted"));
  }); } finally { db.close(); }
}
let keyPromise;
async function encryptionKey() {
  if (!keyPromise) keyPromise = (async () => {
    let key = await read("key");
    if (!key) { key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]); await write("key", key); }
    return key;
  })();
  return keyPromise;
}
export async function loadVault() {
  const encrypted = await read("state");
  if (!encrypted) return { device_id: crypto.randomUUID(), packages: [], events: [], audits: {}, registered: false };
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: encrypted.iv }, await encryptionKey(), encrypted.data);
  return JSON.parse(new TextDecoder().decode(plain));
}
export async function saveVault(state) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await encryptionKey(), new TextEncoder().encode(JSON.stringify(state)));
  await write("state", { iv, data });
}
export async function locked(fn) {
  if (!navigator.locks) throw new Error("This browser needs Web Locks support to safely update the offline chain. Use a current Chrome, Edge, Firefox or Safari.");
  return navigator.locks.request("ngo-authenticity-vault", fn);
}
export async function verifyPackage(envelope, publicKey) {
  const bytes = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("spki", bytes(publicKey), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, bytes(envelope.signature), new TextEncoder().encode(envelope.payload_json));
  if (!valid) throw new Error("Offline package signature is invalid");
  return JSON.parse(envelope.payload_json);
}
