import { describe, expect, it } from 'vitest';
import type { FaceDetection } from '../types';
import {
  computeIoU,
  computeLetterbox,
  decodeYuNetOutputs,
  nonMaxSuppression,
  rgbaToYunetBgrNchw,
  type YuNetTensorLike,
} from './yunetDecoder';

function createEmptyYuNetOutputs(
  inputWidth: number = 640,
  inputHeight: number = 640,
): Record<string, { data: Float32Array; dims: number[] }> {
  const outputs: Record<string, { data: Float32Array; dims: number[] }> = {};
  for (const stride of [8, 16, 32]) {
    const n = Math.floor(inputWidth / stride) * Math.floor(inputHeight / stride);
    outputs[`cls_${stride}`] = { data: new Float32Array(n), dims: [1, n, 1] };
    outputs[`obj_${stride}`] = { data: new Float32Array(n), dims: [1, n, 1] };
    outputs[`bbox_${stride}`] = { data: new Float32Array(n * 4), dims: [1, n, 4] };
    outputs[`kps_${stride}`] = { data: new Float32Array(n * 10), dims: [1, n, 10] };
  }
  return outputs;
}

function injectFaceAnchor(
  outputs: Record<string, { data: Float32Array; dims: number[] }>,
  params: {
    stride: 8 | 16 | 32;
    inputWidth?: number;
    col: number;
    row: number;
    cls: number;
    obj: number;
    cxIn: number;
    cyIn: number;
    wIn: number;
    hIn: number;
    landmarksIn: Array<[number, number]>;
  },
): void {
  const { stride, col, row, cls, obj, cxIn, cyIn, wIn, hIn, landmarksIn } = params;
  const cols = Math.floor((params.inputWidth ?? 640) / stride);
  const idx = row * cols + col;

  outputs[`cls_${stride}`].data[idx] = cls;
  outputs[`obj_${stride}`].data[idx] = obj;

  const bIdx = idx * 4;
  outputs[`bbox_${stride}`].data[bIdx] = cxIn / stride - col;
  outputs[`bbox_${stride}`].data[bIdx + 1] = cyIn / stride - row;
  outputs[`bbox_${stride}`].data[bIdx + 2] = Math.log(wIn / stride);
  outputs[`bbox_${stride}`].data[bIdx + 3] = Math.log(hIn / stride);

  const kIdx = idx * 10;
  for (let k = 0; k < 5; k++) {
    const [lx, ly] = landmarksIn[k];
    outputs[`kps_${stride}`].data[kIdx + k * 2] = lx / stride - col;
    outputs[`kps_${stride}`].data[kIdx + k * 2 + 1] = ly / stride - row;
  }
}

describe('computeLetterbox', () => {
  it('computes centered vertical padding for 16:9 landscape input', () => {
    const t = computeLetterbox(1920, 1080, 640, 640);
    expect(t.scale).toBeCloseTo(640 / 1920, 6);
    expect(t.padX).toBeCloseTo(0, 6);
    expect(t.padY).toBeCloseTo(140, 6);
    expect(t.srcWidth).toBe(1920);
    expect(t.srcHeight).toBe(1080);
  });

  it('computes centered horizontal padding for 9:16 portrait input', () => {
    const t = computeLetterbox(1080, 1920, 640, 640);
    expect(t.scale).toBeCloseTo(640 / 1920, 6);
    expect(t.padX).toBeCloseTo(140, 6);
    expect(t.padY).toBeCloseTo(0, 6);
  });

  it('computes identity transform for matching square dimensions', () => {
    const t = computeLetterbox(640, 640, 640, 640);
    expect(t.scale).toBe(1);
    expect(t.padX).toBe(0);
    expect(t.padY).toBe(0);
  });

  it('throws on invalid non-positive dimensions', () => {
    expect(() => computeLetterbox(0, 1080, 640, 640)).toThrow();
    expect(() => computeLetterbox(1920, -10, 640, 640)).toThrow();
  });
});

