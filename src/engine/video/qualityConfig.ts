import type { ExportQuality } from '../types';

export interface ExportQualityMeta {
  id: ExportQuality;
  label: string;
  tag: string;
  shortDesc: string;
}

export const EXPORT_QUALITY_PRESETS: Record<ExportQuality, ExportQualityMeta> = {
  compact: {
    id: 'compact',
    label: 'Compact',
    tag: 'SMALL',
    shortDesc: 'Lighter file size optimized for quick messaging & mobile sharing.',
  },
  'match-source': {
    id: 'match-source',
    label: 'Match Source',
    tag: 'DEFAULT',
    shortDesc: 'Matches original camera bitrate (+10% headroom) for crisp fidelity.',
  },
  master: {
    id: 'master',
    label: 'Master',
    tag: 'ARCHIVAL',
    shortDesc: 'High-bitrate H.264 suitable for YouTube & editing re-import.',
  },
};

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/**
 * Computes a baseline high-quality H.264 target bitrate (bps) from output dimensions & FPS.
 * Calibrated to ~1.4 Mbps at 360p30, ~4.5 Mbps at 720p30, ~8.5 Mbps at 1080p30, ~26 Mbps at 4K30.
 */
function baselineBitrateBps(width: number, height: number, fps: number): number {
  const safeW = Math.max(16, width);
  const safeH = Math.max(16, height);
  const safeFps = clamp(Number.isFinite(fps) && fps > 0 ? fps : 30, 15, 60);
  const pixelsPerSec = safeW * safeH * safeFps;
  // Sub-linear scaling (exponent 0.82) matches real H.264 efficiency from 360p to 4K
  const refPixelsPerSec = 1920 * 1080 * 30;
  const refBitrate = 8_500_000;
  return Math.round(refBitrate * Math.pow(pixelsPerSec / refPixelsPerSec, 0.82));
}

export interface ComputeExportBitrateParams {
  quality: ExportQuality;
  sourceBitrateBps?: number;
  sourceWidth: number;
  sourceHeight: number;
  outputWidth: number;
  outputHeight: number;
  fps: number;
}

/**
 * Computes target video encoding bitrate in bits per second (bps) for Mediabunny/WebCodecs.
 */
export function computeExportBitrateBps(params: ComputeExportBitrateParams): number {
  const base = baselineBitrateBps(params.outputWidth, params.outputHeight, params.fps);

  const srcPixels = Math.max(1, params.sourceWidth * params.sourceHeight);
  const outPixels = Math.max(1, params.outputWidth * params.outputHeight);
  const areaRatio = clamp(outPixels / srcPixels, 0.15, 1.0);

  const hasSourceBitrate =
    typeof params.sourceBitrateBps === 'number' &&
    Number.isFinite(params.sourceBitrateBps) &&
    params.sourceBitrateBps >= 150_000;

  // Scale source bitrate proportionally if user chose 4K -> 1080p downscale
  const scaledSource = hasSourceBitrate
    ? params.sourceBitrateBps! * Math.pow(areaRatio, 0.82)
    : 0;

  switch (params.quality) {
    case 'compact': {
      const target = hasSourceBitrate
        ? Math.min(scaledSource * 0.7, base * 0.6)
        : base * 0.55;
      return Math.round(clamp(target, 500_000, 12_000_000));
    }
    case 'master': {
      const target = hasSourceBitrate
        ? Math.max(scaledSource * 1.5, base * 1.65)
        : base * 1.65;
      return Math.round(clamp(target, 2_500_000, 55_000_000));
    }
    case 'match-source':
    default: {
      // +10% headroom over original compression prevents generation-loss softness
      const target = hasSourceBitrate
        ? Math.max(scaledSource * 1.1, base * 0.72)
        : base;
      return Math.round(clamp(target, 900_000, 42_000_000));
    }
  }
}
