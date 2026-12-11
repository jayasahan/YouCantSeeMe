import { describe, expect, it } from 'vitest';
import type { FaceDetection } from '../types';
import {
  computeOverlapTiles,
  mergeTiledDetections,
  translateTileDetections,
} from './tiledDetector';

function makeDetection(x: number, y: number, w: number, h: number, score = 0.85): FaceDetection {
  return {
    score,
    box: { x, y, width: w, height: h },
    landmarks: {
      rightEye: { x: x + w * 0.3, y: y + h * 0.35 },
      leftEye: { x: x + w * 0.7, y: y + h * 0.35 },
      nose: { x: x + w * 0.5, y: y + h * 0.55 },
      rightMouth: { x: x + w * 0.35, y: y + h * 0.75 },
      leftMouth: { x: x + w * 0.65, y: y + h * 0.75 },
    },
  };
}

describe('computeOverlapTiles', () => {
  it('generates 4 overlapping tiles covering full frame bounds', () => {
    const tiles = computeOverlapTiles(1920, 1080, 0.14);
    expect(tiles).toHaveLength(4);

    // Top-left starts at origin; bottom-right ends at exact frame boundary
    expect(tiles[0].x).toBe(0);
    expect(tiles[0].y).toBe(0);
    expect(tiles[3].x + tiles[3].width).toBe(1920);
    expect(tiles[3].y + tiles[3].height).toBe(1080);

    // Horizontal and vertical seams have positive overlap
    expect(tiles[0].width).toBeGreaterThan(1920 / 2);
    expect(tiles[0].height).toBeGreaterThan(1080 / 2);
    expect(tiles[0].x + tiles[0].width).toBeGreaterThan(tiles[1].x);
    expect(tiles[0].y + tiles[0].height).toBeGreaterThan(tiles[2].y);
  });
});

describe('translateTileDetections & mergeTiledDetections', () => {
  it('translates local tile coordinates and landmarks into full-frame space', () => {
    const tile = { x: 820, y: 460, width: 1100, height: 620 };
    const local = [makeDetection(100, 50, 40, 50, 0.78)];
    const translated = translateTileDetections(local, tile);

    expect(translated[0].box).toEqual({ x: 920, y: 510, width: 40, height: 50 });
    expect(translated[0].landmarks.nose.x).toBeCloseTo(940, 5);
    expect(translated[0].landmarks.nose.y).toBeCloseTo(537.5, 5);
  });

  it('merges full-frame and distant tile detections while deduplicating overlaps via NMS', () => {
    const fullFrame = [makeDetection(400, 200, 120, 150, 0.92)];
    const tile0 = { x: 0, y: 0, width: 1100, height: 620 };
    const tile1 = { x: 820, y: 0, width: 1100, height: 620 };

    const merged = mergeTiledDetections(fullFrame, [
      {
        tile: tile0,
        detections: [
          // Duplicate of the large foreground face (should be suppressed by higher-score fullFrame)
          makeDetection(402, 198, 118, 152, 0.88),
          // Distant small face missed by full-frame pass
          makeDetection(80, 310, 24, 30, 0.72),
        ],
      },
      {
        tile: tile1,
        detections: [
          // Another distant face on the right side
          makeDetection(700, 280, 28, 34, 0.75),
        ],
      },
    ]);

    expect(merged).toHaveLength(3);
    expect(merged[0].score).toBe(0.92);
    expect(merged.some((d) => Math.abs(d.box.x - 80) < 1)).toBe(true);
    expect(merged.some((d) => Math.abs(d.box.x - 1520) < 1)).toBe(true);
  });
});
