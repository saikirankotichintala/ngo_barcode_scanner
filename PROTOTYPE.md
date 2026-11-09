# Offline artisan authenticity prototype

This implementation follows the supplied patent draft's registration, patch enrollment, offline preparation, guided verification, evidence chaining and server revalidation workflow. Open `http://127.0.0.1:5173/#/authenticity` after starting both services. The existing NGO application remains available through its original routes.

## Run locally

From the repository root, install and start the backend:

```sh
python3 -m venv backend/.venv
backend/.venv/bin/pip install -r backend/requirements.txt
cd backend
AUTHENTICITY_ONLY=1 .venv/bin/flask --app app run --host 127.0.0.1 --port 5000
```

In a second terminal:

```sh
cd frontend
npm ci
npm run build
npm run preview -- --host 127.0.0.1 --port 5173
```

The prototype uses SQLite and needs neither MongoDB nor an AI key. To run the legacy application alongside it, omit `AUTHENTICITY_ONLY=1` and configure `backend/.env` as described in the README. The two product stores are separate: register prototype products on the authenticity page. No legacy records are migrated or modified.

Use `admin / 1234` for enrollment and server audits, or `volunteer / 1234` for downloading references and field verification. Each browser profile is registered to its first prototype account; use a separate profile for another account or device. Set `PROTOTYPE_ADMIN_PASSWORD` and `PROTOTYPE_VOLUNTEER_PASSWORD` before starting the backend to override the demo passwords. Tokens expire after 12 hours; an existing device can continue verifying offline, then sign in again to synchronize.

The production build installs a service worker for offline reload. The Vite development server supports development but does not install the offline shell. Open the built app once while online and wait for installation before disconnecting. Camera and Web Crypto require localhost or HTTPS. For a phone demo, serve both frontend and API over HTTPS and configure `VITE_API_BASE_URL` at build time; a phone's localhost refers to the phone itself.

## Demonstrate the complete workflow

1. Sign in as admin. Register a bag with its name, artisan identity and materials. Its QR encodes `NGO:<product UUID>`; print the displayed QR and attach it to the product.
2. Construct and sew a fabric patch onto the bag. Include a readable code, a sequence of colored stitch bands, an irregular stitched border, and a small maker mark. For this prototype a contrasting patch that fills the camera frame works best.
3. Select that product under patch enrollment. Enter its visible code, construction, location, stitch bands and maker mark. Record its bounding rectangle as x, y, width and height percentages measured from the bag's top-left corner. The rectangle must stay within the bag.
4. Capture or upload the reference photo. Align the whole patch squarely in the central frame with sharp, evenly lit stitch detail. The server extracts its reference fingerprint and creates revision 1. Re-enrollment appends another revision; old references remain available for auditing earlier events.
5. Select enrolled products and download their verifier package. The device verifies its RSA signature with the server key pinned during sign-in, then encrypts the package in IndexedDB.
6. Open **Verify**, enable the camera and scan the QR, or enter the product UUID. Alternatively choose **Use identity** from the downloaded list. Start the attempt to generate a fresh random challenge.
7. Capture the five guided views: full patch, code close-up, border/maker mark, angled patch, and randomized challenge. Read and enter the visible code yourself. Close-ups are required evidence; matching uses the aligned full view. Follow the maker mark and location metadata shown with the reference. Finish within ten minutes.
8. Compare and seal the attempt. The offline result is one of `verified`, `uncertain`, `mismatch`, `replay_suspected`, `stale_revision`, or `no_reference`. Incomplete evidence can be saved, but cannot receive a verified result.
9. Open **Evidence** to check the local chain and inspect pending events. Use **Simulate offline** to demonstrate queued behavior. For actual offline reload, disconnect the network after the service worker has installed, then reload the built app.
10. Reconnect. The app attempts synchronization on reconnect; **Sync pending** retries explicitly. Batches are resumable and idempotent. The server validates evidence hashes and the device's anchored chain, recomputes the result, flags newer reference revisions and near-simultaneous cross-device reuse, and retains the evidence plus its audit result.
11. Open **Server audit** as admin and refresh. A second browser profile can demonstrate another device. A repeat of the same product within five minutes intentionally raises a reuse signal; wait or use another enrolled product when demonstrating a fresh clean attempt.

## Implementation mapped to the draft

