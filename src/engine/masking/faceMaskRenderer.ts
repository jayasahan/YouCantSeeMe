import { PRIVACY_PRESETS } from '../constants';
import type { AnonymizationConfig, TrackedFaceMask } from '../types';
import { WebGL2GaussianBlur } from './webglBlur';

export type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;
export type AnyCanvas2DContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function createScratchCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function get2DContext(
  canvas: AnyCanvas,
  options?: CanvasRenderingContext2DSettings,
): AnyCanvas2DContext {
  const ctx = canvas.getContext('2d', options) as AnyCanvas2DContext | null;
  if (!ctx) {
    throw new Error('Failed to acquire 2D rendering context for FaceMaskRenderer.');
  }
  return ctx;
}

/**
 * Probes whether `ctx.filter = "blur(...)"` is actually supported by this 2D context.
 */
function detectCanvasFilterSupport(ctx: AnyCanvas2DContext): boolean {
  if (!('filter' in ctx)) {
    return false;
  }
  try {
    const prev = ctx.filter;
    ctx.filter = 'blur(2px)';
    const supported = ctx.filter === 'blur(2px)';
    ctx.filter = prev || 'none';
    return supported;
  } catch {
    return false;
  }
}

/**
 * Deterministic micro-grain tile (96x96) used for the frosted glass aesthetic.
 * Using a seeded PRNG keeps the frosted texture stable across frames with zero flicker.
 */
function createGrainTile(size = 96): AnyCanvas {
  const canvas = createScratchCanvas(size, size);
  const ctx = get2DContext(canvas);
  const imageData = ctx.createImageData(size, size);
  const data = imageData.data;

  // Mulberry32 deterministic PRNG
  let seed = 0x5943534d; // "YCSM"
  const nextRand = (): number => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let i = 0; i < data.length; i += 4) {
    const v = Math.floor(175 + nextRand() * 80);
    const alpha = Math.floor(12 + nextRand() * 34);
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v - 2;
    data[i + 3] = alpha;
  }

  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

/**
 * Fast separable 2-pass box blur on an RGBA ImageData buffer.
 * Used as a guaranteed software fallback when `ctx.filter` is unavailable.
 */
function applySeparableBoxBlur(imageData: ImageData, radius: number, passes = 2): void {
  const { width, height, data } = imageData;
  const r = Math.max(1, Math.min(Math.floor(radius), Math.max(width, height) - 1));
  if (width < 2 || height < 2 || r < 1) {
    return;
  }

  const tmp = new Uint8ClampedArray(data.length);
  const windowSize = r * 2 + 1;

  for (let pass = 0; pass < passes; pass++) {
    // Horizontal pass: data -> tmp
    for (let y = 0; y < height; y++) {
      const rowOffset = y * width * 4;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let dx = -r; dx <= r; dx++) {
        const sx = clamp(dx, 0, width - 1);
        const idx = rowOffset + sx * 4;
        sumR += data[idx];
        sumG += data[idx + 1];
        sumB += data[idx + 2];
        sumA += data[idx + 3];
      }

      for (let x = 0; x < width; x++) {
        const dstIdx = rowOffset + x * 4;
        tmp[dstIdx] = Math.round(sumR / windowSize);
        tmp[dstIdx + 1] = Math.round(sumG / windowSize);
        tmp[dstIdx + 2] = Math.round(sumB / windowSize);
        tmp[dstIdx + 3] = Math.round(sumA / windowSize);

        const removeX = clamp(x - r, 0, width - 1);
        const addX = clamp(x + r + 1, 0, width - 1);
        const removeIdx = rowOffset + removeX * 4;
        const addIdx = rowOffset + addX * 4;

        sumR += data[addIdx] - data[removeIdx];
        sumG += data[addIdx + 1] - data[removeIdx + 1];
        sumB += data[addIdx + 2] - data[removeIdx + 2];
        sumA += data[addIdx + 3] - data[removeIdx + 3];
      }
    }

    // Vertical pass: tmp -> data
    for (let x = 0; x < width; x++) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let dy = -r; dy <= r; dy++) {
        const sy = clamp(dy, 0, height - 1);
        const idx = (sy * width + x) * 4;
        sumR += tmp[idx];
        sumG += tmp[idx + 1];
        sumB += tmp[idx + 2];
        sumA += tmp[idx + 3];
      }

      for (let y = 0; y < height; y++) {
        const dstIdx = (y * width + x) * 4;
        data[dstIdx] = Math.round(sumR / windowSize);
        data[dstIdx + 1] = Math.round(sumG / windowSize);
        data[dstIdx + 2] = Math.round(sumB / windowSize);
        data[dstIdx + 3] = Math.round(sumA / windowSize);

        const removeY = clamp(y - r, 0, height - 1);
        const addY = clamp(y + r + 1, 0, height - 1);
        const removeIdx = (removeY * width + x) * 4;
        const addIdx = (addY * width + x) * 4;

        sumR += tmp[addIdx] - tmp[removeIdx];
        sumG += tmp[addIdx + 1] - tmp[removeIdx + 1];
        sumB += tmp[addIdx + 2] - tmp[removeIdx + 2];
        sumA += tmp[addIdx + 3] - tmp[removeIdx + 3];
      }
    }
  }
}

