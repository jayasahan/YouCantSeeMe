import { describe, expect, it } from 'vitest';
import { PRIVACY_PRESETS } from '../constants';
import type { FaceDetection } from '../types';
import { detectionToMask, FaceTracker } from './faceTracker';
import { BoxKalmanFilter } from './kalmanFilter';

function makeDetection(
  x: number,
  y: number,
  width: number,
  height: number,
  options?: {
    score?: number;
    eyeTiltRad?: number;
  },
): FaceDetection {
  const score = options?.score ?? 0.9;
  const tilt = options?.eyeTiltRad ?? 0;
  const cx = x + width * 0.5;
  const eyeY = y + height * 0.35;
  const halfEyeSpan = width * 0.22;
  const dx = Math.cos(tilt) * halfEyeSpan;
  const dy = Math.sin(tilt) * halfEyeSpan;

  return {
    box: { x, y, width, height },
    score,
    landmarks: {
      rightEye: { x: cx - dx, y: eyeY - dy },
      leftEye: { x: cx + dx, y: eyeY + dy },
      nose: { x: cx, y: y + height * 0.55 },
      rightMouth: { x: cx - width * 0.16, y: y + height * 0.76 },
      leftMouth: { x: cx + width * 0.16, y: y + height * 0.76 },
    },
  };
}

describe('BoxKalmanFilter', () => {
  it('learns constant velocity and predicts forward smoothly', () => {
    const kf = new BoxKalmanFilter({ x: 100, y: 200, width: 80, height: 100 });

    // Move right by +10 px/frame for 12 frames
    for (let f = 1; f <= 12; f++) {
      kf.predict(1);
      kf.update({ x: 100 + f * 10, y: 200, width: 80, height: 100 });
    }

    const state = kf.getState();
    // Learned vx should be close to +10 px/frame
    expect(state[4]).toBeGreaterThan(7.5);
    expect(state[4]).toBeLessThan(12.5);

    const beforeCoast = kf.getBox();
    const predicted = kf.predict(1);
    expect(predicted.x).toBeGreaterThan(beforeCoast.x + 7);
    expect(predicted.width).toBeCloseTo(80, 0);
    expect(predicted.height).toBeCloseTo(100, 0);
  });

  it('reduces jitter variance on noisy stationary detections', () => {
    const trueX = 300;
    const noiseOffsets = [6, -6, 5, -5, 7, -7, 4, -4, 6, -6, 5, -5, 6, -6];
    const kf = new BoxKalmanFilter({ x: trueX, y: 150, width: 100, height: 120 });

    let rawSqErr = 0;
    let filteredSqErr = 0;

    for (const offset of noiseOffsets) {
      kf.predict(1);
      const filtered = kf.update({ x: trueX + offset, y: 150, width: 100, height: 120 });
      rawSqErr += offset * offset;
      filteredSqErr += (filtered.x - trueX) ** 2;
    }

    expect(filteredSqErr).toBeLessThan(rawSqErr * 0.55);
  });

  it('maintains strictly positive width and height under rapid shrinking', () => {
    const kf = new BoxKalmanFilter({ x: 100, y: 100, width: 40, height: 40 });
    for (let i = 0; i < 10; i++) {
      kf.predict(1);
      kf.update({ x: 100, y: 100, width: 4, height: 4 });
    }
    for (let i = 0; i < 15; i++) {
      const box = kf.predict(1);
      expect(box.width).toBeGreaterThanOrEqual(4);
      expect(box.height).toBeGreaterThanOrEqual(4);
      expect(Number.isFinite(box.x)).toBe(true);
      expect(Number.isFinite(box.y)).toBe(true);
    }
  });
});

