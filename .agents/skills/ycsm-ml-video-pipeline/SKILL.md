---
name: ycsm-ml-video-pipeline
description: Technical contracts and invariants for YuNet ONNX inference, IoU+Kalman temporal tracking, adaptive masking, and Mediabunny/WebCodecs browser video processing.
---

# YCSM ML & Browser Video Pipeline Contracts

## 1. YuNet ONNX (`face_detection_yunet_2023mar.onnx`)
- **Input:** Tensor name `session.inputNames[0]` (`"input"`), dtype `float32`, layout `NCHW` `[1, 3, H, W]` (default `640×640`).
- **Color & Scale:** **BGR** channel order, raw **`[0, 255]`** pixel values (NO `/255` normalization, NO ImageNet mean/std).
- **Outputs (12 tensors across strides `8, 16, 32`):**
  - `cls_8`, `cls_16`, `cls_32` — `[1, N, 1]`
  - `obj_8`, `obj_16`, `obj_32` — `[1, N, 1]`
  - `bbox_8`, `bbox_16`, `bbox_32` — `[1, N, 4]` (`dx, dy, dw, dh` decoded with `cx = (col + dx) * stride`, `cy = (row + dy) * stride`, `w = exp(dw) * stride`, `h = exp(dh) * stride`)
  - `kps_8`, `kps_16`, `kps_32` — `[1, N, 10]` (5 landmarks: right eye, left eye, nose tip, right mouth, left mouth; decoded via `(col + dx) * stride`, `(row + dy) * stride`)
- **Score Fusion:** `score = Math.sqrt(clamp01(cls) * clamp01(obj))`.
- **Recall First:** Conservative default threshold `0.55`–`0.60`, NMS IoU `0.30`.

## 2. Temporal Tracking (IoU + Kalman + Privacy Coasting)
- Immediate 1-frame activation on new confident detections (never leak unblurred entry frames).
- Constant-velocity Kalman state `[cx, cy, w, h, vx, vy, vw, vh]`.
- Coast missed detections for `5–8` frames with gentle padding growth (`1.03^missed`) before retiring track, preventing flicker during head turns or brief occlusions.
- Support optional Two-Pass Lookahead smoothing to eliminate entry/exit frame jitter.

## 3. Adaptive Aesthetic Masking
- Compute oriented ellipse from bounding box + eye-line roll angle (from YuNet's 5 landmarks) with generous forehead/chin padding (`scaleX ~ 1.25`, `scaleY ~ 1.42`).
- Blur intensity scales proportionally to face width and selected privacy strength (`Subtle` / `Balanced` / `Strict`).
- Never use harsh hard-edged black boxes; use feathered ellipses for `Soft Blur` and `Frosted Glass`, and clean bounded mosaic for `Pixelate`.

## 4. WebCodecs & Mediabunny Memory Hygiene
- **EVERY** `VideoFrame` (decoded input AND newly constructed output) MUST be `.close()`d inside `try / finally`.
- Normalize output dimensions to **even integers** for H.264 `VideoEncoder` compliance.
- Preserve original video rotation metadata and exact frame `timestamp` / `duration` (supports VFR smartphone videos).
- Preserve original audio stream cleanly via Mediabunny audio passthrough; write Fast-Start MP4 (`moov` at start).
- Run entire pipeline in a dedicated ES Web Worker so the main thread remains responsive at 60–120fps.
