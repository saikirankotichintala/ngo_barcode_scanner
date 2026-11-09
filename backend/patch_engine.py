"""Deterministic prototype features shared with the browser; scores are integers."""
import base64
import binascii
import hashlib
import io
import json
import math
from PIL import Image

VIEWS = ["full", "code", "border", "angle", "challenge"]
THRESHOLDS = {"match": 82, "uncertain": 60, "min_quality": 35, "max_age_hours": 168,
              "replay_window_seconds": 300, "algorithm": "patch-v1"}


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def decode_image(data):
    if not isinstance(data, str) or not data.startswith("data:image/png;base64,") or len(data) > 600000:
        raise ValueError("Capture must be a normalized PNG image (maximum 450 KB)")
    try:
        raw = base64.b64decode(data.split(",", 1)[1], validate=True)
        with Image.open(io.BytesIO(raw)) as image:
            if image.format != "PNG" or image.size != (256, 256):
                raise ValueError("Capture must be a 256 by 256 PNG")
            if image.convert("RGBA").getchannel("A").getextrema() != (255, 255):
                raise ValueError("Capture must have an opaque background")
            rgb = image.convert("RGB")
            pixels = list(rgb.get_flattened_data() if hasattr(rgb, "get_flattened_data") else rgb.getdata())
    except (binascii.Error, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("Invalid PNG capture") from exc
    return pixels


def fingerprint(data):
    pixels = decode_image(data)
    # A fixed 32 x 32 sampling grid avoids browser/server resize differences.
    sample = [pixels[(y * 8 + 4) * 256 + x * 8 + 4] for y in range(32) for x in range(32)]
    gray = [(r * 299 + g * 587 + b * 114) // 1000 for r, g, b in sample]
    histogram = [0] * 24
    for p in sample:
        for channel in range(3):
            histogram[channel * 8 + min(7, p[channel] // 32)] += 1
    hist = [(n * 1000 + 512) // 1024 for n in histogram]
    grid = []
    for cy in range(4):
        for cx in range(4):
            for channel in range(3):
                grid.append(sum(sample[y * 32 + x][channel]
                                for y in range(cy * 8, cy * 8 + 8)
                                for x in range(cx * 8, cx * 8 + 8)) // 64)
    brightness = sum(gray) // 1024
    contrast = math.isqrt(sum((n - brightness) ** 2 for n in gray) // 1024)
    edges = [abs(gray[y * 32 + x] - gray[y * 32 + x + 1])
             for y in range(32) for x in range(31)]
    edge = sum(edges) // len(edges)
    pattern = "".join("1" if gray[(y * 4 + 2) * 32 + x * 4 + 2] > brightness else "0"
                      for y in range(8) for x in range(8))
    boundary = [(x, y) for y in range(31) for x in range(31)
                if abs(gray[y * 32 + x] - gray[y * 32 + x + 1]) > 32
                or abs(gray[y * 32 + x] - gray[(y + 1) * 32 + x]) > 32]
    bounds = ([min(p[0] for p in boundary), min(p[1] for p in boundary),
               max(p[0] for p in boundary), max(p[1] for p in boundary)] if boundary else [0, 0, 0, 0])
    aspect = (bounds[2] - bounds[0] + 1) * 100 // (bounds[3] - bounds[1] + 1)
    quality = min(100, contrast * 2 + edge)
    if brightness < 25 or brightness > 235:
        quality = min(quality, 20)
    return {"hist": hist, "grid": grid, "pattern": pattern, "brightness": brightness,
            "contrast": contrast, "edge": edge, "quality": quality, "bounds": bounds, "aspect": aspect}


def compare(a, b):
    color = max(0, 100 - sum(abs(x - y) for x, y in zip(a["hist"], b["hist"])) * 100 // 6000)
    spatial = max(0, 100 - sum(abs(x - y) for x, y in zip(a["grid"], b["grid"])) * 100 // (48 * 255))
    pattern = sum(x == y for x, y in zip(a["pattern"], b["pattern"])) * 100 // 64
    texture = max(0, 100 - abs(a["edge"] - b["edge"]) * 3 - abs(a["contrast"] - b["contrast"]))
    geometry = max(0, 100 - sum(abs(x - y) for x, y in zip(a["bounds"], b["bounds"])) - abs(a["aspect"] - b["aspect"]))
    return (color * 25 + spatial * 25 + pattern * 25 + texture * 15 + geometry * 10) // 100


def evaluate(reference, evidence, history, now_ms, issued_ms):
    """Conservative signals, not a scientific claim of 3D liveness."""
    reasons = []
    captures = evidence.get("captures", [])
    by_view = {c.get("view"): c for c in captures}
    features = {k: fingerprint(c["image"]) for k, c in by_view.items() if k in VIEWS}
    missing = [v for v in VIEWS if v not in by_view]
    if missing:
        reasons.append("Missing views: " + ", ".join(missing))
    score = compare(reference["fingerprint"], features["full"]) if "full" in features else 0
    quality = min((f["quality"] for f in features.values()), default=0)
    if quality < THRESHOLDS["min_quality"]:
        reasons.append("Capture quality is too low")
    code_ok = evidence.get("patch_code", "").strip().upper() == reference["patch_code"]
    if not code_ok:
        reasons.append("Patch code does not match")
    hashes = [digest(c["image"]) for c in captures]
    repeated = len(set(hashes)) != len(hashes)
    recent = [e for e in history if e["product_id"] == reference["product_id"]
              and 0 <= now_ms - e["timestamp_ms"] < THRESHOLDS["replay_window_seconds"] * 1000]
    if recent:
        reasons.append("Repeated product verification within five minutes")
    device_risk = sum(e.get("status") in ("mismatch", "replay_suspected") for e in history
                      if 0 <= now_ms - e["timestamp_ms"] < 900000) >= 3
    if device_risk:
        reasons.append("Device has repeated recent high-risk verification results")
    replay = repeated or any(e.get("full_image_hash") == (digest(by_view["full"]["image"]) if "full" in by_view else "") for e in recent)
    if replay:
        reasons.append("Duplicate image evidence detected")
    challenge = evidence.get("challenge", {})
    timing_ok = (challenge.get("nonce") and challenge.get("issued_ms") == issued_ms
                 and 0 <= now_ms - issued_ms <= 10 * 60 * 1000
                 and all(issued_ms <= c.get("captured_ms", 0) <= now_ms for c in captures))
    # Difference signal alone cannot establish 3D presence. Keep explicit evidence status.
    varied = "full" in features and "angle" in features and features["full"]["pattern"] != features["angle"]["pattern"]
    if not timing_ok or not varied:
        reasons.append("Liveness evidence is inconclusive")
    stale = now_ms - reference["issued_ms"] > THRESHOLDS["max_age_hours"] * 3600000
    if stale:
        reasons.append("Offline reference is older than seven days")
    status = "verified"
    if stale:
        status = "stale_revision"
    elif replay:
        status = "replay_suspected"
    elif not code_ok or score < THRESHOLDS["uncertain"]:
        status = "mismatch"
    elif missing or quality < THRESHOLDS["min_quality"] or score < THRESHOLDS["match"] or not timing_ok or not varied or recent or device_risk:
        status = "uncertain"
    risk = min(100, max(100 - score, 90 if replay else 0, 85 if not code_ok else 0,
                        60 if missing or not timing_ok or not varied else 0,
                        55 if recent or stale or quality < THRESHOLDS["min_quality"] else 0, 70 if device_risk else 0))
    return {"status": status, "score": score, "risk": risk, "quality": quality,
            "reasons": reasons, "liveness": "capture_signals_only", "algorithm": "patch-v1"}
