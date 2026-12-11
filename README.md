# You Can't See Me (YCSM)

**Intelligent, 100% Browser-Local Video Facial Anonymization for Responsible Content Creation.**

> *People are not unpaid actors in someone else's content.*

YCSM automatically detects, tracks, and aesthetically anonymizes human faces in videos **entirely inside your browser**—no server uploads, no accounts, no watermarks, and **$0 backend compute cost**.

---

## Key Features (MVP v1.0)

- **100% Client-Side Privacy Pipeline:** Video bytes never leave the user's device; all decoding, neural inference, tracking, masking, and MP4 muxing run inside a dedicated ES Web Worker.
- **Ultra-Lightweight Neural Detection:** Powered by OpenCV Zoo's **YuNet (`face_detection_yunet_2023mar.onnx`, ~227 KB)** via **ONNX Runtime Web** (multi-threaded SIMD WASM with automatic single-thread fallback).
- **Temporal Tracking & Coasting:** 8-state Constant-Velocity Kalman Filter + IoU/centroid association with immediate 1-frame activation and predictive occlusion coasting to prevent frame-to-frame flicker.
- **Aesthetic Adaptive Masking:** Head-fitted oriented ellipses guided by YuNet's 5 facial landmarks (`Soft Blur`, `Frosted Glass`, and `Mosaic`), with blur intensity dynamically scaled to face size and privacy strength (`Subtle`, `Balanced` [conservative default], `Strict`).
- **Native Hardware Video I/O:** Built on **WebCodecs** + **Mediabunny** for Fast-Start H.264 MP4 output, rotation baking, VFR timestamp preservation, and lossless original audio passthrough.
- **Swiss Brutalist × iOS Fluidity UI:** Four-stage creator workflow (`01 INPUT` → `02 CALIBRATE` → `03 PROCESS` → `04 VERIFY & EXPORT`) featuring instant live single-frame AI preview, synchronized Before/After Split-Wipe comparison, clickable Privacy Verification checkpoints, and Paper Light / Obsidian Dark themes.
- **Built-In 1-Click Demo Clip:** Synthesizes a 4-second 960×540 H.264 street scene locally so visitors can test the entire pipeline immediately without uploading personal footage.

---

## Architecture

```mermaid
flowchart LR
    U["User Video (.mp4/.mov/.webm)"] --> UI["Swiss-iOS UI (Main Thread)"]
    UI -- "File + Config" --> W["ES Web Worker"]
    W --> DM["Mediabunny Demuxer"]
    DM -- "Video Samples" --> DET["YuNet ONNX (~227 KB, WASM SIMD)"]
    DM -- "Audio Passthrough" --> MX["Mediabunny Fast-Start MP4 Muxer"]
    DET -- "Boxes + 5 Landmarks" --> TRK["IoU + Kalman Tracker + Coasting"]
    TRK -- "Oriented Ellipses" --> MSK["Adaptive Mask Renderer (OffscreenCanvas)"]
    MSK -- "Verification + Masked Frame" --> VE["WebCodecs H.264 Encoder"]
    VE --> MX
    MX -- "MP4 Blob (Zero Upload)" --> UI
```

---

## Verified Local Benchmarks & QA

Tested end-to-end in Chromium with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (`WASM THREADED`):

| Metric | Measured Result |
|---|---|
| Face Detection Model Size | **227 KB** (`face_detection_yunet_2023mar.onnx`, MIT) |
| Live Single-Frame Preview Latency | **37–62 ms** (`960×540`, 2 faces detected) |
| Full Pipeline Speed (CPU Multi-Threaded WASM) | **~16.4 FPS** (`96 / 96` frames masked, `2 / 2` unique tracks) |
| Largest Production Asset | **14.16 MB** raw / **3.87 MB** gzipped (well under Cloudflare Pages 25 MiB limit) |
| Automated Unit Tests | **38 / 38 passing** (YuNet decoder, Kalman tracker, guardrails, privacy verifier) |
| Server Uploads / Telemetry | **0 bytes** |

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
| `pnpm test` | Runs Vitest unit test suite (38 tests) |
| `pnpm build` | Builds production bundle into `dist/` |
| `pnpm preview` | Previews production build with COOP/COEP headers |

---

## Free Zero-Cost Deployment (Cloudflare Pages)

YCSM ships as a pure static site with `public/_headers` preconfigured for `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` (enabling `SharedArrayBuffer` multi-threaded WASM) and immutable caching for `/models/*` and `/assets/*`.

1. Connect this GitHub repository to **Cloudflare Pages** (Free tier).
2. Set **Build command:** `pnpm build`
3. Set **Build output directory:** `dist`
4. Deploy—or run manually via Wrangler:
   ```bash
   pnpm build
   npx wrangler pages deploy dist --project-name ycsm
   ```

---

## Privacy & Ethical Principles

- No facial identity database or recognition.
- Zero video uploads and zero use of user footage for training.
- No mandatory registration, no tracking beacons, and no watermarks.
- Explicit user control and transparent verification checkpoints.
- **Limitation Disclosure:** Facial blurring reduces identification risk but does not guarantee complete anonymity. Distinctive clothing, voice, tattoos, reflections, or license plates may still identify individuals. Always review your footage before publishing.

**You Can't See Me — Your content. Their privacy.**
