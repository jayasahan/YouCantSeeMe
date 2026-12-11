import { YUNET_CONFIG } from '../constants';
import type { BoundingBox, FaceDetection, FaceLandmarks, Point2D } from '../types';

export interface LetterboxTransform {
  scale: number;
  padX: number;
  padY: number;
  inputWidth: number;
  inputHeight: number;
  srcWidth: number;
  srcHeight: number;
}

export interface YuNetTensorLike {
  data: Float32Array | ArrayLike<number>;
  dims: readonly number[];
}

const YUNET_STRIDES = [8, 16, 32] as const;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clamp01(value: number): number {
  if (value <= 0 || Number.isNaN(value)) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Computes aspect-preserving centered letterbox parameters from source frame dimensions
 * into the target YuNet input tensor dimensions.
 */
export function computeLetterbox(
  srcWidth: number,
  srcHeight: number,
  inputWidth: number,
  inputHeight: number,
): LetterboxTransform {
  if (srcWidth <= 0 || srcHeight <= 0 || inputWidth <= 0 || inputHeight <= 0) {
    throw new Error(
      `Invalid letterbox dimensions: src=${srcWidth}x${srcHeight}, input=${inputWidth}x${inputHeight}`,
    );
  }

  const scale = Math.min(inputWidth / srcWidth, inputHeight / srcHeight);
  const scaledWidth = srcWidth * scale;
  const scaledHeight = srcHeight * scale;
  const padX = (inputWidth - scaledWidth) * 0.5;
  const padY = (inputHeight - scaledHeight) * 0.5;

  return {
    scale,
    padX,
    padY,
    inputWidth,
    inputHeight,
    srcWidth,
    srcHeight,
  };
}

/**
 * Converts RGBA ImageData pixels into YuNet's required NCHW BGR Float32 layout
 * in raw [0, 255] pixel range (NO /255 normalization, NO mean/std subtraction).
 */
export function rgbaToYunetBgrNchw(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  outBuffer?: Float32Array,
): Float32Array {
  const planeSize = width * height;
  const requiredRgbaLength = planeSize * 4;
  if (rgba.length < requiredRgbaLength) {
    throw new Error(
      `RGBA buffer too small: expected at least ${requiredRgbaLength} bytes for ${width}x${height}, got ${rgba.length}`,
    );
  }

  const totalSize = planeSize * 3;
  const out =
    outBuffer && outBuffer.length === totalSize ? outBuffer : new Float32Array(totalSize);

  const gOffset = planeSize;
  const rOffset = planeSize * 2;

  for (let i = 0, p = 0; i < planeSize; i++, p += 4) {
    out[i] = rgba[p + 2]; // B
    out[gOffset + i] = rgba[p + 1]; // G
    out[rOffset + i] = rgba[p]; // R
  }

  return out;
}

/**
 * Computes axis-aligned Intersection-over-Union (IoU) between two bounding boxes.
 */
export function computeIoU(a: BoundingBox, b: BoundingBox): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);

  const interW = x2 - x1;
  const interH = y2 - y1;
  if (interW <= 0 || interH <= 0) {
    return 0;
  }

  const interArea = interW * interH;
  const areaA = Math.max(0, a.width) * Math.max(0, a.height);
  const areaB = Math.max(0, b.width) * Math.max(0, b.height);
  const unionArea = areaA + areaB - interArea;

  return unionArea > 0 ? interArea / unionArea : 0;
}

/**
 * Standard greedy Non-Maximum Suppression sorted descending by detection score.
 */
export function nonMaxSuppression(
  detections: FaceDetection[],
  iouThreshold: number,
  maxDetections: number = YUNET_CONFIG.keepTopK,
): FaceDetection[] {
  if (detections.length === 0 || maxDetections <= 0) {
    return [];
  }

  const sorted = detections.slice().sort((a, b) => b.score - a.score);
  const limit = Math.min(sorted.length, Math.max(YUNET_CONFIG.topK, maxDetections));
  const suppressed = new Uint8Array(limit);
  const kept: FaceDetection[] = [];

  for (let i = 0; i < limit; i++) {
    if (suppressed[i]) continue;
    const current = sorted[i];
    kept.push(current);
    if (kept.length >= maxDetections) {
      break;
    }

    for (let j = i + 1; j < limit; j++) {
      if (suppressed[j]) continue;
      if (computeIoU(current.box, sorted[j].box) > iouThreshold) {
        suppressed[j] = 1;
      }
    }
  }

  return kept;
}

