import type { TrackedFaceMask } from '../types';

export interface BidirectionalSmoothOptions {
  /** Number of frames to project backward before a track's first detection (zero entry-frame lag) */
  leadInFrames?: number;
  /** Maximum interior gap (in frames) to bridge via exact linear interpolation */
  maxBridgeGap?: number;
  /** Centered smoothing half-window (frames on each side; 2 = 5-frame zero-phase triangular kernel) */
  smoothWindow?: number;
  frameWidth: number;
  frameHeight: number;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function rebuildBoxFromEllipse(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  frameWidth: number,
  frameHeight: number,
): TrackedFaceMask['box'] {
  const width = Math.max(2, rx * 2);
  const height = Math.max(2, ry * 2);
  const x = clamp(cx - rx, 0, Math.max(0, frameWidth - 2));
  const y = clamp(cy - ry, 0, Math.max(0, frameHeight - 2));
  return {
    x,
    y,
    width: Math.min(width, Math.max(2, frameWidth - x)),
    height: Math.min(height, Math.max(2, frameHeight - y)),
  };
}

/**
 * Post-processes a full per-frame timeline of TrackedFaceMasks using Two-Pass
 * Bidirectional Smoothing:
 *  1. Bridges interior detection gaps via exact linear interpolation between before & after anchors.
 *  2. Projects track entries backward by `leadInFrames` to cover entry frames with zero lag.
 *  3. Applies a zero-phase centered smoothing filter across [cx, cy, rx, ry, angle] so masks
 *     glide smoothly without causal phase lag during camera pans.
 */
export function smoothTrackTimeline(
  rawTimeline: readonly (readonly TrackedFaceMask[])[],
  options: BidirectionalSmoothOptions,
): TrackedFaceMask[][] {
  const totalFrames = rawTimeline.length;
  if (totalFrames === 0) {
    return [];
  }

  const leadInFrames = Math.max(0, Math.min(6, options.leadInFrames ?? 3));
  const maxBridgeGap = Math.max(1, options.maxBridgeGap ?? 16);
  const smoothWindow = Math.max(1, Math.min(4, options.smoothWindow ?? 2));
  const { frameWidth, frameHeight } = options;

  // Step 1: Group masks by trackId -> Map<frameIdx, TrackedFaceMask>
  const tracksById = new Map<number, Map<number, TrackedFaceMask>>();
  for (let f = 0; f < totalFrames; f++) {
    const masks = rawTimeline[f];
    for (const mask of masks) {
      let trackMap = tracksById.get(mask.trackId);
      if (!trackMap) {
        trackMap = new Map<number, TrackedFaceMask>();
        tracksById.set(mask.trackId, trackMap);
      }
      trackMap.set(f, mask);
    }
  }

  const outputTimeline: TrackedFaceMask[][] = Array.from({ length: totalFrames }, () => []);

  for (const [, trackMap] of tracksById.entries()) {
    const observedFrames = Array.from(trackMap.keys()).sort((a, b) => a - b);
    if (observedFrames.length === 0) continue;

    // Step 2: Bridge interior gaps cleanly between real anchors
    const filled = new Map<number, TrackedFaceMask>(trackMap);
    for (let i = 0; i < observedFrames.length - 1; i++) {
      const fA = observedFrames[i];
      const fB = observedFrames[i + 1];
      const gap = fB - fA - 1;
      if (gap > 0 && gap <= maxBridgeGap) {
        const mA = trackMap.get(fA)!;
        const mB = trackMap.get(fB)!;
        for (let step = 1; step <= gap; step++) {
          const t = step / (gap + 1);
          const cx = clamp(lerp(mA.cx, mB.cx, t), 0, frameWidth);
          const cy = clamp(lerp(mA.cy, mB.cy, t), 0, frameHeight);
          const rx = lerp(mA.rx, mB.rx, t) * 1.04;
          const ry = lerp(mA.ry, mB.ry, t) * 1.04;
          const angle = lerp(mA.angle, mB.angle, t);
          filled.set(fA + step, {
            trackId: mA.trackId,
            cx,
            cy,
            rx,
            ry,
            angle,
            score: Math.min(mA.score, mB.score),
            opacity: 1,
            isCoasted: true,
            box: rebuildBoxFromEllipse(cx, cy, rx, ry, frameWidth, frameHeight),
          });
        }
      }
    }

    // Step 3: Backward lead-in pre-roll before track entry (eliminates entry-frame leaks)
    const firstFrame = observedFrames[0];
    if (firstFrame > 0 && leadInFrames > 0) {
      const m0 = filled.get(firstFrame)!;
      // Estimate initial velocity from first few frames if available
      const refFrame = observedFrames.find((f) => f > firstFrame && f <= firstFrame + 3);
      let vx = 0;
      let vy = 0;
      if (refFrame !== undefined) {
        const mRef = filled.get(refFrame)!;
        const dt = refFrame - firstFrame;
        vx = clamp((mRef.cx - m0.cx) / dt, -28, 28);
        vy = clamp((mRef.cy - m0.cy) / dt, -28, 28);
      }

      const preCount = Math.min(leadInFrames, firstFrame);
      for (let back = 1; back <= preCount; back++) {
        const targetFrame = firstFrame - back;
        if (filled.has(targetFrame)) continue;
        const cx = clamp(m0.cx - vx * back, 0, frameWidth);
        const cy = clamp(m0.cy - vy * back, 0, frameHeight);
        const pad = 1 + 0.03 * back;
        const rx = m0.rx * pad;
        const ry = m0.ry * pad;
        // Gentle opacity ramp-in so lead-in looks natural while protecting privacy immediately
        const opacity = clamp(1 - (back - 1) * 0.14, 0.72, 1);
        filled.set(targetFrame, {
          trackId: m0.trackId,
          cx,
          cy,
          rx,
          ry,
          angle: m0.angle,
          score: m0.score,
          opacity,
          isCoasted: true,
          box: rebuildBoxFromEllipse(cx, cy, rx, ry, frameWidth, frameHeight),
        });
      }
    }

    // Step 4: Zero-phase centered triangular smoothing over contiguous frames
    const activeFrames = Array.from(filled.keys()).sort((a, b) => a - b);
    for (const f of activeFrames) {
      const center = filled.get(f)!;
      let wSum = 0;
      let cxAcc = 0;
      let cyAcc = 0;
      let rxAcc = 0;
      let ryAcc = 0;
      let angleAcc = 0;

      for (let offset = -smoothWindow; offset <= smoothWindow; offset++) {
        const neighbor = filled.get(f + offset);
        if (!neighbor) continue;
        // Triangular kernel gives maximum weight to center frame & symmetric zero-phase smoothing
        const weight = smoothWindow + 1 - Math.abs(offset);
        wSum += weight;
        cxAcc += neighbor.cx * weight;
        cyAcc += neighbor.cy * weight;
        rxAcc += neighbor.rx * weight;
        ryAcc += neighbor.ry * weight;
        angleAcc += neighbor.angle * weight;
      }

      const cx = clamp(cxAcc / wSum, 0, frameWidth);
      const cy = clamp(cyAcc / wSum, 0, frameHeight);
      const rx = Math.max(center.rx, rxAcc / wSum); // Never shrink mask below current safety radius
      const ry = Math.max(center.ry, ryAcc / wSum);
      const angle = angleAcc / wSum;

      outputTimeline[f].push({
        ...center,
        cx,
        cy,
        rx,
        ry,
        angle,
        box: rebuildBoxFromEllipse(cx, cy, rx, ry, frameWidth, frameHeight),
      });
    }
  }

  return outputTimeline;
}
