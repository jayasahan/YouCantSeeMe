import { YUNET_CONFIG } from '../constants';
import type { FaceDetection } from '../types';
import { nonMaxSuppression } from './yunetDecoder';

export interface DetectionTile {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Generates a 2×2 grid of overlapping tiles covering the entire source frame.
 * Overlap across the horizontal and vertical midlines ensures faces straddling
 * tile seams are fully contained inside at least one tile.
 */
export function computeOverlapTiles(
  srcWidth: number,
  srcHeight: number,
  overlapRatio = 0.14,
): DetectionTile[] {
  const safeW = Math.max(2, Math.round(srcWidth));
  const safeH = Math.max(2, Math.round(srcHeight));
  const clampedOverlap = Math.max(0.04, Math.min(0.35, overlapRatio));

  const tileW = Math.min(safeW, Math.ceil(safeW * (0.5 + clampedOverlap / 2)));
  const tileH = Math.min(safeH, Math.ceil(safeH * (0.5 + clampedOverlap / 2)));

  const rightX = Math.max(0, safeW - tileW);
  const bottomY = Math.max(0, safeH - tileH);

  return [
    { x: 0, y: 0, width: tileW, height: tileH },
    { x: rightX, y: 0, width: tileW, height: tileH },
    { x: 0, y: bottomY, width: tileW, height: tileH },
    { x: rightX, y: bottomY, width: tileW, height: tileH },
  ];
}

/**
 * Translates detections produced inside a local tile crop back into full-frame coordinates.
 */
export function translateTileDetections(
  detections: readonly FaceDetection[],
  tile: DetectionTile,
): FaceDetection[] {
  return detections.map((det) => ({
    score: det.score,
    box: {
      x: det.box.x + tile.x,
      y: det.box.y + tile.y,
      width: det.box.width,
      height: det.box.height,
    },
    landmarks: {
      rightEye: { x: det.landmarks.rightEye.x + tile.x, y: det.landmarks.rightEye.y + tile.y },
      leftEye: { x: det.landmarks.leftEye.x + tile.x, y: det.landmarks.leftEye.y + tile.y },
      nose: { x: det.landmarks.nose.x + tile.x, y: det.landmarks.nose.y + tile.y },
      rightMouth: {
        x: det.landmarks.rightMouth.x + tile.x,
        y: det.landmarks.rightMouth.y + tile.y,
      },
      leftMouth: { x: det.landmarks.leftMouth.x + tile.x, y: det.landmarks.leftMouth.y + tile.y },
    },
  }));
}

/**
 * Merges full-frame detections with translated 2×2 tile detections and deduplicates
 * overlapping faces via unified Non-Maximum Suppression.
 */
export function mergeTiledDetections(
  fullFrameDetections: readonly FaceDetection[],
  tileDetectionsList: readonly { tile: DetectionTile; detections: readonly FaceDetection[] }[],
  nmsIouThreshold: number = YUNET_CONFIG.nmsIouThreshold,
): FaceDetection[] {
  const combined: FaceDetection[] = [...fullFrameDetections];
  for (const entry of tileDetectionsList) {
    if (entry.detections.length > 0) {
      combined.push(...translateTileDetections(entry.detections, entry.tile));
    }
  }
  return nonMaxSuppression(combined, nmsIouThreshold);
}
