import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import PatchCamera from "../components/PatchCamera";
import { API_BASE_URL } from "../lib/api";
import { api } from "../lib/authenticity/api";
import { canonical, createChallenge, digest, evaluate, fingerprint, GENESIS, VIEWS } from "../lib/authenticity/engine";
import { loadVault, locked, saveVault, verifyPackage } from "../lib/authenticity/vault";
import "./authenticity.css";

const LABELS = { full: "Full patch", code: "Patch code close-up", border: "Border and maker mark", angle: "Angled patch", challenge: "Randomized challenge" };
const INSTRUCTIONS = { full: "Fill the square with the entire patch, aligned as in the reference image.", code: "Move closer to show the visible alphanumeric patch code.", border: "Capture the border stitches and the maker mark indicated in the reference.", angle: "Tilt the physical patch and show its edge with the surrounding bag fabric." };
const display = value => (value || "").replaceAll("_", " ");
const when = value => new Date(value).toLocaleString();
const initialMetadata = { patch_code: "", construction: "Hand-stitched fabric patch", placement: "", stitch_bands: "", maker_mark: "", x: "10", y: "10", width: "25", height: "25" };

export default function AuthenticityPage() {
  const [vault, setVault] = useState(null), [fatal, setFatal] = useState("");
  const [tab, setTab] = useState("inventory"), [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const [online, setOnline] = useState(navigator.onLine), [products, setProducts] = useState([]), [selected, setSelected] = useState([]);
  const [offlineReady, setOfflineReady] = useState(false);
  const [username, setUsername] = useState("admin"), [password, setPassword] = useState("");
  const [form, setForm] = useState({ name: "", artisan: "", materials: "" });
  const [enrollId, setEnrollId] = useState(""), [metadata, setMetadata] = useState(initialMetadata), [referenceImage, setReferenceImage] = useState("");
  const [identity, setIdentity] = useState(""), [patchCode, setPatchCode] = useState("");
  const [reference, setReference] = useState(null), [challenge, setChallenge] = useState(null), [captures, setCaptures] = useState([]), [result, setResult] = useState(null);
  const [serverAudit, setServerAudit] = useState([]), [testOffline, setTestOffline] = useState(false);
  const running = useRef(false), readyToSync = useRef(false);
  const connected = online && !testOffline;
  const auth = vault?.auth;
  const admin = auth?.role === "admin";
  const pending = vault?.events.filter(e => !vault.audits[e.hash]) || [];
  const cached = vault?.packages.flatMap(p => p.payload.references) || [];

  useEffect(() => {
    if (!window.isSecureContext || !crypto.subtle) { setFatal("Open this prototype on localhost or HTTPS to enable encrypted storage and the camera."); return; }
    locked(async () => { const state = await loadVault(); await saveVault(state); setVault(state); }).catch(e => setFatal(`Unable to open the encrypted vault: ${e.message}`));
    if ("serviceWorker" in navigator) navigator.serviceWorker.ready.then(() => setOfflineReady(true));
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener("online", on); window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);

  async function run(action) {
    if (running.current) return;
    running.current = true; setBusy(true); setMessage("");
    try { await action(); } catch (e) { setMessage(`Error: ${e.message}`); }
    finally { running.current = false; setBusy(false); }
  }
  async function update(action) {
    return locked(async () => {
      const state = await loadVault(); const output = await action(state); await saveVault(state); setVault(state); return output;
    });
  }
  async function reloadProducts(token = auth?.token) {
    const response = await api("/products", undefined, token); setProducts(response.products);
  }
  async function login(event) {
    event.preventDefault();
    await run(async () => {
      if (!connected) throw new Error("Connect to the server for initial sign-in. Previously signed-in devices can verify offline.");
      const session = await api("/login", { username, password });
      await update(async state => {
        if (state.owner && state.owner !== session.role) throw new Error("Use the same account for this device's chain. Open another browser profile for a second account.");
        if (state.public_key && state.public_key !== session.public_key && state.events.some(e => !state.audits[e.hash])) throw new Error("Server signing key changed with unsynchronized evidence. Restore the original server key before continuing.");
        if (state.public_key && state.public_key !== session.public_key) state.packages = [];
        state.auth = session; state.owner = session.role; state.public_key = session.public_key;
        await api("/devices", { device_id: state.device_id }, session.token); state.registered = true;
      });
      setPassword(""); setTab("inventory"); await reloadProducts(session.token); setMessage("Signed in. Enroll patches, then download references before going offline.");
    });
  }
  async function sync() {
    if (!connected || !auth) return;
    await run(async () => {
      await update(async state => {
        const anchor = await api("/devices", { device_id: state.device_id }, state.auth.token);
        if (anchor.sequence > state.events.length || (anchor.sequence > 0 && state.events[anchor.sequence - 1]?.hash !== anchor.head)) throw new Error("Local chain differs from the server anchor. Keep the evidence and investigate before continuing.");
        const unsynced = state.events.filter(e => !state.audits[e.hash]);
        for (let offset = 0; offset < unsynced.length; offset += 5) {
          const response = await api("/sync", { device_id: state.device_id, events: unsynced.slice(offset, offset + 5) }, state.auth.token);
          for (const audit of response.results) state.audits[audit.hash] = audit;
          // Persist acknowledged batches so interruption/retry is idempotent.
          await saveVault(state);
        }
      });
      setMessage("Synchronization complete. Evidence hashes and local decisions were rechecked by the server.");
    });
  }
  useEffect(() => {
    if (!auth || !connected) { readyToSync.current = false; return; }
    if (!readyToSync.current) {
      readyToSync.current = true;
      reloadProducts().catch(e => setMessage(`Server unavailable: ${e.message}`));
      if (pending.length) sync();
    }
  }, [connected, auth?.token]); // Reconnect only; a retry button remains available.

  async function register(event) {
    event.preventDefault();
    await run(async () => {
      if (!connected) throw new Error("Product enrollment requires a server connection");
      const record = await api("/products", form, auth.token);
      setForm({ name: "", artisan: "", materials: "" }); setEnrollId(record.product_id);
      await reloadProducts(); setMessage("Product registered. Attach its patch and enroll a reference below.");
    });
  }
  async function enroll(event) {
    event.preventDefault();
    await run(async () => {
      if (!connected) throw new Error("Reference enrollment requires a server connection");
      if (!referenceImage) throw new Error("Capture or select a reference patch image first");
      await api(`/products/${enrollId}/enroll`, { ...metadata, image: referenceImage, coordinates: [metadata.x, metadata.y, metadata.width, metadata.height].map(Number) }, auth.token);
      setReferenceImage(""); await reloadProducts(); setMessage("Patch reference enrolled. Download a new offline package to use this revision.");
    });
  }
  async function uploadReference(file) {
    if (!file) return;
    await run(async () => {
      if (!file.type.startsWith("image/") || file.size > 8 * 1024 * 1024) throw new Error("Choose an image smaller than 8 MB");
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = 256;
      const size = Math.min(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, 256, 256);
      context.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, 256, 256);
      bitmap.close(); setReferenceImage(canvas.toDataURL("image/png"));
    });
  }
  async function download() {
    await run(async () => {
      if (!connected) throw new Error("Connect before preparing offline references");
      const envelope = await api("/package", { product_ids: selected }, auth.token);
      const payload = await verifyPackage(envelope, vault.public_key);
      await update(async state => {
        // Retain old packages while pending events still point at them.
        const keep = new Set(state.events.filter(e => !state.audits[e.hash]).map(e => e.package_hash));
        state.packages = state.packages.filter(p => keep.has(p.hash));
        state.packages.push({ ...envelope, payload, hash: await digest(payload) });
      });
      setMessage(`${payload.references.length} signed references verified and encrypted on this device. Ready for offline use.`);
    });
  }
  function parseIdentity(value) {
    const cleaned = value.trim();
    if (cleaned.startsWith("NGO:")) return cleaned.slice(4);
    try { const url = new URL(cleaned); return new URLSearchParams(url.hash.split("?")[1] || url.search).get("id") || cleaned; } catch { return cleaned; }
  }
  async function begin(value = identity) {
    await run(async () => {
      const id = parseIdentity(value); if (!id) throw new Error("Scan or enter a product identity");
      let found = null;
      for (const entry of [...vault.packages].reverse()) {
        const payload = await verifyPackage(entry, vault.public_key);
        const match = payload.references.find(r => r.product_id === id);
        if (match) { found = { ...match, package_hash: entry.hash }; break; }
      }
      setIdentity(id); setReference(found); setPatchCode(""); setCaptures([]); setResult(null);
      setChallenge(createChallenge());
      if (!found) setMessage("No reference for this product. You can record a no-reference attempt, then download its enrolled package while online.");
    });
  }
  async function capture(image) {
    await run(async () => {
      if (!challenge) throw new Error("Start a verification first");
      if (captures.length >= 5) throw new Error("All five views are already captured");
      const feature = await fingerprint(image);
      if (feature.quality < 35) throw new Error(`Image quality ${feature.quality}/100 is too low. Improve focus and lighting, then retry.`);
      const hash = await digest(image);
      if ((await Promise.all(captures.map(c => digest(c.image)))).includes(hash)) throw new Error("This is a duplicate frame. Capture the requested physical view again.");
      setCaptures(current => [...current, { view: VIEWS[current.length], image, captured_ms: Date.now() }]);
    });
  }
  async function finish() {
    await run(async () => {
      if (!challenge) throw new Error("Start a verification first");
      await update(async state => {
        const timestamp = Date.now();
        const evidence = { patch_code: patchCode, challenge, captures };
        const history = await Promise.all(state.events.slice(-100).map(async e => ({ product_id: e.product_id, timestamp_ms: e.timestamp_ms, status: e.decision.status, full_image_hash: e.evidence.captures.find(c => c.view === "full") ? await digest(e.evidence.captures.find(c => c.view === "full").image) : "" })));
        const decision = await evaluate(reference, evidence, history, timestamp, challenge.issued_ms);
        const last = state.events.at(-1);
        const event = { event_id: crypto.randomUUID(), device_id: state.device_id, product_id: identity,
          sequence: (last?.sequence || 0) + 1, previous_hash: last?.hash || GENESIS, timestamp_ms: timestamp,
          revision: reference?.revision || 0, package_hash: reference?.package_hash || "",
          package_issued_ms: reference?.issued_ms || 0, evidence_hash: await digest(evidence), decision };
        event.hash = await digest(event); event.evidence = evidence;
        state.events.push(event); setResult(decision);
      });
      setChallenge(null); setMessage("Verification saved in the encrypted event chain. Synchronize when connected.");
    });
  }
  async function exportEvidence() {
    await run(async () => {
      // Export contains full images; the user explicitly chooses this operation.
      const blob = new Blob([canonical({ device_id: vault.device_id, events: vault.events, audits: vault.audits })], { type: "application/json" });
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = `patch-evidence-${vault.device_id}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }
  if (fatal) return <main className="patch-app"><h1>Artisan authenticity</h1><p role="alert">{fatal}</p></main>;
  if (!vault) return <main className="patch-app"><p>Opening encrypted device vault…</p></main>;
  return <main className="patch-app">
    <header className="patch-header"><div><p className="patch-eyebrow">NGO · Field verification prototype</p><h1>Artisan authenticity</h1><p>Bind each handmade product to its physical patch.</p></div><span className={`patch-pill ${connected ? "online" : "offline"}`}>{connected ? "Online" : "Offline"}</span></header>
    <p className="patch-note">Prototype results use color, stitch edges, texture and pattern similarity. “Verified” is a provisional match; randomized capture provides replay signals, not proof of 3D liveness.</p>
    {!auth ? <section className="patch-panel"><h2>Sign in and prepare this device</h2><p>Demo accounts: admin / 1234 or volunteer / 1234. The admin enrolls references; volunteers verify in the field.</p><form onSubmit={login} className="patch-form"><label>Account<select value={username} onChange={e => setUsername(e.target.value)}><option>admin</option><option>volunteer</option></select></label><label>Password<input type="password" required autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} /></label><button disabled={busy}>Sign in to prototype</button></form></section> : <>
      <div className="patch-toolbar"><span>{auth.role} · Device {vault.device_id.slice(0, 8)}</span><label><input type="checkbox" checked={testOffline} onChange={e => setTestOffline(e.target.checked)} /> Simulate offline</label><button className="secondary" disabled={busy || !connected} onClick={sync}>Sync {pending.length} pending</button><button className="secondary" disabled={busy} onClick={() => run(() => update(async state => { state.auth = null; }))}>Sign out</button></div>
      <nav className="patch-tabs" aria-label="Authenticity workflow">{[["inventory", "01 Prepare"], ["verify", "02 Verify"], ["history", "03 Evidence"], ...(admin ? [["audit", "04 Server audit"]] : [])].map(([id, label]) => <button key={id} aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id)}>{label}</button>)}</nav>
      {tab === "inventory" && <>
        <section className="patch-panel"><h2>Offline verifier package</h2><p>Choose enrolled products and download their signed references before entering the field. Packages expire after seven days.</p><div className="patch-actions"><button disabled={busy || !connected} onClick={() => run(() => reloadProducts())}>Refresh products</button><button disabled={busy || !connected || !selected.length} onClick={download}>Download selected references</button></div>
          <div className="patch-product-list">{products.map(p => <article key={p.product_id} className="patch-product"><label><input type="checkbox" disabled={!p.patch} checked={selected.includes(p.product_id)} onChange={e => setSelected(current => e.target.checked ? [...current, p.product_id] : current.filter(id => id !== p.product_id))} /><strong>{p.name}</strong></label><p>{p.artisan} · {p.materials}</p><code>{p.product_id}</code><p>{p.patch ? `Patch ${p.patch.patch_code} · revision ${p.revision}` : "Awaiting patch enrollment"}</p><img className="patch-qr" src={`${API_BASE_URL}/authenticity/qr/${p.product_id}`} alt={`QR identity for ${p.name}`} loading="lazy" />{admin && <button className="secondary" onClick={() => { setEnrollId(p.product_id); setReferenceImage(""); setMetadata(p.patch ? { ...initialMetadata, patch_code: p.patch.patch_code, ...p.patch.metadata, x: String(p.patch.metadata.coordinates[0]), y: String(p.patch.metadata.coordinates[1]), width: String(p.patch.metadata.coordinates[2]), height: String(p.patch.metadata.coordinates[3]) } : initialMetadata); }}>Enroll / revise patch</button>}</article>)}</div>
          {!products.length && <p>No products loaded. Register a product below or refresh while online.</p>}
          <h3>On this device</h3>{cached.length ? <ul>{[...new Map(cached.map(r => [r.product_id, r])).values()].map(r => <li key={r.product_id}>{r.name} · revision {r.revision} · prepared {when(r.issued_ms)} <button className="secondary" onClick={() => { setIdentity(r.product_id); setTab("verify"); }}>Use identity</button></li>)}</ul> : <p>No offline references downloaded yet.</p>}
        </section>
        {admin && <div className="patch-columns"><section className="patch-panel"><h2>Register a handmade product</h2><form className="patch-form" onSubmit={register}>{[["name", "Product name"], ["artisan", "Artisan / maker identity"], ["materials", "Material composition"]].map(([key, label]) => <label key={key}>{label}<input required maxLength={250} value={form[key]} onChange={e => setForm({ ...form, [key]: e.target.value })} /></label>)}<button disabled={busy || !connected}>Register product and QR</button></form></section>
          <section className="patch-panel"><h2>Enroll the physical patch</h2><p>Attach the patch to the bag first. Capture a square reference with the complete patch aligned and clearly visible.</p><form className="patch-form" onSubmit={enroll}><label>Product<select required value={enrollId} onChange={e => { setEnrollId(e.target.value); setReferenceImage(""); setMetadata(initialMetadata); }}><option value="">Choose a product</option>{products.map(p => <option value={p.product_id} key={p.product_id}>{p.name} · r{p.revision}</option>)}</select></label>{[["patch_code", "Visible patch code"], ["construction", "Patch construction"], ["placement", "Placement on the bag"], ["stitch_bands", "Stitch colors and band sequence"], ["maker_mark", "Maker mark description and location"]].map(([key, label]) => <label key={key}>{label}<input required maxLength={key === "patch_code" ? 32 : 500} value={metadata[key]} onChange={e => setMetadata({ ...metadata, [key]: e.target.value })} /></label>)}<fieldset><legend>Placement as percentages of the bag</legend><div className="patch-coordinate-grid">{["x", "y", "width", "height"].map(key => <label key={key}>{key}<input type="number" required min={key === "width" || key === "height" ? 1 : 0} max={100} step={1} value={metadata[key]} onChange={e => setMetadata({ ...metadata, [key]: e.target.value })} /></label>)}</div></fieldset><label>Reference photo<input type="file" accept="image/*" onChange={e => uploadReference(e.target.files[0])} /></label>{referenceImage && <img className="patch-thumbnail" src={referenceImage} alt="Enrollment reference" />}<button disabled={busy || !connected || !enrollId || !referenceImage}>Enroll reference revision</button></form><PatchCamera onCapture={async image => setReferenceImage(image)} disabled={busy} /></section></div>}
      </>}
      {tab === "verify" && <section className="patch-panel"><h2>Verify a product in the field</h2><p>Scan the product QR or enter its identity. Captures and comparison run entirely on this device.</p><div className="patch-actions"><input aria-label="Product QR or identity" placeholder="NGO:product-id or product UUID" value={identity} disabled={!!challenge} onChange={e => setIdentity(e.target.value)} /><button disabled={busy || !!challenge} onClick={() => begin()}>Start verification</button></div>
        {reference && <div className="patch-reference"><img src={reference.image} alt="Enrolled full patch reference" /><div><h3>{reference.name}</h3><p>{reference.artisan} · revision {reference.revision}</p><p>{reference.metadata.construction} · {reference.metadata.placement}</p><p>Stitch bands: {reference.metadata.stitch_bands}</p><p>Maker mark: {reference.metadata.maker_mark}</p><p>Placement x/y/w/h: {reference.metadata.coordinates.join(" / ")}%</p><p>Prepared {when(reference.issued_ms)}</p></div></div>}
        {challenge && <><ol className="patch-steps">{VIEWS.map((v, i) => <li key={v} className={i < captures.length ? "done" : i === captures.length ? "current" : ""}>{LABELS[v]} {i < captures.length ? "✓" : ""}</li>)}</ol><p><strong>Challenge:</strong> {challenge.instruction}</p><p className="patch-note">For the full view, align the patch to the reference. For close-ups, follow the named detail. Complete the sequence within ten minutes.</p><label>Read the visible patch code<input value={patchCode} maxLength={32} onChange={e => setPatchCode(e.target.value)} /></label></>}
        <PatchCamera key={tab} disabled={busy || (!!challenge && captures.length === 5)} onScan={challenge ? undefined : value => begin(value)} onCapture={challenge ? capture : undefined} instruction={challenge ? captures.length === 5 ? "All views captured. Review and seal the verification." : VIEWS[captures.length] === "challenge" ? challenge.instruction : INSTRUCTIONS[VIEWS[captures.length]] : "Point the camera at the product QR and choose Scan QR."} />
        <div className="patch-captures">{captures.map(c => <figure key={c.view}><img src={c.image} alt={LABELS[c.view]} /><figcaption>{LABELS[c.view]}</figcaption></figure>)}</div>
        {challenge && <div className="patch-actions"><button disabled={busy || !captures.length} onClick={finish}>{captures.length === 5 ? "Compare and seal verification" : "Save incomplete evidence as uncertain"}</button><button className="secondary" disabled={busy || !captures.length} onClick={() => setCaptures(current => current.slice(0, -1))}>Retake last view</button><button className="secondary" disabled={busy} onClick={() => { setCaptures([]); setChallenge(null); setReference(null); }}>Cancel capture</button></div>}
        {result && <div className={`patch-result ${result.status}`} role="status"><h3>{display(result.status)}</h3><p>Fingerprint match {result.score}/100 · risk {result.risk}/100 · capture quality {result.quality}/100</p><ul>{result.reasons.map(r => <li key={r}>{r}</li>)}</ul><p>{result.status === "verified" ? "Provisional local match. Server revalidation is pending." : "Review this evidence before accepting the product."}</p></div>}
      </section>}
      {tab === "history" && <section className="patch-panel"><h2>Device evidence chain</h2><p>{vault.events.length} sealed events · {pending.length} pending server revalidation. Evidence is encrypted in this browser.</p><p className="patch-note">Keep browser storage until all events are synchronized. Exported evidence includes the captured images as readable JSON.</p><div className="patch-actions"><button disabled={busy || !connected} onClick={sync}>Synchronize now</button><button className="secondary" disabled={busy || !vault.events.length} onClick={exportEvidence}>Export evidence JSON</button><button className="secondary" disabled={busy} onClick={() => run(async () => { let previous = GENESIS, sequence = 0; for (const event of vault.events) { const { evidence, hash, ...sealed } = event; if (sealed.previous_hash !== previous || sealed.sequence !== sequence + 1 || sealed.evidence_hash !== await digest(evidence) || hash !== await digest(sealed)) throw new Error(`Integrity failure at event ${sequence + 1}`); previous = hash; sequence++; } setMessage(`Local chain valid: ${sequence} events. Synchronize to compare with the server anchor.`); })}>Check local integrity</button></div>
        <div className="patch-table-wrap"><table><thead><tr><th>Event</th><th>Product / time</th><th>Local decision</th><th>Server audit</th><th>Hash</th></tr></thead><tbody>{[...vault.events].reverse().map(e => <tr key={e.hash}><td>#{e.sequence}</td><td>{e.product_id.slice(0, 12)}<br />{when(e.timestamp_ms)}</td><td>{display(e.decision.status)}<br />match {e.decision.score} · risk {e.decision.risk}</td><td>{vault.audits[e.hash] ? <>{display(vault.audits[e.hash].status)}<br />{vault.audits[e.hash].decision_matches ? "Decision agrees" : "Decision differs"}{vault.audits[e.hash].cross_device_anomaly && " · Cross-device alert"}</> : "Pending"}</td><td><code title={e.hash}>{e.hash.slice(0, 12)}…</code><br /><small>prev {e.previous_hash.slice(0, 8)}…</small></td></tr>)}</tbody></table></div>{!vault.events.length && <p>No verification events yet.</p>}
      </section>}
      {tab === "audit" && admin && <section className="patch-panel"><h2>Server revalidation ledger</h2><p>The server recomputes fingerprints from submitted PNG evidence, checks the hash chain against its device anchor, and flags stale revisions and cross-device reuse.</p><button disabled={busy || !connected} onClick={() => run(async () => setServerAudit((await api("/audit", undefined, auth.token)).events))}>Refresh audit</button><div className="patch-table-wrap"><table><thead><tr><th>Product</th><th>Device / event</th><th>Server result</th><th>Integrity / agreement</th></tr></thead><tbody>{serverAudit.map(e => <tr key={e.hash}><td>{e.product_id.slice(0, 12)}</td><td>{e.device_id.slice(0, 8)} / #{e.sequence}</td><td>{display(e.status)} · match {e.recomputed.score}{e.cross_device_anomaly && " · Cross-device anomaly"}{e.stale_revision && " · Stale revision"}</td><td>{e.chain_valid ? "Chain valid" : "Invalid chain"} · {e.decision_matches ? "Decision agrees" : "Decision differs"}</td></tr>)}</tbody></table></div>{!serverAudit.length && <p>No audit entries loaded.</p>}</section>}
    </>}
    {message && <p className={message.startsWith("Error:") ? "patch-message patch-error" : "patch-message"} role="status">{message}</p>}
    {busy && <p role="status" className="patch-working">Working…</p>}
    <footer><Link to="/admin">Existing NGO dashboard</Link><span>{offlineReady ? "Offline reload ready" : import.meta.env.PROD ? "Preparing offline app cache…" : "Offline reload requires the production build"} · prototype v1</span></footer>
  </main>;
}