describe('rgbaToYunetBgrNchw', () => {
  it('converts RGBA pixels to BGR NCHW in raw [0, 255] range without /255 normalization', () => {
    // 2x2 image:
    // px0: R=10,  G=20,  B=30,  A=255
    // px1: R=100, G=150, B=200, A=255
    // px2: R=255, G=0,   B=128, A=128
    // px3: R=1,   G=2,   B=3,   A=0
    const rgba = new Uint8ClampedArray([
      10, 20, 30, 255,
      100, 150, 200, 255,
      255, 0, 128, 128,
      1, 2, 3, 0,
    ]);

    const out = rgbaToYunetBgrNchw(rgba, 2, 2);
    expect(out.length).toBe(12);

    // Plane 0 = B
    expect(Array.from(out.slice(0, 4))).toEqual([30, 200, 128, 3]);
    // Plane 1 = G
    expect(Array.from(out.slice(4, 8))).toEqual([20, 150, 0, 2]);
    // Plane 2 = R
    expect(Array.from(out.slice(8, 12))).toEqual([10, 100, 255, 1]);
  });

  it('reuses provided outBuffer in-place when length matches', () => {
    const rgba = new Uint8ClampedArray([50, 60, 70, 255, 80, 90, 100, 255]);
    const preallocated = new Float32Array(6);
    const result = rgbaToYunetBgrNchw(rgba, 2, 1, preallocated);

    expect(result).toBe(preallocated);
    expect(Array.from(result)).toEqual([70, 100, 60, 90, 50, 80]);
  });

  it('throws if RGBA input is shorter than width * height * 4', () => {
    expect(() => rgbaToYunetBgrNchw(new Uint8ClampedArray(4), 2, 2)).toThrow();
  });
});

describe('computeIoU and nonMaxSuppression', () => {
  it('computes exact IoU for identical, partial, and disjoint boxes', () => {
    const a = { x: 100, y: 100, width: 100, height: 100 };
    const same = { x: 100, y: 100, width: 100, height: 100 };
    const half = { x: 150, y: 100, width: 100, height: 100 };
    const disjoint = { x: 300, y: 300, width: 50, height: 50 };

    expect(computeIoU(a, same)).toBeCloseTo(1, 6);
    // Intersection = 50*100 = 5000; Union = 10000 + 10000 - 5000 = 15000
    expect(computeIoU(a, half)).toBeCloseTo(1 / 3, 6);
    expect(computeIoU(a, disjoint)).toBe(0);
  });

  it('suppresses overlapping lower-score boxes while preserving separate faces', () => {
    const dummyLm = {
      rightEye: { x: 0, y: 0 },
      leftEye: { x: 0, y: 0 },
      nose: { x: 0, y: 0 },
      rightMouth: { x: 0, y: 0 },
      leftMouth: { x: 0, y: 0 },
    };

    const dets: FaceDetection[] = [
      { box: { x: 100, y: 100, width: 80, height: 80 }, score: 0.75, landmarks: dummyLm },
      { box: { x: 104, y: 102, width: 80, height: 80 }, score: 0.92, landmarks: dummyLm },
      { box: { x: 400, y: 200, width: 90, height: 90 }, score: 0.85, landmarks: dummyLm },
    ];

    const kept = nonMaxSuppression(dets, 0.3);
    expect(kept).toHaveLength(2);
    expect(kept[0].score).toBe(0.92);
    expect(kept[1].score).toBe(0.85);
  });
});

