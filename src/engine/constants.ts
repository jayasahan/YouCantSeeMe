import type { AnonymizationConfig, MaskStyle, PrivacyStrength } from './types';

export const YCSM_LIMITS = {
  maxDurationSec: 3600, // Up to 60 minutes via 2-min chunked worker recycling
  advisoryDurationSec: 120, // Above 2 minutes: chunked OPFS + RAM flush mode engages
  maxShortSidePx: 2160, // Up to 4K UHD (portrait & landscape)
  maxLongSidePx: 3840,
  advisoryShortSidePx: 1080,
  advisoryLongSidePx: 1920,
  maxFileSizeBytes: 4 * 1024 * 1024 * 1024, // 4 GB via 8 MiB BlobSource slice + OPFS/Disk streaming
  advisoryFileSizeBytes: 250 * 1024 * 1024, // Advisory above 250 MB recommending Direct-to-Disk Save
  acceptedExtensions: ['.mp4', '.m4v', '.mov', '.webm'],
  acceptedMimeTypes: ['video/mp4', 'video/quicktime', 'video/webm'],
} as const;

const BASE_URL =
  typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL
    ? import.meta.env.BASE_URL
    : '/';

export const YUNET_CONFIG = {
  modelUrl: `${BASE_URL}models/face_detection_yunet_2023mar.onnx`,
  ortWasmPath: `${BASE_URL}ort/`,
  inputWidth: 640,
  inputHeight: 640,
  nmsIouThreshold: 0.3,
  topK: 5000,
  keepTopK: 750,
} as const;

export interface StrengthPreset {
  id: PrivacyStrength;
  label: string;
  shortDesc: string;
  /** YuNet confidence threshold (lower = higher recall / stricter privacy) */
  scoreThreshold: number;
  /** Multiplier applied to face width for adaptive blur sigma */
  blurScale: number;
  /** Minimum Gaussian blur radius in px */
  minBlurPx: number;
  /** Maximum Gaussian blur radius in px */
  maxBlurPx: number;
  /** Ellipse padding multiplier on X and Y */
  paddingX: number;
  paddingY: number;
  /** Number of frames to coast a lost track before fade-out */
  coastFrames: number;
  /** Pixel block factor relative to face width (higher = chunkier blocks) */
  pixelBlockFactor: number;
}

export const PRIVACY_PRESETS: Record<PrivacyStrength, StrengthPreset> = {
  subtle: {
    id: 'subtle',
    label: 'Subtle',
    shortDesc: 'Lighter feathering, minimal frame footprint',
    scoreThreshold: 0.62,
    blurScale: 0.16,
    minBlurPx: 10,
    maxBlurPx: 38,
    paddingX: 1.18,
    paddingY: 1.32,
    coastFrames: 5,
    pixelBlockFactor: 0.12,
  },
  balanced: {
    id: 'balanced',
    label: 'Balanced',
    shortDesc: 'Conservative default — high recall & smooth aesthetics',
    scoreThreshold: 0.54,
    blurScale: 0.3,
    minBlurPx: 18,
    maxBlurPx: 60,
    paddingX: 1.3,
    paddingY: 1.46,
    coastFrames: 8,
    pixelBlockFactor: 0.17,
  },
  strict: {
    id: 'strict',
    label: 'Strict',
    shortDesc: 'Maximum recall, wider head coverage, deep masking',
    scoreThreshold: 0.45,
    blurScale: 0.42,
    minBlurPx: 24,
    maxBlurPx: 76,
    paddingX: 1.4,
    paddingY: 1.58,
    coastFrames: 12,
    pixelBlockFactor: 0.24,
  },
};

export const MASK_STYLE_META: Record<
  MaskStyle,
  { id: MaskStyle; label: string; tag: string; description: string }
> = {
  'soft-blur': {
    id: 'soft-blur',
    label: 'Soft Blur',
    tag: 'OPTICAL',
    description: 'Feathered multi-pass Gaussian that preserves cinematic flow.',
  },
  frosted: {
    id: 'frosted',
    label: 'Frosted',
    tag: 'GLASS',
    description: 'Translucent matte diffusion with subtle luminance lift.',
  },
  pixelate: {
    id: 'pixelate',
    label: 'Mosaic',
    tag: 'EDITORIAL',
    description: 'Crisp adaptive pixel grid aligned to facial geometry.',
  },
};

export const DEFAULT_ANONYMIZATION_CONFIG: AnonymizationConfig = {
  privacyStrength: 'balanced',
  maskStyle: 'soft-blur',
  temporalSmoothing: true,
  privacyVerification: true,
  detectEveryNFrames: 1,
  downscaleTo1080p: false,
  exportQuality: 'match-source',
  crowdRecallMode: false,
  twoPassSmoothing: false,
  exemptProfiles: [],
};
