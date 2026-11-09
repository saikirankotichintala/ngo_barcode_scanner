"""Local, self-contained implementation of the patent prototype workflow."""
import base64
from contextlib import contextmanager
from functools import wraps
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import secrets
import sqlite3
import time
import uuid

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from flask import Blueprint, current_app, jsonify, request, send_file
import qrcode
from patch_engine import THRESHOLDS, VIEWS, canonical, digest, evaluate, fingerprint

authenticity_bp = Blueprint("authenticity", __name__, url_prefix="/authenticity")
GENESIS = "0" * 64


def now_ms():
    return int(time.time() * 1000)


def root():
    folder = Path(current_app.config.get("AUTHENTICITY_DATA_DIR") or os.getenv("AUTHENTICITY_DATA_DIR") or Path(__file__).parent / "authenticity_data")
    folder.mkdir(parents=True, exist_ok=True)
    return folder


@contextmanager
def database():
    db = sqlite3.connect(root() / "prototype.sqlite", timeout=15)
    db.row_factory = sqlite3.Row
    db.executescript("""
      CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS revisions (product_id TEXT, revision INTEGER, record TEXT NOT NULL, PRIMARY KEY(product_id, revision));
      CREATE TABLE IF NOT EXISTS packages (hash TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, owner TEXT NOT NULL, sequence INTEGER NOT NULL DEFAULT 0, head TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (hash TEXT PRIMARY KEY, device_id TEXT, sequence INTEGER, product_id TEXT, record TEXT NOT NULL, audit TEXT NOT NULL, UNIQUE(device_id, sequence));
    """)
    try:
        yield db
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def signing_key():
    path = root() / "signing-key.pem"
    if not path.exists():
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        data = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as output:
                output.write(data)
        except FileExistsError:
            pass
    return serialization.load_pem_private_key(path.read_bytes(), password=None)


def auth_secret():
    return hashlib.sha256(signing_key().private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())).digest()


def require_user(admin=False):
    def decorator(fn):
        @wraps(fn)
        def wrapped(*args, **kwargs):
            try:
                token = request.headers.get("Authorization", "").removeprefix("Bearer ")
                encoded, signature = token.split(".")
                expected = hmac.new(auth_secret(), encoded.encode(), hashlib.sha256).hexdigest()
                if not hmac.compare_digest(expected, signature):
                    raise ValueError()
                user = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
                if user["expires"] < now_ms() or user["role"] not in ("admin", "volunteer"):
                    raise ValueError()
            except (ValueError, KeyError, TypeError):
                return jsonify(error="Sign in to the prototype while online"), 401
            if admin and user["role"] != "admin":
                return jsonify(error="Administrator access required"), 403
            request.prototype_user = user
            return fn(*args, **kwargs)
        return wrapped
    return decorator


def body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ValueError("Expected a JSON object")
    return data


def text(data, key, max_length=250):
    value = data.get(key, "")
    if not isinstance(value, str) or not value.strip() or len(value) > max_length:
        raise ValueError(f"{key} is required (maximum {max_length} characters)")
    return value.strip()


def get_product(db, product_id):
    row = db.execute("SELECT record FROM products WHERE id=?", (product_id,)).fetchone()
    if not row:
        raise ValueError("Product not found")
    return json.loads(row[0])


@authenticity_bp.errorhandler(ValueError)
def bad_request(error):
    return jsonify(error=str(error) or "Invalid request"), 400


@authenticity_bp.post("/login")
def login():
    data = body()
    user = data.get("username")
    passwords = {"admin": os.getenv("PROTOTYPE_ADMIN_PASSWORD", "1234"),
                 "volunteer": os.getenv("PROTOTYPE_VOLUNTEER_PASSWORD", "1234")}
    if not isinstance(user, str) or user not in passwords or not isinstance(data.get("password"), str) or not hmac.compare_digest(data["password"], passwords[user]):
        return jsonify(error="Invalid username or password"), 401
    payload = {"role": user, "expires": now_ms() + 12 * 3600000}
    encoded = base64.urlsafe_b64encode(canonical(payload).encode()).decode().rstrip("=")
    token = encoded + "." + hmac.new(auth_secret(), encoded.encode(), hashlib.sha256).hexdigest()
    pub = signing_key().public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return jsonify(token=token, role=user, public_key=base64.b64encode(pub).decode(), expires=payload["expires"])


