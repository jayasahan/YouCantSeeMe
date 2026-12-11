---
name: ycsm-qa-privacy-gate
description: Mandatory verification criteria, memory leak checks, privacy recall gates, and browser QA checklist for YCSM releases.
---

# YCSM QA & Privacy Verification Gate

Before any phase or release is considered complete, verify:

1. **Type & Unit Integrity:** `pnpm typecheck` and `pnpm test` pass with zero errors.
2. **Decoder Parity:** YuNet 12-tensor decoder produces accurate bounding boxes and 5 landmarks on synthetic/real face tests without NaNs or out-of-bounds coordinates.
3. **Temporal Stability:** Artificial 5-frame dropout tests confirm active face tracks coast smoothly without dropping mask coverage.
4. **Memory Hygiene:** Processing consecutive clips in the browser does not leak `VideoFrame` instances or grow JS heap uncontrollably; `URL.createObjectURL` blobs are revoked on reset.
5. **Edge-Case Video Resilience:**
   - Odd-dimension videos round cleanly to even H.264 dimensions.
   - Portrait `9:16` videos preserve orientation.
   - Silent videos (no audio track) and audio videos both export valid playable MP4s.
   - Guardrails clearly enforce `≤ 60s`, `≤ 1080p`, `≤ 50 MB` with helpful UX messages.
6. **Cross-Origin Isolation:** Dev and production `_headers` serve `COOP: same-origin` and `COEP: require-corp`, with graceful single-thread WASM fallback if unavailable.
7. **Visual Craft:** Both Paper Light and Obsidian Dark themes render cleanly at desktop (`1440px`) and mobile (`390px`) widths with zero horizontal overflow or console errors.
