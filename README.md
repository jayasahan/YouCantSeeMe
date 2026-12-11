# You Can't See Me (YCSM)

**Intelligent, 100% Browser-Local Video Facial Anonymization for Responsible Content Creation.**

> *People are not unpaid actors in someone else's content.*

**Live Demo:** [https://youcantseeme.jayasahan.workers.dev/](https://youcantseeme.jayasahan.workers.dev/)

YCSM automatically detects, tracks, and aesthetically anonymizes human faces in videos **entirely inside your browser**—no server uploads, no accounts, no watermarks, and **\$0 backend compute cost**.

---

## Key Capabilities (v1.1)

- **100% Client-Side Privacy Pipeline:** Video bytes never leave your device; decoding, neural detection, tracking, masking, verification, and MP4 muxing run strictly inside an isolated ES Web Worker.
- **OPFS Disk Streaming (Up to 5 Min · 4K UHD · 250 MB):** Streams encoded MP4 chunks directly to the browser's Origin Private File System (`StreamTarget` via `FileSystemSyncAccessHandle`) so tab RAM stays flat on long 1080p/4K clips, with an optional **Downscale 4K → 1080p** speed toggle.
- **4-Core Production Multi-Threaded WASM SIMD:** Runs OpenCV Zoo's **YuNet (`face_detection_yunet_2023mar.onnx`, ~227 KB)** via unbundled `/ort/` pthread assets (`WASM THREADED`) with an automatic 1-frame warmup probe and single-threaded fallback.
- **GPU WebGL2 Optical Gaussian Blur & Source-Matched Quality:** Two-pass separable 13-tap WebGL2 Gaussian blur shader (`Soft Blur`, `Frosted Glass`, `Mosaic`) + source-matched H.264 bitrate presets (`Compact`, `Match Source`, `Master`) + lossless original audio passthrough.
- **High-Recall Tracking Suite:**
  - 8-state Constant-Velocity Kalman Filter + IoU association + occlusion coasting.
  - Optional **2×2 Overlapping Crowd Tiling** for distant pedestrians in wide shots.
  - Optional **Two-Pass Bidirectional Tracking** (backward entry lead-in + interior gap bridging + zero-phase smoothing).
- **Click-to-Exempt Consenting Faces ("Keep Me Unblurred"):** Click any face directly on the live preview to keep consenting subjects sharp while automatically anonymizing bystanders—powered by an ephemeral 1-to-1 face+torso color histogram matcher in RAM (**zero biometric database, never stored**).
- **Swiss Brutalist × iOS Fluidity Studio:** Four-stage creator workflow (`01 INPUT` → `02 CALIBRATE` → `03 PROCESS` → `04 VERIFY & EXPORT`), live single-frame preview, synchronized Before/After Split-Wipe comparison with keyboard shortcuts (`Space`, `M`, `1/2/3`, `←/→`), clickable Privacy Verification checkpoints, unsaved-export confirmation guard, and Paper Light / Obsidian Dark themes.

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
| Active Engine Stack | **`WASM THREADED · WEBGL2 · OPFS`** |
| Face Detection Model Size | **227 KB** (`face_detection_yunet_2023mar.onnx`, MIT) |
| Live Single-Frame Preview Latency | **28–44 ms** (`640×360` / `960×540`) |
| Full Pipeline Throughput | **18.2–21.5 FPS** (`0.8×–0.9×` realtime on CPU + WebGL2) |
| 55s 360p Clip (1,654 frames, 2× Cadence) | **19.3 FPS** (~1m 15s ETA, AAC audio preserved) |
| Privacy Verification Pass Rate | **100%** (`7/7` sampled frames verified) |
| Automated Unit Tests | **53 / 53 passing** (`8` test suites) |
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
| `pnpm test` | Runs Vitest unit test suite (53 tests) |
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