@authenticity_bp.get("/products")
@require_user()
def products():
    with database() as db:
        records = [json.loads(row[0]) for row in db.execute("SELECT record FROM products ORDER BY rowid DESC")]
    return jsonify(products=records)


@authenticity_bp.post("/products")
@require_user(admin=True)
def register():
    data = body()
    product_id = str(uuid.uuid4())
    record = {"product_id": product_id, "name": text(data, "name"), "artisan": text(data, "artisan"),
              "materials": text(data, "materials"), "created_ms": now_ms(), "revision": 0,
              "qr_identity": "NGO:" + product_id, "patch": None}
    with database() as db:
        db.execute("INSERT INTO products VALUES (?, ?)", (product_id, canonical(record)))
    return jsonify(record), 201


@authenticity_bp.get("/qr/<product_id>")
def qr(product_id):
    with database() as db:
        get_product(db, product_id)
    output = io.BytesIO()
    qrcode.make("NGO:" + product_id).save(output, format="PNG")
    output.seek(0)
    return send_file(output, mimetype="image/png")


@authenticity_bp.post("/products/<product_id>/enroll")
@require_user(admin=True)
def enroll(product_id):
    data = body()
    code = text(data, "patch_code", 32).upper()
    if not all(c.isascii() and (c.isalnum() or c == "-") for c in code):
        raise ValueError("Patch code must contain letters, numbers or hyphens")
    image = data.get("image")
    features = fingerprint(image)
    if features["quality"] < THRESHOLDS["min_quality"]:
        raise ValueError("Reference image quality is too low; use even lighting and sharp stitch detail")
    metadata = {k: text(data, k, 500) for k in ("construction", "placement", "stitch_bands", "maker_mark")}
    # Placement is physically measured by the enrolling administrator.
    coords = data.get("coordinates")
    if not isinstance(coords, list) or len(coords) != 4 or any(type(v) is not int or v < 0 or v > 100 for v in coords) or coords[2] <= 0 or coords[3] <= 0 or coords[0] + coords[2] > 100 or coords[1] + coords[3] > 100:
        raise ValueError("Patch coordinates must be x, y, width, height percentages within the product")
    metadata["coordinates"] = coords
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        record = get_product(db, product_id)
        record["revision"] += 1
        record["patch"] = {"patch_code": code, "metadata": metadata, "fingerprint": features,
                           "image": image, "enrolled_ms": now_ms()}
        db.execute("UPDATE products SET record=? WHERE id=?", (canonical(record), product_id))
        db.execute("INSERT INTO revisions VALUES (?, ?, ?)", (product_id, record["revision"], canonical(record)))
    return jsonify(record)


@authenticity_bp.post("/package")
@require_user()
def package():
    ids = body().get("product_ids")
    if not isinstance(ids, list) or not 1 <= len(ids) <= 100 or any(not isinstance(i, str) for i in ids):
        raise ValueError("Select between one and 100 products")
    with database() as db:
        records = [get_product(db, i) for i in dict.fromkeys(ids)]
    issued = now_ms()
    refs = []
    for record in records:
        if not record["patch"]:
            continue
        refs.append({"product_id": record["product_id"], "name": record["name"], "artisan": record["artisan"],
                     "materials": record["materials"], "revision": record["revision"], "issued_ms": issued,
                     **record["patch"]})
    if not refs:
        raise ValueError("Enroll at least one patch before preparing offline references")
    payload = {"version": 1, "issued_ms": issued, "expires_ms": issued + 168 * 3600000,
               "thresholds": THRESHOLDS, "references": refs}
    payload_json = canonical(payload)
    signature = signing_key().sign(payload_json.encode(), padding.PKCS1v15(), hashes.SHA256())
    with database() as db:
        db.execute("INSERT OR IGNORE INTO packages VALUES (?,?)", (digest(payload), payload_json))
    return jsonify(payload_json=payload_json, signature=base64.b64encode(signature).decode())


