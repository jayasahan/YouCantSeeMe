import type { StrengthPreset } from '../constants';
import { computeIoU } from '../detection/yunetDecoder';
import type { BoundingBox, FaceDetection, Point2D, TrackedFaceMask } from '../types';
import { BoxKalmanFilter } from './kalmanFilter';

export interface TrackerFrameResult {
  masks: TrackedFaceMask[];
  newTracksCount: number;
  coastedCount: number;
  lowConfidenceCount: number;
}

const MAX_ROLL_ANGLE_RAD = 0.85;
const EYE_EMA_ALPHA = 0.4;
const COAST_RADIUS_GROWTH_PER_FRAME = 0.03;

interface InternalTrack {
  id: number;
  kalman: BoxKalmanFilter;
  lastBox: BoundingBox;
  rightEye: Point2D;
  leftEye: Point2D;
  score: number;
  missedFrames: number;
  age: number;
  hits: number;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Computes head roll angle in radians from YuNet eye landmarks (rightEye -> leftEye).
 * Since an ellipse is 180°-symmetric, inverted eye ordering is folded into (-pi/2, pi/2]
 * before clamping safely to [-0.85, 0.85] radians.
 */
function computeEyeRollAngle(rightEye: Point2D, leftEye: Point2D): number {
  let dx = leftEye.x - rightEye.x;
  let dy = leftEye.y - rightEye.y;

  if (Math.hypot(dx, dy) < 2) {
    return 0;
  }

  if (dx < 0) {
    dx = -dx;
    dy = -dy;
  }

  const angle = Math.atan2(dy, dx);
  return clamp(angle, -MAX_ROLL_ANGLE_RAD, MAX_ROLL_ANGLE_RAD);
}

/**
 * Converts a single FaceDetection directly into an oriented elliptical TrackedFaceMask
 * for stateless single-frame previews.
 */
export function detectionToMask(
  detection: FaceDetection,
  preset: StrengthPreset,
  trackId: number = 0,
): TrackedFaceMask {
  const width = Math.max(4, detection.box.width);
  const height = Math.max(4, detection.box.height);
  const cx = detection.box.x + width * 0.5;
  const cy = detection.box.y + height * 0.5;
  const rx = Math.max(2, width * 0.5 * preset.paddingX);
  const ry = Math.max(2, height * 0.5 * preset.paddingY);
  const angle = computeEyeRollAngle(detection.landmarks.rightEye, detection.landmarks.leftEye);

  return {
    trackId,
    cx,
    cy,
    rx,
    ry,
    angle,
    score: detection.score,
    opacity: 1,
    isCoasted: false,
    box: {
      x: detection.box.x,
      y: detection.box.y,
      width,
      height,
    },
  };
}

function computeCoastOpacity(missedFrames: number, maxCoastFrames: number): number {
  if (missedFrames <= 0) {
    return 1;
  }
  if (maxCoastFrames <= 1) {
    return 0.65;
  }
  // Smooth fade over the final 2 coast frames while maintaining full opacity earlier
  const fadeStartFrame = maxCoastFrames - 1;
  if (missedFrames < fadeStartFrame) {
    return 1;
  }
  const fadeStep = missedFrames - (maxCoastFrames - 2); // 1 on second-to-last, 2 on last
  return clamp(1 - fadeStep * 0.3, 0.25, 1);
}

function isOutsideFrame(box: BoundingBox, frameWidth: number, frameHeight: number): boolean {
  return (
    box.x + box.width <= 0 ||
    box.y + box.height <= 0 ||
    box.x >= frameWidth ||
    box.y >= frameHeight
  );
}

function clampBoxToFrame(box: BoundingBox, frameWidth: number, frameHeight: number): BoundingBox {
  const x1 = clamp(box.x, 0, frameWidth);
  const y1 = clamp(box.y, 0, frameHeight);
  const x2 = clamp(box.x + box.width, 0, frameWidth);
  const y2 = clamp(box.y + box.height, 0, frameHeight);
  return {
    x: x1,
    y: y1,
    width: Math.max(4, x2 - x1),
    height: Math.max(4, y2 - y1),
  };
}

/**
 * Privacy-first multi-face temporal tracker combining:
 * - Immediate 1-frame track activation (zero unblurred entry frames)
 * - Combined IoU + normalized centroid distance matching
 * - 8-state constant-velocity Kalman filtering
 * - EMA eye-landmark smoothing for stable oriented ellipses
 * - Gentle mask expansion and opacity fade-out during track coasting
 */
export class FaceTracker {
  private readonly preset: StrengthPreset;
  private readonly temporalSmoothing: boolean;
  private tracks: InternalTrack[] = [];
  private nextTrackId = 1;
  private totalUniqueTracks = 0;

