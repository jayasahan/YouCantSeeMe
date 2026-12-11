import { describe, expect, it } from 'vitest';
import type { TrackedFaceMask } from '../types';
import { smoothTrackTimeline } from './bidirectionalSmoother';

function makeMask(
  trackId: number,
  cx: number,
  cy: number,
  rx = 40,
  ry = 52,
): TrackedFaceMask {
  return {
    trackId,
    cx,
    cy,
    rx,
    ry,
    angle: 0,
    score: 0.9,
    opacity: 1,
    isCoasted: false,
    box: { x: cx - rx, y: cy - ry, width: rx * 2, height: ry * 2 },
  };
}

describe('smoothTrackTimeline (Two-Pass Bidirectional Tracking)', () => {
  it('projects backward lead-in frames before a track first enters the shot', () => {
    const raw: TrackedFaceMask[][] = [
      [], // 0
      [], // 1
      [], // 2
      [], // 3
      [makeMask(1, 200, 150)], // 4 (entry frame)
      [makeMask(1, 210, 150)], // 5 (+10 px/frame velocity)
      [makeMask(1, 220, 150)], // 6
    ];

    const smoothed = smoothTrackTimeline(raw, {
      leadInFrames: 3,
      maxBridgeGap: 10,
      frameWidth: 1280,
      frameHeight: 720,
    });

    // Frame 0 stays empty; frames 1, 2, 3 gain backward lead-in masks projecting leftwards
    expect(smoothed[0]).toHaveLength(0);
    expect(smoothed[1]).toHaveLength(1);
    expect(smoothed[2]).toHaveLength(1);
    expect(smoothed[3]).toHaveLength(1);
    expect(smoothed[3][0].isCoasted).toBe(true);
    expect(smoothed[1][0].cx).toBeLessThan(smoothed[3][0].cx);
    expect(smoothed[3][0].cx).toBeLessThan(smoothed[4][0].cx);
  });

  it('bridges interior gaps via exact linear interpolation between before and after anchors', () => {
    const raw: TrackedFaceMask[][] = [
      [makeMask(7, 100, 200)], // 0
      [], // 1 (gap)
      [], // 2 (gap)
      [], // 3 (gap)
      [makeMask(7, 140, 200)], // 4
    ];

    const smoothed = smoothTrackTimeline(raw, {
      leadInFrames: 0,
      maxBridgeGap: 8,
      frameWidth: 1280,
      frameHeight: 720,
    });

    expect(smoothed[1]).toHaveLength(1);
    expect(smoothed[2]).toHaveLength(1);
    expect(smoothed[3]).toHaveLength(1);
    expect(smoothed[2][0].cx).toBeCloseTo(120, 0);
    expect(smoothed[2][0].isCoasted).toBe(true);
  });

  it('applies zero-phase smoothing that dampens single-frame jitter without lag', () => {
    const raw: TrackedFaceMask[][] = [
      [makeMask(2, 300, 200)],
      [makeMask(2, 300, 200)],
      [makeMask(2, 330, 200)], // +30px noisy spike
      [makeMask(2, 300, 200)],
      [makeMask(2, 300, 200)],
    ];

    const smoothed = smoothTrackTimeline(raw, {
      leadInFrames: 0,
      smoothWindow: 2,
      frameWidth: 1280,
      frameHeight: 720,
    });

    // Spike at frame 2 should be significantly attenuated by symmetric neighbors
    expect(smoothed[2][0].cx).toBeLessThan(315);
    expect(smoothed[2][0].cx).toBeGreaterThan(300);
  });
});
