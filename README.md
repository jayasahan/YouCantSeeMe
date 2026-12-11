# You Can't See Me (YCSM)

**Intelligent, 100% Browser-Local Video Facial Anonymization for Responsible Content Creation.**

> *People are not unpaid actors in someone else's content.*

**Live Demo:** [https://youcantseeme.jayasahan.workers.dev/](https://youcantseeme.jayasahan.workers.dev/)

YCSM automatically detects, tracks, and aesthetically anonymizes human faces in videos **entirely inside your browser**—no server uploads, no accounts, no watermarks, and **\$0 backend compute cost**.

---

## Key Capabilities (v1.2)

- **100% Client-Side Privacy Pipeline:** Video bytes never leave your device; decoding, neural detection, tracking, masking, verification, and MP4 muxing run strictly inside isolated ES Web Workers.
- **Chunked Long-Video Engine (Up to 60 Min · 4K UHD · 4 GB):** Automatically splits long footage (> 2 min) into isolated **2-minute OPFS segments**, calls `worker.terminate()` between every segment to force **100% OS-level WASM heap & VRAM reclamation**, holds **Screen Wake Lock**, and runs a **lossless packet-level MP4 stitch** (zero re-encoding, chronologically interleaved with 100% uncut original audio).
- **Pause/Resume OPFS Checkpoints & Direct-to-Disk Save:** Every completed segment is checkpointed to OPFS (`ycsm-jobs/<fingerprint>/manifest.json`) so users can pause, close the tab, or recover from battery/sleep and resume from the last completed part—plus optional **Direct-to-Disk streaming** (`showSaveFilePicker`) on Chrome/Edge and a 1-click **Clear Local Cache** control in the Privacy drawer.
- **4-Core Production Multi-Threaded WASM SIMD:** Runs OpenCV Zoo's **YuNet (`face_detection_yunet_2023mar.onnx`, ~227 KB)** via unbundled `/ort/` pthread assets (`WASM THREADED`) with an automatic 1-frame warmup probe and single-threaded fallback.
- **GPU WebGL2 Optical Gaussian Blur & Source-Matched Quality:** Two-pass separable 13-tap WebGL2 Gaussian blur shader (`Soft Blur`, `Frosted Glass`, `Mosaic`) + source-matched H.264 bitrate presets (`Compact`, `Match Source`, `Master`) + lossless original audio passthrough.
- **High-Recall Tracking Suite:**
  - 8-state Constant-Velocity Kalman Filter + IoU association + occlusion coasting.
  - Optional **2×2 Overlapping Crowd Tiling** for distant pedestrians in wide shots.
  - Optional **Two-Pass Bidirectional Tracking** (backward entry lead-in + interior gap bridging + zero-phase smoothing).
- **Click-to-Exempt Consenting Faces ("Keep Me Unblurred"):** Click any face directly on the live preview to keep consenting subjects sharp while automatically anonymizing bystanders—powered by an ephemeral 1-to-1 face+torso color histogram matcher in RAM (**zero biometric database, never stored**).
- **Swiss Brutalist × iOS Fluidity Studio:** Four-stage creator workflow (`01 INPUT` → `02 CALIBRATE` → `03 PROCESS` → `04 VERIFY & EXPORT`), live single-frame preview, Swiss segmented progress rail, synchronized Before/After Split-Wipe comparison with keyboard shortcuts (`Space`, `M`, `1/2/3`, `←/→`), clickable Privacy Verification checkpoints, unsaved-export confirmation guard, and Paper Light / Obsidian Dark themes.

---

## Architecture

```mermaid
flowchart LR
    U["User Video (.mp4/.mov/.webm)"] --> UI["Swiss-iOS UI (Main Thread, 60-120fps)"]
    UI -- "File + Config" --> W["ES Web Worker"]
    W --> DM["Mediabunny Demuxer"]
    DM -- "Video Samples" --> DET["YuNet ONNX (~227 KB, 4-Thread WASM SIMD)"]
    DM -- "Audio Passthrough" --> MX["Mediabunny StreamTarget (OPFS Disk)"]
    DET -- "Boxes + 5 Landmarks" --> TRK["Kalman / Bidirectional Tracker + Click-to-Exempt"]
    TRK -- "Oriented Ellipses" --> MSK["WebGL2 Separable Gaussian Blur Shader"]
    MSK -- "Verification + Masked Frame" --> VE["WebCodecs Hardware H.264 Encoder"]
    VE --> MX
    MX -- "Disk-Backed MP4 File (Zero Upload)" --> UI
```

---

## Verified Production Benchmarks

Measured on the production Vite bundle (`pnpm preview` / Cloudflare Workers with `COOP`/`COEP`):

| Metric | Measured Result |
|---|---|
| Active Engine Stack | **`WASM THREADED · WEBGL2 · OPFS`** (plus optional Direct-to-Disk) |
| Face Detection Model Size | **227 KB** (`face_detection_yunet_2023mar.onnx`, MIT) |
| Live Single-Frame Preview Latency | **27–44 ms** (`640×360` / `960×540`) |
| 55s 360p Clip — 3-Part Chunked + Pause/Resume | **39–79 FPS** (`1.3×–2.6×` realtime, 2× worker RAM flushes, lossless AAC stitch, seamless playback across 20s seam) |
| Long-Video Limits | **Up to 60 min · 4K UHD · 4 GB** (2-min OPFS segments + `worker.terminate()` RAM flush) |
| Privacy Verification Pass Rate | **93–100%** sampled frames verified |
| Automated Unit Tests | **62 / 62 passing** (`9` test suites) |
| Server Compute Cost / Uploads | **\$0/month · 0 bytes uploaded** |

---

## Local Development

**Prerequisites:** Node.js 20+, `pnpm` 10+, and a WebCodecs-capable browser (Chrome 94+, Edge 94+, Safari 16.4+, Firefox 130+).

```bash
pnpm install
pnpm dev
```

### Scripts

| Command | Description |
|---|---|
| `pnpm dev` | Starts Vite dev server at `http://localhost:5173` with COOP/COEP headers |
| `pnpm typecheck` | Runs strict TypeScript typechecking (`tsc --noEmit`) |
| `pnpm test` | Runs Vitest unit test suite (62 tests) |
| `pnpm build` | Builds production bundle into `dist/` (including unbundled `dist/ort/`) |
| `pnpm preview` | Previews production bundle at `http://localhost:4173` with COOP/COEP headers |

---

## Zero-Cost Deployment (Cloudflare Workers Static Assets)

Configured via [wrangler.jsonc](wrangler.jsonc) and [public/_headers](public/_headers) (`Cross-Origin-Opener-Policy: same-origin` & `Cross-Origin-Embedder-Policy: require-corp`). Pushing to `main` automatically runs GitHub Actions CI ([ci.yml](.github/workflows/ci.yml)) and deploys live on Cloudflare at \$0/month.

---

## Privacy & Ethical Principles

- No facial identity database or biometric recognition.
- Zero video uploads and zero use of user footage for model training.
- No mandatory registration, no tracking beacons, and no watermarks.
- Explicit user control, unsaved-export safety guards, and transparent verification checkpoints.
- **Limitation Disclosure:** Facial blurring reduces identification risk but does not guarantee complete anonymity. Distinctive clothing, voice, tattoos, reflections, or license plates may still identify individuals. Always review your footage before publishing.

**You Can't See Me — Your content. Their privacy.**