describe('FaceTracker', () => {
  const FRAME_W = 1280;
  const FRAME_H = 720;

  it('activates new detections immediately on frame 1 with zero unblurred entry lag', () => {
    const preset = PRIVACY_PRESETS.balanced;
    const tracker = new FaceTracker(preset, true);

    const det = makeDetection(400, 200, 120, 150, { score: 0.91 });
    const res = tracker.update([det], FRAME_W, FRAME_H);

    expect(res.masks).toHaveLength(1);
    expect(res.newTracksCount).toBe(1);
    expect(res.coastedCount).toBe(0);
    expect(tracker.getTotalUniqueTracks()).toBe(1);

    const mask = res.masks[0];
    expect(mask.trackId).toBe(1);
    expect(mask.isCoasted).toBe(false);
    expect(mask.opacity).toBe(1);
    expect(mask.cx).toBeCloseTo(460, 2);
    expect(mask.cy).toBeCloseTo(275, 2);
    expect(mask.rx).toBeCloseTo(60 * preset.paddingX, 2);
    expect(mask.ry).toBeCloseTo(75 * preset.paddingY, 2);
  });

  it('maintains stable track IDs for multiple moving faces', () => {
    const tracker = new FaceTracker(PRIVACY_PRESETS.balanced, true);

    // Frame 1: two well-separated faces
    const frame1 = tracker.update(
      [
        makeDetection(180, 200, 100, 120),
        makeDetection(820, 240, 110, 130),
      ],
      FRAME_W,
      FRAME_H,
    );

    expect(frame1.masks).toHaveLength(2);
    const idLeft = frame1.masks[0].trackId;
    const idRight = frame1.masks[1].trackId;
    expect(idLeft).not.toBe(idRight);

    // Frames 2..10: both faces move smoothly; reverse detection order to verify association
    for (let f = 2; f <= 10; f++) {
      const detLeft = makeDetection(180 + f * 8, 200 + f * 2, 100, 120);
      const detRight = makeDetection(820 - f * 6, 240 - f * 1, 110, 130);
      const dets = f % 2 === 0 ? [detRight, detLeft] : [detLeft, detRight];
      const res = tracker.update(dets, FRAME_W, FRAME_H);

      expect(res.masks).toHaveLength(2);
      expect(res.newTracksCount).toBe(0);
      expect(res.coastedCount).toBe(0);

      const leftMask = res.masks.find((m) => m.trackId === idLeft);
      const rightMask = res.masks.find((m) => m.trackId === idRight);
      expect(leftMask).toBeDefined();
      expect(rightMask).toBeDefined();
      expect(leftMask!.cx).toBeLessThan(rightMask!.cx);
    }

    expect(tracker.getTotalUniqueTracks()).toBe(2);
  });

  it('smooths noisy detections with Kalman filtering when temporalSmoothing is enabled', () => {
    const tracker = new FaceTracker(PRIVACY_PRESETS.balanced, true);
    const trueX = 500;
    const jitter = [8, -8, 7, -7, 9, -9, 6, -6, 8, -8];

    // Seed frame
    tracker.update([makeDetection(trueX, 200, 100, 120)], FRAME_W, FRAME_H);

    let rawVar = 0;
    let trackedVar = 0;
    for (const j of jitter) {
      const res = tracker.update([makeDetection(trueX + j, 200, 100, 120)], FRAME_W, FRAME_H);
      rawVar += j * j;
      trackedVar += (res.masks[0].cx - (trueX + 50)) ** 2;
    }

    expect(trackedVar).toBeLessThan(rawVar * 0.6);
  });

  it('coasts through a 5-frame dropout with gentle expansion, final 2-frame fade, and clean retirement', () => {
    // Subtle preset has coastFrames = 5
    const preset = PRIVACY_PRESETS.subtle;
    const tracker = new FaceTracker(preset, true);

    const f1 = tracker.update([makeDetection(500, 220, 100, 120)], FRAME_W, FRAME_H);
    expect(f1.masks).toHaveLength(1);
    const baseRx = f1.masks[0].rx;
    const baseRy = f1.masks[0].ry;
    const trackId = f1.masks[0].trackId;

    const coastMasks = [];
    for (let missed = 1; missed <= preset.coastFrames; missed++) {
      const res = tracker.update([], FRAME_W, FRAME_H);
      expect(res.masks).toHaveLength(1);
      expect(res.coastedCount).toBe(1);

      const m = res.masks[0];
      expect(m.trackId).toBe(trackId);
      expect(m.isCoasted).toBe(true);
      // Verify gentle expansion (1 + 0.03 * missedFrames)
      expect(m.rx).toBeCloseTo(baseRx * (1 + 0.03 * missed), 1);
      expect(m.ry).toBeCloseTo(baseRy * (1 + 0.03 * missed), 1);
      coastMasks.push(m);
    }

    // Early coast frames maintain full opacity; final 2 coast frames fade smoothly
    expect(coastMasks[0].opacity).toBe(1);
    expect(coastMasks[1].opacity).toBe(1);
    expect(coastMasks[2].opacity).toBe(1);
    expect(coastMasks[3].opacity).toBeLessThan(1);
    expect(coastMasks[3].opacity).toBeGreaterThan(coastMasks[4].opacity);
    expect(coastMasks[4].opacity).toBeGreaterThan(0);

    // Frame after max coastFrames retires the track cleanly
    const retired = tracker.update([], FRAME_W, FRAME_H);
    expect(retired.masks).toHaveLength(0);
    expect(retired.coastedCount).toBe(0);
  });

  it('re-associates a face that reappears during coasting without creating a duplicate track ID', () => {
    const tracker = new FaceTracker(PRIVACY_PRESETS.balanced, true);

    const f1 = tracker.update([makeDetection(400, 200, 100, 120)], FRAME_W, FRAME_H);
    const id = f1.masks[0].trackId;

    // Drop out for 3 frames
    tracker.update([], FRAME_W, FRAME_H);
    tracker.update([], FRAME_W, FRAME_H);
    const coasted = tracker.update([], FRAME_W, FRAME_H);
    expect(coasted.masks[0].isCoasted).toBe(true);

    // Reappear nearby
    const recovered = tracker.update([makeDetection(408, 202, 100, 120)], FRAME_W, FRAME_H);
    expect(recovered.masks).toHaveLength(1);
    expect(recovered.masks[0].trackId).toBe(id);
    expect(recovered.masks[0].isCoasted).toBe(false);
    expect(recovered.masks[0].opacity).toBe(1);
    expect(tracker.getTotalUniqueTracks()).toBe(1);
  });

  it('coasts only 1 frame when temporalSmoothing is disabled', () => {
    const tracker = new FaceTracker(PRIVACY_PRESETS.strict, false);
    tracker.update([makeDetection(300, 200, 100, 120)], FRAME_W, FRAME_H);

    const c1 = tracker.update([], FRAME_W, FRAME_H);
    expect(c1.masks).toHaveLength(1);
    expect(c1.masks[0].isCoasted).toBe(true);

    const c2 = tracker.update([], FRAME_W, FRAME_H);
    expect(c2.masks).toHaveLength(0);
  });

  it('computes eye-landmark roll angle accurately and clamps extreme tilts to [-0.85, 0.85] rad', () => {
    const preset = PRIVACY_PRESETS.balanced;
    const tracker = new FaceTracker(preset, true);

    // Tilted +0.35 rad clockwise
    const tiltedDet = makeDetection(400, 200, 120, 140, { eyeTiltRad: 0.35 });
    const res = tracker.update([tiltedDet], FRAME_W, FRAME_H);
    expect(res.masks[0].angle).toBeCloseTo(0.35, 3);

    // Extreme tilt (+1.3 rad) via stateless helper must clamp to +0.85 rad
    const extremePos = makeDetection(400, 200, 120, 140, { eyeTiltRad: 1.3 });
    expect(detectionToMask(extremePos, preset).angle).toBeCloseTo(0.85, 5);

    // Extreme negative tilt (-1.3 rad) must clamp to -0.85 rad
    const extremeNeg = makeDetection(400, 200, 120, 140, { eyeTiltRad: -1.3 });
    expect(detectionToMask(extremeNeg, preset).angle).toBeCloseTo(-0.85, 5);
  });

  it('resets state and track ID sequence cleanly on reset()', () => {
    const tracker = new FaceTracker(PRIVACY_PRESETS.balanced, true);
    tracker.update([makeDetection(100, 100, 80, 100)], FRAME_W, FRAME_H);
    expect(tracker.getTotalUniqueTracks()).toBe(1);

    tracker.reset();
    expect(tracker.getTotalUniqueTracks()).toBe(0);

    const res = tracker.update([makeDetection(200, 200, 80, 100)], FRAME_W, FRAME_H);
    expect(res.masks[0].trackId).toBe(1);
    expect(tracker.getTotalUniqueTracks()).toBe(1);
  });
});