function unletterboxPoint(xIn: number, yIn: number, transform: LetterboxTransform): Point2D {
  return {
    x: clamp((xIn - transform.padX) / transform.scale, 0, transform.srcWidth),
    y: clamp((yIn - transform.padY) / transform.scale, 0, transform.srcHeight),
  };
}

/**
 * Decodes OpenCV FaceDetectorYN (face_detection_yunet_2023mar.onnx) 12-tensor outputs
 * across strides 8, 16, and 32, un-letterboxes coordinates back to source pixels,
 * and applies Non-Maximum Suppression.
 */
export function decodeYuNetOutputs(
  outputs: Record<string, YuNetTensorLike>,
  transform: LetterboxTransform,
  scoreThreshold: number,
  nmsIouThreshold: number = YUNET_CONFIG.nmsIouThreshold,
): FaceDetection[] {
  const candidates: FaceDetection[] = [];

  for (const stride of YUNET_STRIDES) {
    const clsTensor = outputs[`cls_${stride}`];
    const objTensor = outputs[`obj_${stride}`];
    const bboxTensor = outputs[`bbox_${stride}`];
    const kpsTensor = outputs[`kps_${stride}`];

    if (!clsTensor || !objTensor || !bboxTensor || !kpsTensor) {
      continue;
    }

    const clsData = clsTensor.data;
    const objData = objTensor.data;
    const bboxData = bboxTensor.data;
    const kpsData = kpsTensor.data;

    const cols = Math.floor(transform.inputWidth / stride);
    const rows = Math.floor(transform.inputHeight / stride);
    const maxCells = Math.min(
      rows * cols,
      clsData.length,
      objData.length,
      Math.floor(bboxData.length / 4),
      Math.floor(kpsData.length / 10),
    );

    for (let idx = 0; idx < maxCells; idx++) {
      const clsScore = clamp01(clsData[idx]);
      const objScore = clamp01(objData[idx]);
      const score = Math.sqrt(clsScore * objScore);

      if (!(score >= scoreThreshold)) {
        continue;
      }

      const row = Math.floor(idx / cols);
      const col = idx - row * cols;

      const bIdx = idx * 4;
      const dx = bboxData[bIdx];
      const dy = bboxData[bIdx + 1];
      const dw = bboxData[bIdx + 2];
      const dh = bboxData[bIdx + 3];

      const cx = (col + dx) * stride;
      const cy = (row + dy) * stride;
      const w = Math.exp(dw) * stride;
      const h = Math.exp(dh) * stride;

      if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(w) || !Number.isFinite(h)) {
        continue;
      }

      const xIn = cx - w * 0.5;
      const yIn = cy - h * 0.5;

      const x1 = clamp((xIn - transform.padX) / transform.scale, 0, transform.srcWidth);
      const y1 = clamp((yIn - transform.padY) / transform.scale, 0, transform.srcHeight);
      const x2 = clamp((xIn + w - transform.padX) / transform.scale, 0, transform.srcWidth);
      const y2 = clamp((yIn + h - transform.padY) / transform.scale, 0, transform.srcHeight);

      const width = x2 - x1;
      const height = y2 - y1;
      if (!(width > 0 && height > 0)) {
        continue;
      }

      const kIdx = idx * 10;
      const landmarks: FaceLandmarks = {
        rightEye: unletterboxPoint(
          (col + kpsData[kIdx]) * stride,
          (row + kpsData[kIdx + 1]) * stride,
          transform,
        ),
        leftEye: unletterboxPoint(
          (col + kpsData[kIdx + 2]) * stride,
          (row + kpsData[kIdx + 3]) * stride,
          transform,
        ),
        nose: unletterboxPoint(
          (col + kpsData[kIdx + 4]) * stride,
          (row + kpsData[kIdx + 5]) * stride,
          transform,
        ),
        rightMouth: unletterboxPoint(
          (col + kpsData[kIdx + 6]) * stride,
          (row + kpsData[kIdx + 7]) * stride,
          transform,
        ),
        leftMouth: unletterboxPoint(
          (col + kpsData[kIdx + 8]) * stride,
          (row + kpsData[kIdx + 9]) * stride,
          transform,
        ),
      };

      candidates.push({
        box: { x: x1, y: y1, width, height },
        score,
        landmarks,
      });
    }
  }

  return nonMaxSuppression(candidates, nmsIouThreshold, YUNET_CONFIG.keepTopK);
}