@authenticity_bp.post("/devices")
@require_user()
def device():
    device_id = text(body(), "device_id", 100)
    with database() as db:
        row = db.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
        if row and row["owner"] != request.prototype_user["role"]:
            return jsonify(error="This device belongs to another prototype account"), 403
        if not row:
            db.execute("INSERT INTO devices(id,owner,head) VALUES (?,?,?)", (device_id, request.prototype_user["role"], GENESIS))
            return jsonify(sequence=0, head=GENESIS)
        return jsonify(sequence=row["sequence"], head=row["head"])


def validate_event(event):
    if not isinstance(event, dict):
        raise ValueError("Invalid event")
    for field in ("sequence", "timestamp_ms", "revision", "package_issued_ms"):
        if type(event.get(field)) is not int or event[field] < 0:
            raise ValueError("Invalid event " + field)
    for field in ("event_id", "device_id", "product_id", "previous_hash", "evidence_hash", "hash", "package_hash"):
        if not isinstance(event.get(field), str) or len(event[field]) > 120:
            raise ValueError("Invalid event " + field)
    if not isinstance(event.get("decision"), dict) or not isinstance(event.get("evidence"), dict):
        raise ValueError("Missing evidence or local decision")
    evidence = event["evidence"]
    captures = evidence.get("captures")
    if not isinstance(captures, list) or len(captures) > 5:
        raise ValueError("Invalid capture set")
    if any(not isinstance(c, dict) or c.get("view") not in VIEWS or type(c.get("captured_ms")) is not int or not isinstance(c.get("image"), str) for c in captures):
        raise ValueError("Invalid capture")
    if len({c["view"] for c in captures}) != len(captures):
        raise ValueError("Duplicate capture view")
    if not isinstance(evidence.get("challenge"), dict) or not isinstance(evidence.get("patch_code"), str):
        raise ValueError("Invalid challenge or patch code")
    challenge = evidence["challenge"]
    if type(challenge.get("issued_ms")) is not int or not isinstance(challenge.get("nonce"), str) or not 1 <= len(challenge["nonce"]) <= 100 or not isinstance(challenge.get("instruction"), str) or len(challenge["instruction"]) > 500:
        raise ValueError("Invalid liveness challenge")
    if event["evidence_hash"] != digest(evidence):
        raise ValueError("Evidence hash mismatch")
    sealed = {k: v for k, v in event.items() if k not in ("hash", "evidence")}
    if event["hash"] != digest(sealed):
        raise ValueError("Event hash mismatch")
    if event["timestamp_ms"] > now_ms() + 300000:
        raise ValueError("Event timestamp is in the future")


