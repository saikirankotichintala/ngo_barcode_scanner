import { useEffect, useRef, useState } from "react";
import jsQR from "jsqr";

export default function PatchCamera({ onCapture, onScan, instruction, disabled }) {
  const video = useRef(null), stream = useRef(null);
  const mounted = useRef(false);
  const [ready, setReady] = useState(false), [error, setError] = useState("");
  const [aspect, setAspect] = useState(4 / 3);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; stream.current?.getTracks().forEach(t => t.stop()); }; }, []);
  async function start() {
    try {
      setError("");
      stream.current?.getTracks().forEach(t => t.stop());
      stream.current = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
      if (!mounted.current) { stream.current.getTracks().forEach(t => t.stop()); return; }
      video.current.srcObject = stream.current;
      await video.current.play(); setAspect(video.current.videoWidth / video.current.videoHeight); setReady(true);
    } catch (e) { setError(`Camera unavailable: ${e.message}. Allow camera access and use HTTPS or localhost.`); }
  }
  function canvasFrame(square) {
    const element = video.current;
    const canvas = document.createElement("canvas");
    if (square) {
      canvas.width = canvas.height = 256;
      const size = Math.min(element.videoWidth, element.videoHeight);
      canvas.getContext("2d").drawImage(element, (element.videoWidth - size) / 2, (element.videoHeight - size) / 2, size, size, 0, 0, 256, 256);
    } else {
      canvas.width = element.videoWidth; canvas.height = element.videoHeight;
      canvas.getContext("2d").drawImage(element, 0, 0);
    }
    return canvas;
  }
  async function capture() {
    try { setError(""); await onCapture(canvasFrame(true).toDataURL("image/png")); }
    catch (e) { setError(e.message); }
  }
  async function scan() {
    try {
      const canvas = canvasFrame(false), context = canvas.getContext("2d", { willReadFrequently: true });
      const frame = context.getImageData(0, 0, canvas.width, canvas.height);
      const result = jsQR(frame.data, frame.width, frame.height);
      if (!result) throw new Error("No QR found. Bring the code closer, hold still, and try again.");
      await onScan(result.data); setError("");
    } catch (e) { setError(e.message); }
  }
  return <div className="patch-camera">
    <div className="patch-viewfinder" style={{ aspectRatio: aspect }}><video ref={video} muted playsInline aria-label="Live patch camera" /><div className="patch-frame" style={aspect >= 1 ? { top: 0, bottom: 0, left: `${(1 - 1 / aspect) * 50}%`, right: `${(1 - 1 / aspect) * 50}%` } : { left: 0, right: 0, top: `${(1 - aspect) * 50}%`, bottom: `${(1 - aspect) * 50}%` }} /></div>
    <p>{instruction || "Center the patch in the square. Keep stitch details sharp and evenly lit."}</p>
    <div className="patch-actions">
      <button type="button" onClick={start} disabled={disabled}>{ready ? "Restart camera" : "Enable camera"}</button>
      {onScan && <button type="button" onClick={scan} disabled={!ready || disabled}>Scan QR</button>}
      {onCapture && <button type="button" onClick={capture} disabled={!ready || disabled}>Capture this view</button>}
      {ready && <button type="button" className="secondary" onClick={() => { stream.current?.getTracks().forEach(t => t.stop()); setReady(false); }}>Stop camera</button>}
    </div>
    {error && <p className="patch-error" role="alert">{error}</p>}
  </div>;
}
