/**
 * Shared domain contracts for You Can't See Me (YCSM).
 * Designed with a clean engine abstraction seam so the local browser worker
 * can later be swapped or paired with a cloud processing backend.
 */

export type PrivacyStrength = 'subtle' | 'balanced' | 'strict';
export type MaskStyle = 'soft-blur' | 'frosted' | 'pixelate';
export type ExportQuality = 'compact' | 'match-source' | 'master';
export type InferenceBackend = 'webgpu' | 'wasm-threaded' | 'wasm-single';

export interface Point2D {
  x: number;
  y: number;
}

/** 5 YuNet facial landmarks: rightEye, leftEye, nose, rightMouth, leftMouth */
export interface FaceLandmarks {
  rightEye: Point2D;
  leftEye: Point2D;
  nose: Point2D;
  rightMouth: Point2D;
  leftMouth: Point2D;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FaceDetection {
  box: BoundingBox;
  score: number;
  landmarks: FaceLandmarks;
}

/** Temporally smoothed, oriented elliptical mask region in video pixel coordinates. */
export interface TrackedFaceMask {
  trackId: number;
  cx: number;
  cy: number;
  /** Semi-axis X (horizontal radius after padding) */
  rx: number;
  /** Semi-axis Y (vertical radius after padding) */
  ry: number;
  /** Roll angle in radians computed from eye landmarks */
  angle: number;
  /** Current detection confidence (0..1) */
  score: number;
  /** Visual opacity for smooth fade-out during coasting (0..1) */
  opacity: number;
  /** True when predicted via Kalman coasting without a direct frame detection */
  isCoasted: boolean;
  /** Smoothed axis-aligned bounding box */
  box: BoundingBox;
}

export interface ExemptFaceProfile {
  id: string;
  label: string;
  /** Video timestamp (seconds) where the user clicked this consenting subject */
  anchorTimeSec: number;
  /** Normalized [0..1] bounding box at click time */
  anchorNormBox: {
    cx: number;
    cy: number;
    width: number;
    height: number;
  };
  /** Ephemeral 48-bin L2-normalized face+torso color histogram (strictly in-RAM, never stored) */
  appearanceHistogram: number[];
  /** Optional tiny in-RAM UI thumbnail for the calibration chip */
  thumbnailDataUrl?: string;
}

export interface AnonymizationConfig {
  privacyStrength: PrivacyStrength;
  maskStyle: MaskStyle;
  /** Enables lookahead temporal smoothing / coasting for zero-flicker coverage */
  temporalSmoothing: boolean;
  /** Enables sampled post-mask YuNet privacy verification pass */
  privacyVerification: boolean;
  /** Optional detection cadence: 1 = every frame (recommended), 2 = every 2nd frame */
  detectEveryNFrames: 1 | 2;
  /** Optional downscale for >1080p (4K) sources to 1080p for faster browser export */
  downscaleTo1080p?: boolean;
  /** Output video bitrate preset ('match-source' default preserves camera fidelity) */
  exportQuality?: ExportQuality;
  /** Runs 2x2 overlapping tiles + full-frame pass to catch distant background faces */
  crowdRecallMode?: boolean;
  /** Runs Pass 1 scan + bidirectional track smoothing (zero entry lag & gap bridging) before encoding */
  twoPassSmoothing?: boolean;
  /** Ephemeral consenting subjects selected by the user to remain unblurred */
  exemptProfiles?: ExemptFaceProfile[];
}

export interface VideoMetadata {
  fileName: string;
  fileSizeBytes: number;
  mimeType: string;
  durationSec: number;
  width: number;
  height: number;
  displayWidth: number;
  displayHeight: number;
  rotation: 0 | 90 | 180 | 270;
  fps: number;
  estimatedFrameCount: number;
  hasAudio: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  /** Average input video bitrate in bits per second (when computable from container) */
  averageBitrateBps?: number;
}

export interface GuardrailIssue {
  code: 'DURATION_EXCEEDED' | 'RESOLUTION_EXCEEDED' | 'SIZE_EXCEEDED' | 'UNSUPPORTED_FORMAT' | 'NO_VIDEO_TRACK';
  severity: 'error' | 'warning';
  message: string;
}

export interface FlaggedTimestamp {
  timestampSec: number;
  reason: 'low-confidence' | 'coasted-track' | 'verification-residual';
  facesCount: number;
}

export interface ProcessingProgress {
  phase: 'loading-model' | 'demuxing' | 'scanning' | 'processing' | 'stitching' | 'finalizing';
  /** 0..1 overall completion */
  progress: number;
  processedFrames: number;
  estimatedTotalFrames: number;
  currentFacesDetected: number;
  activeMaskedTracks: number;
  fps: number;
  elapsedMs: number;
  etaMs: number | null;
  /** Optional downscaled preview frame bitmap for live UI feedback */
  previewBitmap?: ImageBitmap;
  /** Optional multi-segment chunked progress info */
  segmentInfo?: {
    currentSegment: number; // 1-based
    totalSegments: number;
    completedSegments: number;
    memoryFlushes: number;
    wakeLockActive: boolean;
  };
}

export interface PrivacyReport {
  totalFramesProcessed: number;
  framesWithFaces: number;
  maxSimultaneousFaces: number;
  uniqueTracksCreated: number;
  coastedFrameCount: number;
  verificationSamplesChecked: number;
  verificationPassRate: number; // 0..1
  flaggedTimestamps: FlaggedTimestamp[];
  processingTimeMs: number;
  averageFps: number;
  realtimeMultiplier: number;
  backendUsed: InferenceBackend;
  outputSizeBytes: number;
  audioPreserved: boolean;
  /** Where the exported MP4 was assembled ('disk' direct save, 'opfs' disk stream, or 'memory' buffer) */
  storageMode?: 'disk' | 'opfs' | 'memory';
  /** Active facial blur acceleration engine ('webgl2' GPU shader or 'canvas2d' fallback) */
  blurEngine?: 'webgl2' | 'canvas2d';
  /** Measured output video bitrate in bits per second */
  outputBitrateBps?: number;
  /** Number of unique consenting tracks kept sharp via Click-to-Exempt */
  exemptedTracksCount?: number;
  /** Number of segments processed when chunked long-video mode was used */
  segmentsProcessed?: number;
  /** True when final MP4 was streamed straight to the user's chosen disk file via showSaveFilePicker */
  directSavedToDisk?: boolean;
}

export interface AnonymizationResult {
  outputBlob: Blob;
  outputFileName: string;
  report: PrivacyReport;
}

export interface FramePreviewResult {
  bitmap: ImageBitmap;
  detections: FaceDetection[];
  masks: TrackedFaceMask[];
  /** Indices into `detections` that matched a consenting exempt profile */
  exemptedDetectionIndices?: number[];
  inferenceTimeMs: number;
  backendUsed: InferenceBackend;
}

export interface EngineCapabilities {
  webCodecsSupported: boolean;
  webGpuSupported: boolean;
  crossOriginIsolated: boolean;
  offscreenCanvasSupported: boolean;
  recommendedBackend: InferenceBackend;
  unsupportedReason: string | null;
}

/**
 * Abstract engine contract — implemented by LocalWorkerEngine today,
 * and extensible to CloudApiEngine for future SaaS scale.
 */
export interface VideoAnonymizerEngine {
  init(): Promise<InferenceBackend>;
  inspectVideo(file: File): Promise<{ metadata: VideoMetadata; issues: GuardrailIssue[] }>;
  previewFrame(
    frameSource: ImageBitmap,
    config: AnonymizationConfig,
  ): Promise<FramePreviewResult>;
  processVideo(
    file: File,
    config: AnonymizationConfig,
    onProgress: (progress: ProcessingProgress) => void,
  ): Promise<AnonymizationResult>;
  cancel(): void;
  cleanupTemp?(): void;
  dispose(): void;
}
