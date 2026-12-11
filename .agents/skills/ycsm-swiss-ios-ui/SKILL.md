---
name: ycsm-swiss-ios-ui
description: Swiss Brutalist × iOS Fluidity design system, color tokens, typography scale, motion physics, and UI/UX guidelines for You Can't See Me (YCSM).
---

# YCSM Design System: Swiss Brutalist × iOS Fluidity

## Visual Philosophy
Combine **Swiss International Typographic Brutalism** (explicit 1px architectural grids, stark hierarchy, index numbers `01`–`04`, honest monospace telemetry, zero decorative bloat) with **iOS Fluidity** (spring-physics layout transitions, frosted glass overlays on video, tactile press detents, inertial scrubbing).

## Design Tokens
- **Paper Light (Default):**
  - `--bg-canvas: #F5F5F0`
  - `--bg-surface: #FFFFFF`
  - `--bg-subtle: #EAEAE2`
  - `--ink-primary: #111111`
  - `--ink-secondary: #52524C`
  - `--border-grid: #181816` (structural), `--border-hairline: rgba(17,17,17,0.16)`
- **Obsidian Studio Dark:**
  - `--bg-canvas: #0A0A0B`
  - `--bg-surface: #131315`
  - `--bg-subtle: #1C1C20`
  - `--ink-primary: #F5F5F0`
  - `--ink-secondary: #9A9A92`
  - `--border-grid: #F5F5F0` (structural), `--border-hairline: rgba(245,245,240,0.14)`
- **Accent:**
  - `--accent-signal: #E63329` (Swiss Signal Red — active privacy protection & primary actions)
  - `--accent-ok: #12805C` (verified / local ready)
  - `--accent-warn: #D97706` (guardrail warning / review timestamp)

## Typography
- Display & UI: `'Inter', 'Helvetica Neue', system-ui, -apple-system, sans-serif` (tight display tracking `-0.035em`).
- Technical Telemetry & Indices: `'JetBrains Mono', 'IBM Plex Mono', ui-monospace, monospace` with `font-variant-numeric: tabular-nums`.
- Note: Do NOT load external CDN fonts when `COEP: require-corp` is enabled unless served with CORP headers; prefer system Neo-Grotesk + monospace stack or self-hosted fonts so `crossOriginIsolated` stays intact.

## iOS Spring Physics (Motion)
- `SPRING_SNAPPY = { type: 'spring', stiffness: 460, damping: 34, mass: 0.9 }` (segmented thumbs, tactile taps)
- `SPRING_FLUID = { type: 'spring', stiffness: 280, damping: 28, mass: 1.0 }` (stage transitions, layout morphs)
- `SPRING_DROPZONE = { type: 'spring', stiffness: 320, damping: 24, mass: 0.85 }` (drag-over expansion)
- Respect `prefers-reduced-motion` everywhere.

## UX Guardrails
1. Single-purpose flow: `01 INPUT` → `02 CALIBRATE` → `03 PROCESS` → `04 VERIFY & EXPORT`.
2. Zero mandatory login, zero watermarks, honest `100% LOCAL · NO UPLOAD` status pill.
3. Always display an explicit privacy limitation notice reminding users to manually review footage before publishing.
4. Keep controls tactile and unambiguous: conservative default (`Balanced` privacy strength, `Soft Blur` mask style).
