import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { indexedDB } from "fake-indexeddb";
import { PNG } from "pngjs";
import { canonical, createChallenge, digest, evaluate, featuresFromPixels, fingerprint, VIEWS } from "../src/lib/authenticity/engine.js";
import { loadVault, locked, saveVault, verifyPackage } from "../src/lib/authenticity/vault.js";

globalThis.indexedDB = indexedDB;
let lock = Promise.resolve();
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_name, fn) => {
  const next = lock.then(fn); lock = next.catch(() => {}); return next;
} } } });
// Decode the exact PNG evidence the browser canvas would read. No image algorithm is mocked.
globalThis.Image = class {
  async decode() { this.png = PNG.sync.read(Buffer.from(this.src.split(",")[1], "base64")); }
};
globalThis.document = { createElement: () => {
  let pixels;
  return { getContext: () => ({ drawImage: image => { pixels = image.png.data; }, getImageData: () => ({ data: pixels }) }) };
} };
function image(seed = 0) {
  const png = new PNG({ width: 256, height: 256 });
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
    const i = (y * 256 + x) * 4;
    png.data[i] = (x * 7 + y * 3 + seed * 13) % 256;
    png.data[i + 1] = (x * 3 + y * 11 + seed * 17) % 256;
    png.data[i + 2] = (x * 13 + y * 5 + seed * 7) % 256;
    png.data[i + 3] = 255;
  }
  return `data:image/png;base64,${PNG.sync.write(png).toString("base64")}`;
}
async function fixture() {
  const now = Date.now(), challenge = { ...createChallenge(), issued_ms: now - 1000 };
  const evidence = { challenge, patch_code: "PATCH-A", captures: VIEWS.map((view, i) => ({ view, image: image(i), captured_ms: now - 500 + i })) };
  const reference = { product_id: "bag-1", patch_code: "PATCH-A", issued_ms: now - 10000, fingerprint: await fingerprint(image()) };
  return { now, evidence, reference, issued: challenge.issued_ms };
}

test("complete offline evidence produces a provisional match", async () => {
  const f = await fixture();
  const decision = await evaluate(f.reference, f.evidence, [], f.now, f.issued);
  assert.equal(decision.status, "verified"); assert.equal(decision.score, 100);
  assert.equal(decision.liveness, "capture_signals_only");
});
test("missing captures and expired challenges cannot pass", async () => {
  const f = await fixture();
  f.evidence.captures = f.evidence.captures.slice(0, 1);
  assert.equal((await evaluate(f.reference, f.evidence, [], f.now, f.issued)).status, "uncertain");
  f.evidence.captures = [];
  assert.equal((await evaluate(f.reference, f.evidence, [], f.now, f.issued)).quality, 0);
});
test("duplicate pictures trigger replay suspected", async () => {
  const f = await fixture(); f.evidence.captures[4].image = f.evidence.captures[0].image;
  assert.equal((await evaluate(f.reference, f.evidence, [], f.now, f.issued)).status, "replay_suspected");
});
test("cached reference expiry, wrong code and missing reference are distinct", async () => {
  const f = await fixture(); f.evidence.patch_code = "WRONG";
  assert.equal((await evaluate(f.reference, f.evidence, [], f.now, f.issued)).status, "mismatch");
  f.reference.issued_ms = f.now - 169 * 3600000;
  assert.equal((await evaluate(f.reference, f.evidence, [], f.now, f.issued)).status, "stale_revision");
  assert.equal((await evaluate(null, f.evidence, [], f.now, f.issued)).status, "no_reference");
});
test("recent reuse of the full reference is a replay signal", async () => {
  const f = await fixture(); const history = [{ product_id: "bag-1", timestamp_ms: f.now - 1000, full_image_hash: await digest(f.evidence.captures[0].image) }];
  assert.equal((await evaluate(f.reference, f.evidence, history, f.now, f.issued)).status, "replay_suspected");
});
test("flat overexposed pixels fail quality checks", () => {
  const pixels = new Uint8ClampedArray(256 * 256 * 4).fill(255);
  assert.equal(featuresFromPixels(pixels).quality, 0);
});
test("signed packages verify and reject altered payloads", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const payload_json = canonical({ references: [], issued_ms: Date.now(), text: "artisan café" });
  const envelope = { payload_json, signature: sign("RSA-SHA256", Buffer.from(payload_json), privateKey).toString("base64") };
  assert.deepEqual(await verifyPackage(envelope, key), JSON.parse(payload_json));
  await assert.rejects(verifyPackage({ ...envelope, payload_json: payload_json + " " }, key), /signature is invalid/);
});
test("vault persists encrypted evidence and a nonextractable key", async () => {
  await locked(async () => {
    const vault = await loadVault(); vault.events.push({ secretEvidence: "capture-content" }); await saveVault(vault);
  });
  const stored = await loadVault(); assert.equal(stored.events[0].secretEvidence, "capture-content");
  const db = await new Promise((resolve, reject) => { const r = indexedDB.open("ngo-authenticity-v1", 1); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  const read = key => new Promise((resolve, reject) => { const r = db.transaction("vault").objectStore("vault").get(key); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  const encrypted = await read("state"), key = await read("key");
  assert.equal(key.extractable, false);
  assert.equal(new TextDecoder().decode(encrypted.data).includes("capture-content"), false);
  await assert.rejects(crypto.subtle.exportKey("raw", key));
  db.close();
});
test("serialized updates preserve every concurrent append", async () => {
  await Promise.all(Array.from({ length: 5 }, (_, i) => locked(async () => {
    const state = await loadVault(); state.events.push({ i }); await saveVault(state);
  })));
  assert.equal((await loadVault()).events.length, 6);
});