  constructor(preset: StrengthPreset, temporalSmoothing: boolean = true) {
    this.preset = preset;
    this.temporalSmoothing = temporalSmoothing;
  }

  reset(): void {
    this.tracks = [];
    this.nextTrackId = 1;
    this.totalUniqueTracks = 0;
  }

  getTotalUniqueTracks(): number {
    return this.totalUniqueTracks;
  }

  update(
    detections: FaceDetection[],
    frameWidth: number,
    frameHeight: number,
    dt: number = 1,
  ): TrackerFrameResult {
    const maxCoastFrames = this.temporalSmoothing ? this.preset.coastFrames : 1;
    const lowConfidenceCeiling = this.preset.scoreThreshold + 0.1;

    // 1. Predict all active tracks forward
    const predictedBoxes: BoundingBox[] = this.tracks.map((track) => {
      if (track.missedFrames > 0) {
        track.kalman.dampVelocity(0.85);
      }
      return track.kalman.predict(dt);
    });

    // 2. Score all candidate (track, detection) pairs using combined IoU + normalized centroid distance
    interface MatchCandidate {
      trackIdx: number;
      detIdx: number;
      score: number;
    }

    const candidates: MatchCandidate[] = [];
    for (let t = 0; t < this.tracks.length; t++) {
      const pBox = predictedBoxes[t];
      const pCx = pBox.x + pBox.width * 0.5;
      const pCy = pBox.y + pBox.height * 0.5;
      const pArea = Math.max(1, pBox.width * pBox.height);

      for (let d = 0; d < detections.length; d++) {
        const dBox = detections[d].box;
        const dCx = dBox.x + dBox.width * 0.5;
        const dCy = dBox.y + dBox.height * 0.5;
        const dArea = Math.max(1, dBox.width * dBox.height);

        const areaRatio = Math.min(pArea, dArea) / Math.max(pArea, dArea);
        if (areaRatio < 0.2) {
          continue;
        }

        const iou = computeIoU(pBox, dBox);
        const refDiag = Math.max(
          1,
          Math.hypot(pBox.width, pBox.height),
          Math.hypot(dBox.width, dBox.height),
        );
        const normDist = Math.hypot(dCx - pCx, dCy - pCy) / refDiag;

        if (iou < 0.12 && normDist > 0.75) {
          continue;
        }

        const distAffinity = Math.max(0, 1 - normDist / 1.5);
        const combinedScore = 0.65 * iou + 0.35 * distAffinity;
        if (combinedScore >= 0.18) {
          candidates.push({ trackIdx: t, detIdx: d, score: combinedScore });
        }
      }
    }

    // Greedy highest-score assignment
    candidates.sort((a, b) => b.score - a.score);
    const matchedTracks = new Set<number>();
    const matchedDetections = new Set<number>();
    const assignments: Array<{ trackIdx: number; detIdx: number }> = [];

    for (const cand of candidates) {
      if (matchedTracks.has(cand.trackIdx) || matchedDetections.has(cand.detIdx)) {
        continue;
      }
      matchedTracks.add(cand.trackIdx);
      matchedDetections.add(cand.detIdx);
      assignments.push({ trackIdx: cand.trackIdx, detIdx: cand.detIdx });
    }

    let newTracksCount = 0;
    let coastedCount = 0;
    let lowConfidenceCount = 0;

    // 3. Update matched tracks
    const eyeAlpha = this.temporalSmoothing ? EYE_EMA_ALPHA : 1.0;
    for (const { trackIdx, detIdx } of assignments) {
      const track = this.tracks[trackIdx];
      const det = detections[detIdx];
      const filteredBox = track.kalman.update(det.box);

      track.lastBox = this.temporalSmoothing ? filteredBox : { ...det.box };
      track.rightEye = {
        x: eyeAlpha * det.landmarks.rightEye.x + (1 - eyeAlpha) * track.rightEye.x,
        y: eyeAlpha * det.landmarks.rightEye.y + (1 - eyeAlpha) * track.rightEye.y,
      };
      track.leftEye = {
        x: eyeAlpha * det.landmarks.leftEye.x + (1 - eyeAlpha) * track.leftEye.x,
        y: eyeAlpha * det.landmarks.leftEye.y + (1 - eyeAlpha) * track.leftEye.y,
      };
      track.score = det.score;
      track.missedFrames = 0;
      track.age += 1;
      track.hits += 1;

      if (det.score < lowConfidenceCeiling) {
        lowConfidenceCount += 1;
      }
    }

    // 4. Coast unmatched active tracks & retire expired or out-of-frame tracks
    const survivingTracks: InternalTrack[] = [];
    for (let t = 0; t < this.tracks.length; t++) {
      const track = this.tracks[t];
      if (matchedTracks.has(t)) {
        survivingTracks.push(track);
        continue;
      }

      track.missedFrames += 1;
      track.age += 1;
      const coastBox = predictedBoxes[t];

      if (
        track.missedFrames > maxCoastFrames ||
        (frameWidth > 0 && frameHeight > 0 && isOutsideFrame(coastBox, frameWidth, frameHeight))
      ) {
        continue;
      }

      track.lastBox = coastBox;
      coastedCount += 1;
      survivingTracks.push(track);
    }

    // 5. Immediately activate all unmatched detections on frame 1 (zero unblurred entry lag)
    for (let d = 0; d < detections.length; d++) {
      if (matchedDetections.has(d)) {
        continue;
      }
      const det = detections[d];
      const id = this.nextTrackId++;
      this.totalUniqueTracks += 1;
      newTracksCount += 1;

      if (det.score < lowConfidenceCeiling) {
        lowConfidenceCount += 1;
      }

      survivingTracks.push({
        id,
        kalman: new BoxKalmanFilter(det.box),
        lastBox: { ...det.box },
        rightEye: { ...det.landmarks.rightEye },
        leftEye: { ...det.landmarks.leftEye },
        score: det.score,
        missedFrames: 0,
        age: 1,
        hits: 1,
      });
    }

    this.tracks = survivingTracks;

    // 6. Emit oriented elliptical masks sorted deterministically by trackId
    const masks: TrackedFaceMask[] = this.tracks
      .map((track) => {
        const box =
          frameWidth > 0 && frameHeight > 0
            ? clampBoxToFrame(track.lastBox, frameWidth, frameHeight)
            : {
                x: track.lastBox.x,
                y: track.lastBox.y,
                width: Math.max(4, track.lastBox.width),
                height: Math.max(4, track.lastBox.height),
              };

        const isCoasted = track.missedFrames > 0;
        const coastExpansion = isCoasted
          ? 1 + COAST_RADIUS_GROWTH_PER_FRAME * track.missedFrames
          : 1;

        const cx = box.x + box.width * 0.5;
        const cy = box.y + box.height * 0.5;
        const rx = Math.max(2, box.width * 0.5 * this.preset.paddingX * coastExpansion);
        const ry = Math.max(2, box.height * 0.5 * this.preset.paddingY * coastExpansion);
        const angle = computeEyeRollAngle(track.rightEye, track.leftEye);
        const opacity = computeCoastOpacity(track.missedFrames, maxCoastFrames);

        return {
          trackId: track.id,
          cx,
          cy,
          rx,
          ry,
          angle,
          score: track.score,
          opacity,
          isCoasted,
          box,
        };
      })
      .sort((a, b) => a.trackId - b.trackId);

    return {
      masks,
      newTracksCount,
      coastedCount,
      lowConfidenceCount,
    };
  }
}