@authenticity_bp.post("/sync")
@require_user()
def sync():
    data = body()
    device_id = text(data, "device_id", 100)
    events = data.get("events")
    if not isinstance(events, list) or len(events) > 20:
        raise ValueError("Sync at most 20 events per batch")
    results = []
    with database() as db:
        db.execute("BEGIN IMMEDIATE")
        device = db.execute("SELECT * FROM devices WHERE id=?", (device_id,)).fetchone()
        if not device or device["owner"] != request.prototype_user["role"]:
            raise ValueError("Register this device with the current account first")
        sequence, head = device["sequence"], device["head"]
        for event in events:
            validate_event(event)
            if event["device_id"] != device_id:
                raise ValueError("Device identity mismatch")
            existing = db.execute("SELECT audit FROM events WHERE hash=? AND device_id=?", (event["hash"], device_id)).fetchone()
            if existing:
                results.append({"hash": event["hash"], **json.loads(existing[0])})
                continue
            if event["sequence"] != sequence + 1 or event["previous_hash"] != head:
                raise ValueError("Broken event chain: sequence or previous hash differs from the server anchor")
            if event["revision"] == 0:
                recomputed = {"status": "no_reference", "score": 0, "risk": 100, "quality": 0, "reasons": ["Download an enrolled reference while online"], "liveness": "capture_signals_only", "algorithm": "patch-v1"}
                # Even no-reference events must contain valid image evidence.
                for capture in event["evidence"]["captures"]:
                    fingerprint(capture["image"])
                audit = {"received_ms": now_ms(), "chain_valid": True, "decision_matches": recomputed == event["decision"], "recomputed": recomputed, "stale_revision": False, "cross_device_anomaly": False, "status": "no_reference"}
                db.execute("INSERT INTO events VALUES (?,?,?,?,?,?)", (event["hash"], device_id, event["sequence"], event["product_id"], canonical(event), canonical(audit)))
                sequence, head = event["sequence"], event["hash"]
                results.append({"hash": head, **audit})
                continue
            product = get_product(db, event["product_id"])
            package_row = db.execute("SELECT record FROM packages WHERE hash=?", (event["package_hash"],)).fetchone()
            if not package_row:
                raise ValueError("Unknown signed verifier package")
            package_data = json.loads(package_row[0])
            if package_data["issued_ms"] != event["package_issued_ms"] or not any(r["product_id"] == event["product_id"] and r["revision"] == event["revision"] for r in package_data["references"]):
                raise ValueError("Product revision is not part of this issued verifier package")
            row = db.execute("SELECT record FROM revisions WHERE product_id=? AND revision=?", (event["product_id"], event["revision"])).fetchone()
            if not row:
                raise ValueError("Unknown authenticity revision")
            enrolled = json.loads(row[0])
            reference = {"product_id": event["product_id"], "issued_ms": event["package_issued_ms"], **enrolled["patch"]}
            if not enrolled["patch"]["enrolled_ms"] <= event["package_issued_ms"] <= event["timestamp_ms"]:
                raise ValueError("Reference issuance time is invalid")
            # History is reconstructed from accepted evidence, never from client scores.
            historical = []
            for old in db.execute("SELECT record,audit FROM events WHERE device_id=? ORDER BY sequence DESC LIMIT 100", (device_id,)):
                e = json.loads(old[0])
                full = next((c for c in e["evidence"]["captures"] if c["view"] == "full"), None)
                historical.append({"product_id": e["product_id"], "timestamp_ms": e["timestamp_ms"], "status": json.loads(old["audit"])["recomputed"]["status"], "full_image_hash": digest(full["image"]) if full else ""})
            challenge = event["evidence"]["challenge"]
            issued = challenge.get("issued_ms")
            if type(issued) is not int:
                raise ValueError("Invalid challenge issue time")
            recomputed = evaluate(reference, event["evidence"], historical, event["timestamp_ms"], issued)
            stale = event["revision"] != product["revision"]
            cross_device = db.execute("SELECT device_id FROM events WHERE product_id=? AND device_id!=? AND json_extract(record,'$.timestamp_ms') BETWEEN ? AND ? LIMIT 1", (event["product_id"], device_id, event["timestamp_ms"] - 300000, event["timestamp_ms"] + 300000)).fetchone() is not None
            audit = {"received_ms": now_ms(), "chain_valid": True, "decision_matches": recomputed == event["decision"],
                     "recomputed": recomputed, "stale_revision": stale, "cross_device_anomaly": cross_device,
                     "status": "stale_revision" if stale else "uncertain" if cross_device else recomputed["status"]}
            db.execute("INSERT INTO events VALUES (?,?,?,?,?,?)", (event["hash"], device_id, event["sequence"], event["product_id"], canonical(event), canonical(audit)))
            sequence, head = event["sequence"], event["hash"]
            results.append({"hash": head, **audit})
        db.execute("UPDATE devices SET sequence=?,head=? WHERE id=?", (sequence, head, device_id))
    return jsonify(results=results, sequence=sequence, head=head)


@authenticity_bp.get("/audit")
@require_user(admin=True)
def audit():
    with database() as db:
        records = [{"hash": r["hash"], "device_id": r["device_id"], "sequence": r["sequence"], "product_id": r["product_id"], **json.loads(r["audit"])}
                   for r in db.execute("SELECT * FROM events ORDER BY rowid DESC LIMIT 200")]
    return jsonify(events=records)
