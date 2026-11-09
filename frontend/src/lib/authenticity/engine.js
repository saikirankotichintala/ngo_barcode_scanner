export const VIEWS = ["full", "code", "border", "angle", "challenge"];
export const THRESHOLDS = { match: 82, uncertain: 60, min_quality: 35, max_age_hours: 168, replay_window_seconds: 300, algorithm: "patch-v1" };
export const GENESIS = "0".repeat(64);
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}
export async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}
export function featuresFromPixels(pixels) {
  const sample = [], gray = [], histogram = Array(24).fill(0);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = ((y * 8 + 4) * 256 + x * 8 + 4) * 4;
    const p = [pixels[i], pixels[i + 1], pixels[i + 2]];
    sample.push(p); gray.push(Math.floor((p[0] * 299 + p[1] * 587 + p[2] * 114) / 1000));
    p.forEach((n, c) => histogram[c * 8 + Math.min(7, Math.floor(n / 32))]++);
  }
  const hist = histogram.map(n => Math.floor((n * 1000 + 512) / 1024)), grid = [];
  for (let cy = 0; cy < 4; cy++) for (let cx = 0; cx < 4; cx++) for (let c = 0; c < 3; c++) {
    let sum = 0;
    for (let y = cy * 8; y < cy * 8 + 8; y++) for (let x = cx * 8; x < cx * 8 + 8; x++) sum += sample[y * 32 + x][c];
    grid.push(Math.floor(sum / 64));
  }
  const brightness = Math.floor(gray.reduce((a, b) => a + b, 0) / 1024);
  const contrast = Math.floor(Math.sqrt(Math.floor(gray.reduce((a, b) => a + (b - brightness) ** 2, 0) / 1024)));
  let edgeSum = 0;
  for (let y = 0; y < 32; y++) for (let x = 0; x < 31; x++) edgeSum += Math.abs(gray[y * 32 + x] - gray[y * 32 + x + 1]);
  const edge = Math.floor(edgeSum / 992);
  let pattern = "";
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) pattern += gray[(y * 4 + 2) * 32 + x * 4 + 2] > brightness ? "1" : "0";
  let quality = Math.min(100, contrast * 2 + edge);
  const boundary = [];
  for (let y = 0; y < 31; y++) for (let x = 0; x < 31; x++) {
    if (Math.abs(gray[y * 32 + x] - gray[y * 32 + x + 1]) > 32 || Math.abs(gray[y * 32 + x] - gray[(y + 1) * 32 + x]) > 32) boundary.push([x, y]);
  }
  const bounds = boundary.length ? [Math.min(...boundary.map(p => p[0])), Math.min(...boundary.map(p => p[1])), Math.max(...boundary.map(p => p[0])), Math.max(...boundary.map(p => p[1]))] : [0, 0, 0, 0];
  const aspect = Math.floor((bounds[2] - bounds[0] + 1) * 100 / (bounds[3] - bounds[1] + 1));
  if (brightness < 25 || brightness > 235) quality = Math.min(quality, 20);
  return { hist, grid, brightness, contrast, edge, pattern, quality, bounds, aspect };
}
export async function fingerprint(image) {
  const img = new Image(); img.src = image; await img.decode();
  const canvas = document.createElement("canvas"); canvas.width = canvas.height = 256;
  const ctx = canvas.getContext("2d", { willReadFrequently: true }); ctx.drawImage(img, 0, 0);
  return featuresFromPixels(ctx.getImageData(0, 0, 256, 256).data);
}
export function compare(a, b) {
  const difference = (x, y) => x.reduce((sum, n, i) => sum + Math.abs(n - y[i]), 0);
  const color = Math.max(0, 100 - Math.floor(difference(a.hist, b.hist) * 100 / 6000));
  const spatial = Math.max(0, 100 - Math.floor(difference(a.grid, b.grid) * 100 / (48 * 255)));
  const pattern = Math.floor([...a.pattern].filter((n, i) => n === b.pattern[i]).length * 100 / 64);
  const texture = Math.max(0, 100 - Math.abs(a.edge - b.edge) * 3 - Math.abs(a.contrast - b.contrast));
  const geometry = Math.max(0, 100 - difference(a.bounds, b.bounds) - Math.abs(a.aspect - b.aspect));
  return Math.floor((color * 25 + spatial * 25 + pattern * 25 + texture * 15 + geometry * 10) / 100);
}
export async function evaluate(reference, evidence, history, now, issued) {
  const reasons = [], byView = Object.fromEntries(evidence.captures.map(c => [c.view, c]));
  if (!reference) return { status: "no_reference", score: 0, risk: 100, quality: 0, reasons: ["Download an enrolled reference while online"], liveness: "capture_signals_only", algorithm: "patch-v1" };
  const features = Object.fromEntries(await Promise.all(evidence.captures.map(async c => [c.view, await fingerprint(c.image)])));
  const missing = VIEWS.filter(v => !byView[v]);
  if (missing.length) reasons.push(`Missing views: ${missing.join(", ")}`);
  const score = features.full ? compare(reference.fingerprint, features.full) : 0;
  const quality = Object.keys(features).length ? Math.min(...Object.values(features).map(f => f.quality)) : 0;
  if (quality < 35) reasons.push("Capture quality is too low");
  const codeOk = evidence.patch_code.trim().toUpperCase() === reference.patch_code;
  if (!codeOk) reasons.push("Patch code does not match");
  const hashes = await Promise.all(evidence.captures.map(c => digest(c.image)));
  const recent = history.filter(e => e.product_id === reference.product_id && now - e.timestamp_ms >= 0 && now - e.timestamp_ms < 300000);
  const fullHash = byView.full ? await digest(byView.full.image) : "";
  if (recent.length) reasons.push("Repeated product verification within five minutes");
  const deviceRisk = history.filter(e => ["mismatch", "replay_suspected"].includes(e.status) && now - e.timestamp_ms >= 0 && now - e.timestamp_ms < 900000).length >= 3;
  if (deviceRisk) reasons.push("Device has repeated recent high-risk verification results");
  const replay = new Set(hashes).size !== hashes.length || recent.some(e => e.full_image_hash === fullHash);
  if (replay) reasons.push("Duplicate image evidence detected");
  const challenge = evidence.challenge;
  const timingOk = Boolean(challenge.nonce && challenge.issued_ms === issued && now - issued >= 0 && now - issued <= 600000 && evidence.captures.every(c => c.captured_ms >= issued && c.captured_ms <= now));
  const varied = features.full && features.angle && features.full.pattern !== features.angle.pattern;
  if (!timingOk || !varied) reasons.push("Liveness evidence is inconclusive");
  const stale = now - reference.issued_ms > 168 * 3600000;
  if (stale) reasons.push("Offline reference is older than seven days");
  let status = "verified";
  if (stale) status = "stale_revision";
  else if (replay) status = "replay_suspected";
  else if (!codeOk || score < 60) status = "mismatch";
  else if (missing.length || quality < 35 || score < 82 || !timingOk || !varied || recent.length || deviceRisk) status = "uncertain";
  const risk = Math.min(100, Math.max(100 - score, replay ? 90 : 0, !codeOk ? 85 : 0,
    missing.length || !timingOk || !varied ? 60 : 0, recent.length || stale || quality < 35 ? 55 : 0, deviceRisk ? 70 : 0));
  return { status, score, risk, quality, reasons, liveness: "capture_signals_only", algorithm: "patch-v1" };
}
export function createChallenge() {
  const instructions = ["Tilt the patch left and show its top-right corner beside the bag fabric.", "Tilt the patch right and show its bottom-left corner beside the bag fabric.", "Curve the fabric gently and show the upper stitch band and surrounding bag.", "Lift the lower patch edge slightly and show its border beside the bag fabric."];
  return { nonce: crypto.randomUUID(), issued_ms: Date.now(), instruction: instructions[crypto.getRandomValues(new Uint32Array(1))[0] % instructions.length] };
}
