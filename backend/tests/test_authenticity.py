import base64
import copy
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import uuid

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding
from flask import Flask
from PIL import Image

from authenticity import authenticity_bp, GENESIS, now_ms
from patch_engine import canonical, compare, digest, evaluate, fingerprint, VIEWS


def image(seed=0):
    im = Image.new("RGB", (256, 256))
    # Deliberately synthetic samples exercise deterministic code, not CV accuracy.
    im.putdata([((x * 7 + y * 3 + seed * 13) % 256, (x * 3 + y * 11 + seed * 17) % 256,
                 (x * 13 + y * 5 + seed * 7) % 256) for y in range(256) for x in range(256)])
    buffer = io.BytesIO()
    im.save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


class PrototypeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.app = Flask(__name__)
        self.app.config.update(TESTING=True, AUTHENTICITY_DATA_DIR=self.temp.name)
        self.app.register_blueprint(authenticity_bp)
        self.client = self.app.test_client()
        self.session = self.post("/login", {"username": "admin", "password": "1234"}).get_json()
        self.headers = {"Authorization": "Bearer " + self.session["token"]}
        self.product = self.post("/products", {"name": "Handmade bag", "artisan": "Maker A", "materials": "Cotton"}, auth=True).get_json()
        self.id = self.product["product_id"]
        self.reference_image = image()
        self.enroll()
        self.envelope = self.post("/package", {"product_ids": [self.id]}, auth=True).get_json()
        self.package = json.loads(self.envelope["payload_json"])
        self.reference = self.package["references"][0]
        self.device = str(uuid.uuid4())
        self.post("/devices", {"device_id": self.device}, auth=True)

    def tearDown(self):
        self.temp.cleanup()

    def post(self, path, data, auth=False):
        return self.client.post("/authenticity" + path, json=data, headers=self.headers if auth else {})

    def enroll(self):
        response = self.post(f"/products/{self.id}/enroll", {"patch_code": "PATCH-A", "construction": "Fabric",
            "placement": "Front upper left", "stitch_bands": "Red blue green", "maker_mark": "Knot bottom right",
            "coordinates": [10, 10, 25, 25], "image": self.reference_image}, auth=True)
        self.assertEqual(response.status_code, 200, response.get_json())

    def event(self, previous=None, device=None, history=None):
        timestamp = now_ms()
        evidence = {"patch_code": "PATCH-A", "challenge": {"nonce": str(uuid.uuid4()), "issued_ms": timestamp - 1000,
            "instruction": "Tilt left"}, "captures": [{"view": view, "image": image(i), "captured_ms": timestamp - 500 + i} for i, view in enumerate(VIEWS)]}
        decision = evaluate(self.reference, evidence, history or [], timestamp, timestamp - 1000)
        event = {"event_id": str(uuid.uuid4()), "device_id": device or self.device, "product_id": self.id,
            "sequence": previous["sequence"] + 1 if previous else 1, "previous_hash": previous["hash"] if previous else GENESIS,
            "timestamp_ms": timestamp, "revision": 1, "package_hash": digest(self.package),
            "package_issued_ms": self.package["issued_ms"], "evidence_hash": digest(evidence), "decision": decision}
        event["hash"] = digest(event)
        event["evidence"] = evidence
        return event

    def sync(self, events, device=None):
        return self.post("/sync", {"device_id": device or self.device, "events": events}, auth=True)

    def reseal(self, event):
        event["evidence_hash"] = digest(event["evidence"])
        event["hash"] = digest({k: v for k, v in event.items() if k not in ("hash", "evidence")})

    def test_package_signature_and_tampering(self):
        public = serialization.load_der_public_key(base64.b64decode(self.session["public_key"]))
        public.verify(base64.b64decode(self.envelope["signature"]), self.envelope["payload_json"].encode(), padding.PKCS1v15(), hashes.SHA256())
        with self.assertRaises(Exception):
            public.verify(base64.b64decode(self.envelope["signature"]), (self.envelope["payload_json"] + " ").encode(), padding.PKCS1v15(), hashes.SHA256())

    def test_auth_and_roles(self):
        self.assertEqual(self.client.get("/authenticity/products").status_code, 401)
        session = self.post("/login", {"username": "volunteer", "password": "1234"}).get_json()
        response = self.client.post("/authenticity/products", json={}, headers={"Authorization": "Bearer " + session["token"]})
        self.assertEqual(response.status_code, 403)
        self.assertEqual(self.post("/login", {"username": "admin", "password": "wrong"}).status_code, 401)

    def test_full_sync_and_idempotent_retry(self):
        event = self.event()
        response = self.sync([event])
        self.assertEqual(response.status_code, 200, response.get_json())
        result = response.get_json()["results"][0]
        self.assertTrue(result["decision_matches"])
        self.assertEqual(result["status"], "verified")
        self.assertEqual(self.sync([event]).get_json()["sequence"], 1)
        audit = self.client.get("/authenticity/audit", headers=self.headers).get_json()
        self.assertEqual(len(audit["events"]), 1)

    def test_tampered_evidence_and_score(self):
        event = self.event()
        event["evidence"]["patch_code"] = "BAD"
        self.assertEqual(self.sync([event]).status_code, 400)
        self.reseal(event)
        response = self.sync([event]).get_json()["results"][0]
        self.assertFalse(response["decision_matches"])
        self.assertEqual(response["status"], "mismatch")

    def test_broken_chain_and_atomic_rollback(self):
        first = self.event()
        second = self.event(first)
        second["previous_hash"] = "f" * 64
        self.reseal(second)
        self.assertEqual(self.sync([first, second]).status_code, 400)
        self.assertEqual(self.post("/devices", {"device_id": self.device}, auth=True).get_json()["sequence"], 0)
        self.assertEqual(self.sync([first]).status_code, 200)

    def test_repeated_images_and_recent_history(self):
        event = self.event()
        event["evidence"]["captures"][4]["image"] = event["evidence"]["captures"][0]["image"]
        self.reseal(event)
        self.assertEqual(self.sync([event]).get_json()["results"][0]["status"], "replay_suspected")
        second = self.event(event)
        response = self.sync([second]).get_json()["results"][0]
        self.assertEqual(response["status"], "replay_suspected")

    def test_stale_revision_and_cross_device(self):
        first = self.event()
        self.assertEqual(self.sync([first]).status_code, 200)
        another = str(uuid.uuid4())
        self.post("/devices", {"device_id": another}, auth=True)
        result = self.sync([self.event(device=another)], device=another).get_json()["results"][0]
        self.assertTrue(result["cross_device_anomaly"])
        self.enroll()
        third = str(uuid.uuid4())
        self.post("/devices", {"device_id": third}, auth=True)
        result = self.sync([self.event(device=third)], device=third).get_json()["results"][0]
        self.assertTrue(result["stale_revision"])
        self.assertEqual(result["status"], "stale_revision")

    def test_missing_views_and_low_quality(self):
        event = self.event()
        event["evidence"]["captures"] = event["evidence"]["captures"][:1]
        self.reseal(event)
        result = self.sync([event]).get_json()["results"][0]
        self.assertEqual(result["status"], "uncertain")
        im = Image.new("RGB", (256, 256), "white")
        buffer = io.BytesIO(); im.save(buffer, format="PNG")
        low = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()
        self.assertLess(fingerprint(low)["quality"], 35)

    def test_no_reference_event(self):
        event = self.event()
        event.update(revision=0, package_issued_ms=0, package_hash="", product_id="unknown-product")
        event["decision"] = {"status": "no_reference", "score": 0, "risk": 100, "quality": 0, "reasons": ["Download an enrolled reference while online"], "liveness": "capture_signals_only", "algorithm": "patch-v1"}
        self.reseal(event)
        response = self.sync([event])
        self.assertEqual(response.status_code, 200, response.get_json())
        self.assertTrue(response.get_json()["results"][0]["decision_matches"])

    def test_unissued_package_rejected(self):
        event = self.event()
        event["package_hash"] = "a" * 64
        self.reseal(event)
        self.assertEqual(self.sync([event]).status_code, 400)

    def test_bad_payloads(self):
        self.assertEqual(self.post("/package", {"product_ids": []}, auth=True).status_code, 400)
        self.assertEqual(self.post("/sync", {"device_id": self.device, "events": [None]}, auth=True).status_code, 400)
        self.assertEqual(self.post("/products", {"name": []}, auth=True).status_code, 400)
        event = self.event()
        event["evidence"]["captures"][0]["image"] = "bad"
        self.reseal(event)
        self.assertEqual(self.sync([event]).status_code, 400)

    def test_device_risk_and_challenge_expiry(self):
        event = self.event()
        history = [{"product_id": "another", "timestamp_ms": event["timestamp_ms"] - 1000, "status": "mismatch"} for _ in range(3)]
        result = evaluate(self.reference, event["evidence"], history, event["timestamp_ms"], event["evidence"]["challenge"]["issued_ms"])
        self.assertEqual(result["status"], "uncertain")
        self.assertGreaterEqual(result["risk"], 70)
        result = evaluate(self.reference, event["evidence"], [], event["timestamp_ms"] + 700000, event["evidence"]["challenge"]["issued_ms"])
        self.assertEqual(result["status"], "uncertain")

    def test_javascript_and_python_decision_parity(self):
        root = Path(__file__).resolve().parents[2]
        engine = (root / "frontend/src/lib/authenticity/engine.js").as_uri()
        vault = (root / "frontend/src/lib/authenticity/vault.js").as_uri()
        png = (root / "frontend/node_modules/pngjs/lib/png.js").as_uri()
        cases = []
        for kind in ("verified", "mismatch", "missing", "replay", "expired", "device_risk", "stale", "no_reference"):
            event = self.event()
            evidence = copy.deepcopy(event["evidence"])
            reference = copy.deepcopy(self.reference)
            history = []
            timestamp = event["timestamp_ms"]
            issued = evidence["challenge"]["issued_ms"]
            if kind == "mismatch": evidence["patch_code"] = "BAD"
            if kind == "missing": evidence["captures"] = evidence["captures"][:1]
            if kind == "replay": evidence["captures"][4]["image"] = evidence["captures"][0]["image"]
            if kind == "expired": timestamp += 700000
            if kind == "device_risk": history = [{"product_id": "another", "timestamp_ms": timestamp - 1000, "status": "mismatch"} for _ in range(3)]
            if kind == "stale": timestamp += 169 * 3600000
            if kind == "no_reference": reference = None
            expected = evaluate(reference, evidence, history, timestamp, issued) if reference else {"status": "no_reference", "score": 0, "risk": 100, "quality": 0, "reasons": ["Download an enrolled reference while online"], "liveness": "capture_signals_only", "algorithm": "patch-v1"}
            cases.append({"reference": reference, "evidence": evidence, "history": history, "now": timestamp, "issued": issued, "expected": expected})
        script = """import { evaluate } from 'ENGINE';
import { verifyPackage } from 'VAULT';
import pnglib from 'PNG';
import assert from 'node:assert/strict';
const {PNG} = pnglib;
globalThis.Image = class { async decode() { this.png = PNG.sync.read(Buffer.from(this.src.split(',')[1], 'base64')); } };
globalThis.document = { createElement: () => { let pixels; return { getContext: () => ({drawImage: image => {pixels = image.png.data;}, getImageData: () => ({data:pixels})}) }; } };
let input = ''; for await (const c of process.stdin) input += c;
const data = JSON.parse(input);
for (const c of data.cases) assert.deepEqual(await evaluate(c.reference,c.evidence,c.history,c.now,c.issued),c.expected);
await verifyPackage(data.envelope, data.key);
""".replace("ENGINE", engine).replace("VAULT", vault).replace("PNG", png, 1)
        result = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps({"cases": cases, "envelope": self.envelope, "key": self.session["public_key"]}), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_browser_python_feature_and_hash_parity(self):
        fixtures = []
        for seed in (0, 1, 7, 41):
            data = image(seed)
            with Image.open(io.BytesIO(base64.b64decode(data.split(",")[1]))) as im:
                rgb_image = im.convert("RGB")
                rgb_values = rgb_image.get_flattened_data() if hasattr(rgb_image, "get_flattened_data") else rgb_image.getdata()
                pixels = [v for rgb in rgb_values for v in (*rgb, 255)]
            fixtures.append({"pixels": pixels, "features": fingerprint(data)})
        engine = (Path(__file__).resolve().parents[2] / "frontend/src/lib/authenticity/engine.js").as_uri()
        script = '''import { featuresFromPixels, compare, digest } from "ENGINE";
import assert from "node:assert/strict";
let input = ""; for await (const chunk of process.stdin) input += chunk;
const data = JSON.parse(input);
for (const fixture of data.fixtures) assert.deepEqual(featuresFromPixels(fixture.pixels), fixture.features);
for (let i = 1; i < data.fixtures.length; i++) assert.equal(compare(data.fixtures[0].features, data.fixtures[i].features), data.scores[i-1]);
assert.equal(await digest(data.sealed), data.hash);
console.log("Browser/Python feature, comparison, canonical hash parity passed");'''.replace("ENGINE", engine)
        event = self.event()
        sealed = {k: v for k, v in event.items() if k not in ("hash", "evidence")}
        result = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps({"fixtures": fixtures, "scores": [compare(fixtures[0]["features"], f["features"]) for f in fixtures[1:]], "sealed": sealed, "hash": event["hash"]}), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