describe('decodeYuNetOutputs', () => {
  it('decodes faces across strides 8, 16, and 32 with accurate un-letterboxing and landmarks', () => {
    const transform = computeLetterbox(1920, 1080, 640, 640);
    const outputs = createEmptyYuNetOutputs(640, 640);

    // Face 1 on stride 8 (small face): source center (300, 270), size 90x120
    // In 640x640 letterboxed space (scale = 1/3, padX = 0, padY = 140):
    // cxIn = 100, cyIn = 230, wIn = 30, hIn = 40
    injectFaceAnchor(outputs, {
      stride: 8,
      col: 12,
      row: 28,
      cls: 0.81,
      obj: 1.0,
      cxIn: 100,
      cyIn: 230,
      wIn: 30,
      hIn: 40,
      landmarksIn: [
        [92, 222], // rightEye -> (276, 246)
        [108, 222], // leftEye -> (324, 246)
        [100, 231], // nose -> (300, 273)
        [94, 241], // rightMouth -> (282, 303)
        [106, 241], // leftMouth -> (318, 303)
      ],
    });

    // Face 2 on stride 16 (medium face): source center (960, 540), size 180x210
    // In 640x640 space: cxIn = 320, cyIn = 320, wIn = 60, hIn = 70
    injectFaceAnchor(outputs, {
      stride: 16,
      col: 20,
      row: 20,
      cls: 0.64,
      obj: 1.0,
      cxIn: 320,
      cyIn: 320,
      wIn: 60,
      hIn: 70,
      landmarksIn: [
        [305, 308],
        [335, 308],
        [320, 322],
        [308, 336],
        [332, 336],
      ],
    });

    // Face 3 on stride 32 (large face): source center (1560, 720), size 300x360
    // In 640x640 space: cxIn = 520, cyIn = 380, wIn = 100, hIn = 120
    injectFaceAnchor(outputs, {
      stride: 32,
      col: 16,
      row: 11,
      cls: 0.49,
      obj: 1.0,
      cxIn: 520,
      cyIn: 380,
      wIn: 100,
      hIn: 120,
      landmarksIn: [
        [495, 360],
        [545, 360],
        [520, 385],
        [500, 410],
        [540, 410],
      ],
    });

    // Duplicate overlapping detection near Face 2 with lower score (should be suppressed by NMS)
    injectFaceAnchor(outputs, {
      stride: 16,
      col: 19,
      row: 20,
      cls: 0.4,
      obj: 0.9,
      cxIn: 322,
      cyIn: 321,
      wIn: 60,
      hIn: 70,
      landmarksIn: [
        [307, 309],
        [337, 309],
        [322, 323],
        [310, 337],
        [334, 337],
      ],
    });

    // Low-score false positive below threshold (sqrt(0.25 * 0.25) = 0.25 < 0.55)
    injectFaceAnchor(outputs, {
      stride: 8,
      col: 5,
      row: 20,
      cls: 0.25,
      obj: 0.25,
      cxIn: 40,
      cyIn: 160,
      wIn: 24,
      hIn: 24,
      landmarksIn: [
        [35, 155],
        [45, 155],
        [40, 160],
        [36, 166],
        [44, 166],
      ],
    });

    const detections = decodeYuNetOutputs(
      outputs as Record<string, YuNetTensorLike>,
      transform,
      0.55,
      0.3,
    );

    expect(detections).toHaveLength(3);

    // Sorted descending by score: 0.9 (stride 8), 0.8 (stride 16), 0.7 (stride 32)
    expect(detections[0].score).toBeCloseTo(0.9, 5);
    expect(detections[0].box.x).toBeCloseTo(255, 2);
    expect(detections[0].box.y).toBeCloseTo(210, 2);
    expect(detections[0].box.width).toBeCloseTo(90, 2);
    expect(detections[0].box.height).toBeCloseTo(120, 2);
    expect(detections[0].landmarks.rightEye.x).toBeCloseTo(276, 2);
    expect(detections[0].landmarks.rightEye.y).toBeCloseTo(246, 2);
    expect(detections[0].landmarks.leftEye.x).toBeCloseTo(324, 2);
    expect(detections[0].landmarks.nose.x).toBeCloseTo(300, 2);
    expect(detections[0].landmarks.nose.y).toBeCloseTo(273, 2);

    expect(detections[1].score).toBeCloseTo(0.8, 5);
    expect(detections[1].box.x).toBeCloseTo(870, 2);
    expect(detections[1].box.y).toBeCloseTo(435, 2);
    expect(detections[1].box.width).toBeCloseTo(180, 2);
    expect(detections[1].box.height).toBeCloseTo(210, 2);

    expect(detections[2].score).toBeCloseTo(0.7, 5);
    expect(detections[2].box.x).toBeCloseTo(1410, 2);
    expect(detections[2].box.y).toBeCloseTo(540, 2);
    expect(detections[2].box.width).toBeCloseTo(300, 2);
    expect(detections[2].box.height).toBeCloseTo(360, 2);
  });

  it('clamps out-of-bounds boxes and landmarks cleanly to [0..srcWidth, 0..srcHeight]', () => {
    const transform = computeLetterbox(1280, 720, 640, 640);
    const outputs = createEmptyYuNetOutputs(640, 640);

    // Box overhanging top-left boundary into letterbox padding
    injectFaceAnchor(outputs, {
      stride: 16,
      col: 0,
      row: 9,
      cls: 0.9,
      obj: 0.9,
      cxIn: 10,
      cyIn: 145, // padY = 140
      wIn: 60,
      hIn: 60,
      landmarksIn: [
        [-5, 130],
        [20, 145],
        [10, 150],
        [0, 160],
        [20, 160],
      ],
    });

    const detections = decodeYuNetOutputs(
      outputs as Record<string, YuNetTensorLike>,
      transform,
      0.5,
    );

    expect(detections).toHaveLength(1);
    expect(detections[0].box.x).toBe(0);
    expect(detections[0].box.y).toBe(0);
    expect(detections[0].box.x + detections[0].box.width).toBeLessThanOrEqual(1280);
    expect(detections[0].box.y + detections[0].box.height).toBeLessThanOrEqual(720);
    expect(detections[0].landmarks.rightEye.x).toBe(0);
    expect(detections[0].landmarks.rightEye.y).toBe(0);
  });
});