| Draft component | Prototype implementation |
| --- | --- |
| Product registration and QR identity | SQLite product registry with artisan/material metadata, UUID identity and generated QR |
| Constructed patch and patch metadata | Physical patch supplied by the operator; visible code, construction, stitch bands, maker mark and measured placement rectangle |
| Fingerprint generator | Deterministic color histograms, local color grid, brightness, contrast, stitch-edge density, binary pattern, edge bounds and aspect ratio |
| Offline verifier package | RSA-SHA256 signed payload with reference images, fingerprints, metadata, revisions, timestamps and thresholds; AES-GCM encrypted local storage |
| Guided capture | Live camera with central crop and enforced view sequence; no file upload for field evidence |
| Liveness challenge | Cryptographically random nonce and randomly selected physical instruction, timestamp checks, distinct-frame and changed-angle signals |
| Geometry comparison | Spatial color/pattern comparison and edge-bound/aspect comparison in the aligned full-patch capture |
| Risk scoring | Match deviation, code mismatch, image quality, missing views, duplicate frames, recent reuse, stale age and recent high-risk device history |
| Tamper-evident chain | SHA-256 evidence hash, previous-event hash, sequence, device/product identity and current event hash; atomic encrypted writes under a browser lock |
| Synchronization and revalidation | Persistent per-device server anchor, atomic batch acceptance, retry deduplication, issued-package validation, image feature recomputation, historical revisions and cross-device alerts |

## Storage and integrity

Runtime data lives in ignored `backend/authenticity_data/`: `prototype.sqlite` and `signing-key.pem`. Override the folder with `AUTHENTICITY_DATA_DIR`. Keep the database and signing key together across restarts. Replacing the signing key changes login tokens and the trust key for offline packages. There is no automatic key rotation or recovery workflow.

The browser uses a nonextractable AES-GCM key stored as a CryptoKey in IndexedDB. Signed packages, the authenticated session and image evidence are stored inside an encrypted vault. Web Locks serialize writes across tabs. If encrypted storage fails or the browser lacks required APIs, the app reports an error rather than silently discarding records. Browser storage must be retained until synchronization; clearing it loses unsynchronized evidence. Explicit evidence exports contain readable JSON and images.

Hash chaining makes alteration detectable against a previously trusted anchor. A compromised offline device could recompute an entirely unsynchronized suffix, falsify its clock or erase unsynchronized data. The server anchor detects rewriting of accepted history, forks and gaps. It cannot prove that no unsynchronized event was omitted. Browser encryption also does not defend against malicious script executing in the same origin or an attacker controlling the unlocked device.

## Prototype accuracy boundaries

The implementation is an executable research prototype, not a calibrated anti-counterfeit product. “Verified” means the defined local checks passed provisionally. Feature extraction uses normalized 256-pixel PNGs and a deterministic sampling grid, not microscopic thread measurement, subpixel sensing, learned classification or a physically unclonable cryptographic primitive. Geometry checks describe the patch image; the measured placement and maker mark are displayed for operator inspection, not automatically localized on the full bag. Patch codes are manually read, not OCR. Product photos and maker storytelling remain features of the legacy NGO product registry.

Random instructions and duplicate-frame checks supply capture/replay signals; they do not establish three-dimensional liveness or defeat every presentation attack. In particular, varied photographs of a printed patch can pass these heuristics. Cross-device alerts compare product identity and event time, without collecting geographic location. Offline timestamps and device identity are software assertions. Packages are transmitted over the configured API connection; use HTTPS on shared networks.

Thresholds are fixed prototype values, signed into each package and shared by both implementations. A package is stale after seven days; the server also flags a superseded enrollment revision. Real genuine patches, copied patches, lighting variations, camera models, patch wear and presentation attacks must be evaluated before estimating false acceptance/rejection rates or claiming the security effects described in the draft.

## Verification

From the repository root:

```sh
PYTHONPATH=backend backend/.venv/bin/python -m unittest discover -s backend/tests -v
cd frontend
npm test
npm run build
```

The 14 backend tests check authenticated roles, RSA package signatures, genuine synthetic matches, malformed payloads, image tampering, altered scores, broken chains, atomic rollback, idempotent retries, repeated evidence, stale revisions, cross-device alerts, missing evidence and no-reference attempts. It also runs JavaScript against Python image fixtures to verify feature, comparison and canonical hash parity. The nine frontend tests decode PNG fixtures, check decision branches and package signatures, and exercise encrypted IndexedDB persistence and serialized writes with an in-memory IndexedDB implementation.

Synthetic tests establish implementation consistency, not physical counterfeit-detection accuracy. A real mobile-camera and offline-reload walkthrough remains necessary on the target demonstration device.