/**
 * Renders adaptive, feathered, geometry-aligned facial anonymization masks onto
 * an OffscreenCanvas or HTMLCanvasElement with zero per-frame canvas allocations.
 */
export class FaceMaskRenderer {
  private blurCanvas: AnyCanvas | null = null;
  private blurCtx: AnyCanvas2DContext | null = null;

  private workCanvas: AnyCanvas | null = null;
  private workCtx: AnyCanvas2DContext | null = null;

  private maskCanvas: AnyCanvas | null = null;
  private maskCtx: AnyCanvas2DContext | null = null;

  private mosaicCanvas: AnyCanvas | null = null;
  private mosaicCtx: AnyCanvas2DContext | null = null;

  private roiCanvas: AnyCanvas | null = null;
  private roiCtx: AnyCanvas2DContext | null = null;

  private webglBlur = new WebGL2GaussianBlur();
  private usedWebgl = false;

  private grainTile: AnyCanvas | null = null;
  private grainPattern: CanvasPattern | null = null;

  private allocatedWidth = 0;
  private allocatedHeight = 0;
  private supportsFilter = false;

  public getBlurEngine(): 'webgl2' | 'canvas2d' {
    return this.usedWebgl || this.webglBlur.isAvailable() ? 'webgl2' : 'canvas2d';
  }

  private ensureScratchCanvases(width: number, height: number): void {
    const targetW = Math.max(1, Math.ceil(width));
    const targetH = Math.max(1, Math.ceil(height));

    if (
      this.blurCanvas &&
      this.workCanvas &&
      this.maskCanvas &&
      this.mosaicCanvas &&
      this.allocatedWidth === targetW &&
      this.allocatedHeight === targetH
    ) {
      return;
    }

    if (!this.blurCanvas) {
      this.blurCanvas = createScratchCanvas(targetW, targetH);
      this.blurCtx = get2DContext(this.blurCanvas);
      this.supportsFilter = detectCanvasFilterSupport(this.blurCtx);
    } else {
      this.blurCanvas.width = targetW;
      this.blurCanvas.height = targetH;
    }

    if (!this.workCanvas) {
      this.workCanvas = createScratchCanvas(targetW, targetH);
      this.workCtx = get2DContext(this.workCanvas, { willReadFrequently: true });
    } else {
      this.workCanvas.width = targetW;
      this.workCanvas.height = targetH;
    }

    if (!this.maskCanvas) {
      this.maskCanvas = createScratchCanvas(targetW, targetH);
      this.maskCtx = get2DContext(this.maskCanvas);
    } else {
      this.maskCanvas.width = targetW;
      this.maskCanvas.height = targetH;
    }

    if (!this.mosaicCanvas) {
      this.mosaicCanvas = createScratchCanvas(targetW, targetH);
      this.mosaicCtx = get2DContext(this.mosaicCanvas);
    } else {
      this.mosaicCanvas.width = targetW;
      this.mosaicCanvas.height = targetH;
    }

    if (!this.grainTile) {
      this.grainTile = createGrainTile(96);
    }
    this.grainPattern = this.maskCtx ? this.maskCtx.createPattern(this.grainTile, 'repeat') : null;

    this.allocatedWidth = targetW;
    this.allocatedHeight = targetH;
  }

  public applyMasks(
    targetCtx: AnyCanvas2DContext,
    sourceCanvas: AnyCanvas,
    masks: TrackedFaceMask[],
    config: AnonymizationConfig,
    width: number,
    height: number,
  ): void {
    if (masks.length === 0 || width <= 0 || height <= 0) {
      return;
    }

    this.ensureScratchCanvases(width, height);
    const preset = PRIVACY_PRESETS[config.privacyStrength];

    for (const mask of masks) {
      if (mask.opacity <= 0.01 || mask.rx < 1 || mask.ry < 1) {
        continue;
      }

      if (config.maskStyle === 'pixelate') {
        this.renderPixelateMask(targetCtx, sourceCanvas, mask, preset.pixelBlockFactor, width, height);
      } else {
        const blurRadius = clamp(
          mask.rx * 2 * preset.blurScale,
          preset.minBlurPx,
          preset.maxBlurPx,
        );
        this.renderBlurOrFrostedMask(
          targetCtx,
          sourceCanvas,
          mask,
          blurRadius,
          config.maskStyle === 'frosted',
          width,
          height,
        );
      }
    }
  }

  private renderBlurOrFrostedMask(
    targetCtx: AnyCanvas2DContext,
    sourceCanvas: AnyCanvas,
    mask: TrackedFaceMask,
    blurRadius: number,
    isFrosted: boolean,
    frameWidth: number,
    frameHeight: number,
  ): void {
    const blurCanvas = this.blurCanvas!;
    const blurCtx = this.blurCtx!;
    const workCanvas = this.workCanvas!;
    const workCtx = this.workCtx!;
    const maskCanvas = this.maskCanvas!;
    const maskCtx = this.maskCtx!;

    const maxR = Math.max(mask.rx, mask.ry);
    const margin = Math.ceil(blurRadius * 1.4) + 8;
    const halfExtent = Math.ceil(maxR * 1.15 + margin);

    const roiX = Math.max(0, Math.floor(mask.cx - halfExtent));
    const roiY = Math.max(0, Math.floor(mask.cy - halfExtent));
    const roiRight = Math.min(frameWidth, Math.ceil(mask.cx + halfExtent));
    const roiBottom = Math.min(frameHeight, Math.ceil(mask.cy + halfExtent));
    const roiW = roiRight - roiX;
    const roiH = roiBottom - roiY;

    if (roiW < 2 || roiH < 2) {
      return;
    }

    // Step 1-3: Try GPU-accelerated WebGL2 Two-Pass Separable Gaussian Blur first
    let blurredViaWebgl = false;
    if (this.webglBlur.isAvailable()) {
      if (!this.roiCanvas) {
        this.roiCanvas = createScratchCanvas(roiW, roiH);
        this.roiCtx = get2DContext(this.roiCanvas);
      } else if (this.roiCanvas.width !== roiW || this.roiCanvas.height !== roiH) {
        this.roiCanvas.width = roiW;
        this.roiCanvas.height = roiH;
      }

      const rCtx = this.roiCtx!;
      rCtx.clearRect(0, 0, roiW, roiH);
      rCtx.drawImage(sourceCanvas, roiX, roiY, roiW, roiH, 0, 0, roiW, roiH);

      const glOut = this.webglBlur.blurCanvasRoi(this.roiCanvas, roiW, roiH, blurRadius);
      if (glOut) {
        maskCtx.save();
        maskCtx.globalCompositeOperation = 'source-over';
        maskCtx.globalAlpha = 1;
        maskCtx.filter = 'none';
        maskCtx.imageSmoothingEnabled = true;
        maskCtx.imageSmoothingQuality = 'high';
        maskCtx.clearRect(0, 0, roiW, roiH);
        maskCtx.drawImage(glOut, 0, 0, glOut.width, glOut.height, 0, 0, roiW, roiH);
        blurredViaWebgl = true;
        this.usedWebgl = true;
      }
    }

    if (!blurredViaWebgl) {
      // Fallback Step 1: Extract ROI onto blurCanvas
      blurCtx.save();
      blurCtx.globalCompositeOperation = 'source-over';
      blurCtx.globalAlpha = 1;
      blurCtx.filter = 'none';
      blurCtx.clearRect(0, 0, roiW, roiH);
      blurCtx.drawImage(sourceCanvas, roiX, roiY, roiW, roiH, 0, 0, roiW, roiH);
      blurCtx.restore();

      // Fallback Step 2: Fast downscale low-pass pass onto workCanvas
      const downsampleFactor = clamp(blurRadius / 2.6, 2.5, 11);
      const downW = Math.max(4, Math.min(roiW, Math.round(roiW / downsampleFactor)));
      const downH = Math.max(4, Math.min(roiH, Math.round(roiH / downsampleFactor)));

      workCtx.save();
      workCtx.globalCompositeOperation = 'source-over';
      workCtx.globalAlpha = 1;
      workCtx.filter = 'none';
      workCtx.imageSmoothingEnabled = true;
      workCtx.imageSmoothingQuality = 'high';
      workCtx.clearRect(0, 0, downW, downH);
      workCtx.drawImage(blurCanvas, 0, 0, roiW, roiH, 0, 0, downW, downH);

      if (blurRadius >= 22 && downW >= 8 && downH >= 8) {
        const tinyW = Math.max(3, Math.round(downW * 0.62));
        const tinyH = Math.max(3, Math.round(downH * 0.62));
        blurCtx.save();
        blurCtx.imageSmoothingEnabled = true;
        blurCtx.imageSmoothingQuality = 'high';
        blurCtx.drawImage(workCanvas, 0, 0, downW, downH, 0, 0, tinyW, tinyH);
        blurCtx.restore();
        workCtx.drawImage(blurCanvas, 0, 0, tinyW, tinyH, 0, 0, downW, downH);
      }

      if (!this.supportsFilter) {
        const imgData = workCtx.getImageData(0, 0, downW, downH);
        const boxRadius = clamp(Math.round(blurRadius / downsampleFactor) + 1, 1, 6);
        applySeparableBoxBlur(imgData, boxRadius, 2);
        workCtx.putImageData(imgData, 0, 0);
      }
      workCtx.restore();

      // Fallback Step 3: Upscale onto maskCanvas
      maskCtx.save();
      maskCtx.globalCompositeOperation = 'source-over';
      maskCtx.globalAlpha = 1;
      maskCtx.imageSmoothingEnabled = true;
      maskCtx.imageSmoothingQuality = 'high';
      maskCtx.clearRect(0, 0, roiW, roiH);

      if (this.supportsFilter) {
        const polishBlurPx = clamp(blurRadius * 0.42, 3, 24);
        maskCtx.filter = `blur(${polishBlurPx.toFixed(1)}px)`;
      } else {
        maskCtx.filter = 'none';
      }
      maskCtx.drawImage(workCanvas, 0, 0, downW, downH, 0, 0, roiW, roiH);
      maskCtx.filter = 'none';
    }

    // Step 4: Frosted glass aesthetic tint + deterministic micro-grain
    if (isFrosted) {
      maskCtx.fillStyle = 'rgba(245, 245, 240, 0.14)';
      maskCtx.fillRect(0, 0, roiW, roiH);

      if (this.grainPattern) {
        maskCtx.save();
        maskCtx.globalAlpha = 0.24;
        // Anchor grain pattern in frame coordinates so it never jitters with ROI bounds
        maskCtx.translate(-(roiX % 96), -(roiY % 96));
        maskCtx.fillStyle = this.grainPattern;
        maskCtx.fillRect(roiX % 96, roiY % 96, roiW, roiH);
        maskCtx.restore();
      }
    }

    // Step 5: Clip maskCanvas to a softly feathered oriented ellipse via destination-in
    const localCx = mask.cx - roiX;
    const localCy = mask.cy - roiY;

    maskCtx.globalCompositeOperation = 'destination-in';
    maskCtx.save();
    maskCtx.translate(localCx, localCy);
    maskCtx.rotate(mask.angle);
    maskCtx.scale(mask.rx, mask.ry);

    const grad = maskCtx.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(isFrosted ? 0.72 : 0.68, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(isFrosted ? 0.9 : 0.86, 'rgba(0, 0, 0, 0.62)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');

    maskCtx.fillStyle = grad;
    maskCtx.fillRect(-1.25, -1.25, 2.5, 2.5);
    maskCtx.restore();
    maskCtx.restore();

    // Step 6: Composite onto targetCtx
    const opacity = clamp(mask.opacity, 0, 1);
    targetCtx.save();
    targetCtx.globalCompositeOperation = 'source-over';
    targetCtx.globalAlpha = opacity;
    targetCtx.drawImage(maskCanvas, 0, 0, roiW, roiH, roiX, roiY, roiW, roiH);

    // Crisp faint specular rim for frosted glass style
    if (isFrosted) {
      targetCtx.translate(mask.cx, mask.cy);
      targetCtx.rotate(mask.angle);
      targetCtx.beginPath();
      targetCtx.ellipse(0, 0, mask.rx * 0.93, mask.ry * 0.93, 0, 0, Math.PI * 2);
      targetCtx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
      targetCtx.lineWidth = clamp(Math.min(mask.rx, mask.ry) * 0.024, 1, 2.2);
      targetCtx.globalAlpha = opacity * 0.9;
      targetCtx.stroke();
    }
    targetCtx.restore();
  }

  private renderPixelateMask(
    targetCtx: AnyCanvas2DContext,
    sourceCanvas: AnyCanvas,
    mask: TrackedFaceMask,
    pixelBlockFactor: number,
    frameWidth: number,
    frameHeight: number,
  ): void {
    const mosaicCanvas = this.mosaicCanvas!;
    const mosaicCtx = this.mosaicCtx!;
    const maskCanvas = this.maskCanvas!;
    const maskCtx = this.maskCtx!;

    const maxR = Math.max(mask.rx, mask.ry);
    const halfExtent = Math.ceil(maxR * 1.15 + 6);

    const roiX = Math.max(0, Math.floor(mask.cx - halfExtent));
    const roiY = Math.max(0, Math.floor(mask.cy - halfExtent));
    const roiRight = Math.min(frameWidth, Math.ceil(mask.cx + halfExtent));
    const roiBottom = Math.min(frameHeight, Math.ceil(mask.cy + halfExtent));
    const roiW = roiRight - roiX;
    const roiH = roiBottom - roiY;

    if (roiW < 2 || roiH < 2) {
      return;
    }

    const blockSize = Math.max(6, Math.round(mask.rx * 2 * pixelBlockFactor));
    const cols = Math.max(3, Math.round(roiW / blockSize));
    const rows = Math.max(3, Math.round(roiH / blockSize));

    // Downscale cleanly with smoothing ON so each mosaic cell represents block average
    mosaicCtx.save();
    mosaicCtx.globalCompositeOperation = 'source-over';
    mosaicCtx.globalAlpha = 1;
    mosaicCtx.imageSmoothingEnabled = true;
    mosaicCtx.imageSmoothingQuality = 'medium';
    mosaicCtx.clearRect(0, 0, cols, rows);
    mosaicCtx.drawImage(sourceCanvas, roiX, roiY, roiW, roiH, 0, 0, cols, rows);
    mosaicCtx.restore();

    // Upscale crisply with smoothing OFF onto maskCanvas
    maskCtx.save();
    maskCtx.globalCompositeOperation = 'source-over';
    maskCtx.globalAlpha = 1;
    maskCtx.filter = 'none';
    maskCtx.imageSmoothingEnabled = false;
    maskCtx.clearRect(0, 0, roiW, roiH);
    maskCtx.drawImage(mosaicCanvas, 0, 0, cols, rows, 0, 0, roiW, roiH);

    // Clip to oriented ellipse with crisp editorial boundary and subtle anti-aliased edge
    const localCx = mask.cx - roiX;
    const localCy = mask.cy - roiY;
    maskCtx.globalCompositeOperation = 'destination-in';
    maskCtx.save();
    maskCtx.translate(localCx, localCy);
    maskCtx.rotate(mask.angle);
    maskCtx.scale(mask.rx, mask.ry);

    const grad = maskCtx.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(0.88, 'rgba(0, 0, 0, 1)');
    grad.addColorStop(0.97, 'rgba(0, 0, 0, 0.65)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');

    maskCtx.fillStyle = grad;
    maskCtx.fillRect(-1.2, -1.2, 2.4, 2.4);
    maskCtx.restore();
    maskCtx.restore();

    // Composite onto targetCtx
    targetCtx.save();
    targetCtx.globalCompositeOperation = 'source-over';
    targetCtx.globalAlpha = clamp(mask.opacity, 0, 1);
    targetCtx.drawImage(maskCanvas, 0, 0, roiW, roiH, roiX, roiY, roiW, roiH);
    targetCtx.restore();
  }

  public dispose(): void {
    this.blurCanvas = null;
    this.blurCtx = null;
    this.workCanvas = null;
    this.workCtx = null;
    this.maskCanvas = null;
    this.maskCtx = null;
    this.mosaicCanvas = null;
    this.mosaicCtx = null;
    this.grainTile = null;
    this.grainPattern = null;
    this.allocatedWidth = 0;
    this.allocatedHeight = 0;
  }
}
