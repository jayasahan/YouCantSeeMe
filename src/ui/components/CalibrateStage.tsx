import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Eye,
  HardDrive,
  Layers,
  Loader2,
  PlayCircle,
  RotateCcw,
  ScanFace,
  UserCheck,
  X,
} from 'lucide-react';
import type {
  AnonymizationConfig,
  ExemptFaceProfile,
  ExportQuality,
  FaceDetection,
  FramePreviewResult,
  GuardrailIssue,
  MaskStyle,
  PrivacyStrength,
  VideoMetadata,
} from '@/engine/types';
import { MASK_STYLE_META, PRIVACY_PRESETS } from '@/engine/constants';
import {
  computeHistogramSimilarity,
  extractAppearanceHistogram,
} from '@/engine/tracking';
import type { ChunkedJobManifest } from '@/engine/video/opfsJobStore';
import { EXPORT_QUALITY_PRESETS } from '@/engine/video/qualityConfig';
import {
  CHUNKED_AUTO_THRESHOLD_SEC,
  DEFAULT_SEGMENT_DURATION_SEC,
  MIN_TAIL_SEGMENT_SEC,
  planVideoSegments,
  type StorageHeadroomEstimate,
} from '@/engine/video/segmentPlanner';
import { formatBitrate, formatBytes, formatDuration, formatTimestamp } from '@/ui/format';
import { SPRING_SNAPPY } from '@/ui/motion';

interface CalibrateStageProps {
  videoUrl: string;
  metadata: VideoMetadata;
  issues: GuardrailIssue[];
  config: AnonymizationConfig;
  resumableCheckpoint: ChunkedJobManifest | null;
  storageHeadroom: StorageHeadroomEstimate | null;
  directSaveSupported: boolean;
  directSaveFileName: string | null;
  forceChunkedMode: boolean;
  onToggleForceChunked: (enabled: boolean) => void;
  onPickDirectSaveFile: () => void;
  onClearDirectSaveFile: () => void;
  onDiscardCheckpoint: () => void;
  onChangeConfig: (next: AnonymizationConfig) => void;
  onPreviewFrame: (
    bitmap: ImageBitmap,
    config: AnonymizationConfig,
  ) => Promise<FramePreviewResult>;
  onStartProcessing: (options?: { startFresh?: boolean }) => void;
  onChangeVideo: () => void;
}

const STRENGTH_ORDER: readonly PrivacyStrength[] = ['subtle', 'balanced', 'strict'];
const MASK_STYLE_ORDER: readonly MaskStyle[] = ['soft-blur', 'frosted', 'pixelate'];
const QUALITY_ORDER: readonly ExportQuality[] = ['compact', 'match-source', 'master'];
const QUICK_JUMPS = [
  { label: 'START', ratio: 0.02 },
  { label: '25%', ratio: 0.25 },
  { label: '50%', ratio: 0.5 },
  { label: '75%', ratio: 0.75 },
] as const;

export function CalibrateStage({
  videoUrl,
  metadata,
  issues,
  config,
  resumableCheckpoint,
  storageHeadroom,
  directSaveSupported,
  directSaveFileName,
  forceChunkedMode,
  onToggleForceChunked,
  onPickDirectSaveFile,
  onClearDirectSaveFile,
  onDiscardCheckpoint,
  onChangeConfig,
  onPreviewFrame,
  onStartProcessing,
  onChangeVideo,
}: CalibrateStageProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rawCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const anonymizedBitmapRef = useRef<ImageBitmap | null>(null);
  const requestIdRef = useRef(0);
  const configRef = useRef(config);
  configRef.current = config;

  const duration = Math.max(metadata.durationSec, 0.1);
  const [scrubTime, setScrubTime] = useState<number>(() =>
    Math.min(0.4, duration * 0.15),
  );
  const [videoReady, setVideoReady] = useState(false);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [facesDetected, setFacesDetected] = useState<number | null>(null);
  const [inferenceMs, setInferenceMs] = useState<number | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [previewDetections, setPreviewDetections] = useState<FaceDetection[]>([]);
  const [exemptedIndices, setExemptedIndices] = useState<number[]>([]);
  const [frameDims, setFrameDims] = useState<{ w: number; h: number }>({
    w: Math.max(1, metadata.displayWidth),
    h: Math.max(1, metadata.displayHeight),
  });

  const exemptProfiles = config.exemptProfiles ?? [];

  const hasBlockingError = issues.some((issue) => issue.severity === 'error');
  const isAbove1080p =
    Math.min(metadata.displayWidth, metadata.displayHeight) > 1080 ||
    Math.max(metadata.displayWidth, metadata.displayHeight) > 1920;
  const isAutoChunked =
    metadata.durationSec > CHUNKED_AUTO_THRESHOLD_SEC + MIN_TAIL_SEGMENT_SEC;
  const canToggleChunked = metadata.durationSec > 21;
  const isChunkedActive = isAutoChunked || (canToggleChunked && forceChunkedMode);
  const plannedSegmentSec = isAutoChunked ? DEFAULT_SEGMENT_DURATION_SEC : 20;
  const plannedSegments = isChunkedActive
    ? planVideoSegments(metadata.durationSec, plannedSegmentSec)
    : [];
  const showStorageCard =
    isChunkedActive ||
    metadata.fileSizeBytes > 100 * 1024 * 1024 ||
    Boolean(directSaveFileName);

  const paintDisplayCanvas = useCallback((preferOriginal: boolean) => {
    const canvas = displayCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const source =
      !preferOriginal && anonymizedBitmapRef.current
        ? anonymizedBitmapRef.current
        : rawCanvasRef.current;

    if (!source || source.width === 0 || source.height === 0) return;

    if (canvas.width !== source.width || canvas.height !== source.height) {
      canvas.width = source.width;
      canvas.height = source.height;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  }, []);

  const runPreviewFromRawCanvas = useCallback(
    async (activeConfig: AnonymizationConfig) => {
      const rawCanvas = rawCanvasRef.current;
      if (!rawCanvas || rawCanvas.width === 0 || rawCanvas.height === 0) return;

      const reqId = ++requestIdRef.current;
      setIsPreviewLoading(true);
      setPreviewError(null);

      try {
        const bitmap = await createImageBitmap(rawCanvas);
        const result = await onPreviewFrame(bitmap, activeConfig);

        if (reqId !== requestIdRef.current) {
          result.bitmap.close();
          return;
        }

        if (anonymizedBitmapRef.current) {
          anonymizedBitmapRef.current.close();
        }
        anonymizedBitmapRef.current = result.bitmap;
        setFacesDetected(result.detections.length);
        setPreviewDetections(result.detections);
        setExemptedIndices(result.exemptedDetectionIndices ?? []);
        setFrameDims({ w: rawCanvas.width, h: rawCanvas.height });
        setInferenceMs(result.inferenceTimeMs);
        setIsPreviewLoading(false);
        paintDisplayCanvas(false);
      } catch (error) {
        if (reqId !== requestIdRef.current) return;
        setIsPreviewLoading(false);
        setPreviewError(
          error instanceof Error ? error.message : 'Preview inference failed.',
        );
      }
    },
    [onPreviewFrame, paintDisplayCanvas],
  );

  const captureCurrentVideoFrame = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) return;

    if (!rawCanvasRef.current) {
      rawCanvasRef.current = document.createElement('canvas');
    }
    const rawCanvas = rawCanvasRef.current;
    if (
      rawCanvas.width !== video.videoWidth ||
      rawCanvas.height !== video.videoHeight
    ) {
      rawCanvas.width = video.videoWidth;
      rawCanvas.height = video.videoHeight;
    }
    const ctx = rawCanvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, rawCanvas.width, rawCanvas.height);

    // Paint raw immediately while AI runs so scrubbing feels instantaneous
    if (!anonymizedBitmapRef.current) {
      paintDisplayCanvas(true);
    }

    void runPreviewFromRawCanvas(configRef.current);
  }, [paintDisplayCanvas, runPreviewFromRawCanvas]);

  // Clean up ImageBitmap on unmount
  useEffect(() => {
    return () => {
      requestIdRef.current += 1;
      if (anonymizedBitmapRef.current) {
        anonymizedBitmapRef.current.close();
        anonymizedBitmapRef.current = null;
      }
    };
  }, []);

  // Re-paint when toggling Hold-to-Compare Original
  useEffect(() => {
    paintDisplayCanvas(showOriginal);
  }, [showOriginal, paintDisplayCanvas]);

  // Re-run AI preview on existing raw frame whenever privacy config changes
  useEffect(() => {
    if (!videoReady) return;
    const timer = window.setTimeout(() => {
      void runPreviewFromRawCanvas(config);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [
    videoReady,
    config.privacyStrength,
    config.maskStyle,
    config.temporalSmoothing,
    config.privacyVerification,
    config.detectEveryNFrames,
    config.crowdRecallMode,
    config.exemptProfiles,
    runPreviewFromRawCanvas,
  ]);

  const handleToggleFaceExempt = useCallback(
    (det: FaceDetection, isCurrentlyExempt: boolean) => {
      const rawCanvas = rawCanvasRef.current;
      if (!rawCanvas || rawCanvas.width === 0 || rawCanvas.height === 0) return;
      const rawCtx = rawCanvas.getContext('2d', { willReadFrequently: true });
      if (!rawCtx) return;

      const hist = extractAppearanceHistogram(
        rawCtx,
        det.box,
        rawCanvas.width,
        rawCanvas.height,
      );
      const normCx = (det.box.x + det.box.width * 0.5) / rawCanvas.width;
      const normCy = (det.box.y + det.box.height * 0.5) / rawCanvas.height;
      const existing = configRef.current.exemptProfiles ?? [];

      if (isCurrentlyExempt && existing.length > 0) {
        // Find the closest matching exempt profile and remove it
        let bestIdx = 0;
        let bestScore = -1;
        existing.forEach((p, idx) => {
          const sim = computeHistogramSimilarity(p.appearanceHistogram, hist);
          const dist = Math.hypot(p.anchorNormBox.cx - normCx, p.anchorNormBox.cy - normCy);
          const score = sim + Math.max(0, 0.3 - dist);
          if (score > bestScore) {
            bestScore = score;
            bestIdx = idx;
          }
        });
        const nextProfiles = existing.filter((_, idx) => idx !== bestIdx);
        onChangeConfig({ ...configRef.current, exemptProfiles: nextProfiles });
        return;
      }

      // Capture a tiny 48x48 ephemeral thumbnail strictly in RAM for the calibration chip
      let thumbnailDataUrl: string | undefined;
      try {
        const thumb = document.createElement('canvas');
        thumb.width = 48;
        thumb.height = 48;
        const tCtx = thumb.getContext('2d');
        if (tCtx) {
          const pad = Math.max(det.box.width, det.box.height) * 0.25;
          const sx = Math.max(0, det.box.x - pad);
          const sy = Math.max(0, det.box.y - pad);
          const sw = Math.min(rawCanvas.width - sx, det.box.width + pad * 2);
          const sh = Math.min(rawCanvas.height - sy, det.box.height + pad * 2);
          tCtx.drawImage(rawCanvas, sx, sy, sw, sh, 0, 0, 48, 48);
          thumbnailDataUrl = thumb.toDataURL('image/jpeg', 0.78);
        }
      } catch {
        thumbnailDataUrl = undefined;
      }

      const nextNum = existing.length + 1;
      const newProfile: ExemptFaceProfile = {
        id: `exempt-${Date.now()}-${nextNum}`,
        label: `Subject ${String(nextNum).padStart(2, '0')}`,
        anchorTimeSec: scrubTime,
        anchorNormBox: {
          cx: normCx,
          cy: normCy,
          width: det.box.width / rawCanvas.width,
          height: det.box.height / rawCanvas.height,
        },
        appearanceHistogram: hist,
        thumbnailDataUrl,
      };

      onChangeConfig({
        ...configRef.current,
        exemptProfiles: [...existing, newProfile],
      });
    },
    [onChangeConfig, scrubTime],
  );

  const handleVideoLoadedData = () => {
    const video = videoRef.current;
    if (!video) return;
    setVideoReady(true);
    const target = Math.min(scrubTime, Math.max(0, (video.duration || duration) - 0.05));
    if (Math.abs(video.currentTime - target) > 0.02) {
      video.currentTime = target;
    } else {
      captureCurrentVideoFrame();
    }
  };

  const handleSeekTo = (nextTime: number) => {
    const video = videoRef.current;
    const maxSec = video && Number.isFinite(video.duration) && video.duration > 0
      ? video.duration
      : duration;
    const clamped = Math.max(0, Math.min(nextTime, Math.max(0, maxSec - 0.03)));
    setScrubTime(clamped);
    if (video && videoReady) {
      video.currentTime = clamped;
    }
  };

  // Keyboard shortcuts on Stage 02: Hold 'O' to compare original, ArrowLeft/Right to scrub 0.5s
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === 'o' || event.key === 'O') {
        setShowOriginal(true);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        handleSeekTo(scrubTime - 0.5);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        handleSeekTo(scrubTime + 0.5);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'o' || event.key === 'O') {
        setShowOriginal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  });

  const strengthPreset = PRIVACY_PRESETS[config.privacyStrength];

  return (
    <section
      aria-labelledby="calibrate-heading"
      className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8"
    >
      {/* Hidden video element used solely for accurate frame extraction */}
      <video
        ref={videoRef}
        src={videoUrl}
        muted
        playsInline
        preload="auto"
        onLoadedData={handleVideoLoadedData}
        onSeeked={captureCurrentVideoFrame}
        className="hidden"
        aria-hidden="true"
      />

      {/* Section Header */}
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div>
          <p className="font-mono-tech text-[11px] font-semibold tracking-[0.12em] text-[var(--ink-secondary)] uppercase">
            <span style={{ color: 'var(--accent-signal)' }}>02</span> / CALIBRATE PRIVACY MASK
          </p>
          <h1
            id="calibrate-heading"
            className="mt-1 truncate text-xl font-bold tracking-[-0.03em] text-[var(--ink-primary)] sm:text-2xl"
          >
            {metadata.fileName}
          </h1>
        </div>
        <button
          type="button"
          onClick={onChangeVideo}
          className="font-mono-tech inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-3.5 py-1.5 text-[11px] font-semibold tracking-[0.06em] text-[var(--ink-primary)] uppercase hover:border-[var(--border-grid)] hover:bg-[var(--bg-subtle)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Change Video
        </button>
      </div>

      {/* 12-Column Studio Workspace */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
        {/* LEFT 8 COLS: Live AI Preview Viewport + Timeline Scrubber */}
        <div className="brutal-border flex flex-col overflow-hidden bg-[var(--bg-surface)] lg:col-span-8">
          {/* Dark Precision Video Viewport */}
          <div className="relative flex min-h-[280px] items-center justify-center bg-[#09090B] sm:min-h-[420px] lg:min-h-[480px]">
            <div className="relative inline-block max-h-[540px] max-w-full">
              <canvas
                ref={displayCanvasRef}
                aria-label={
                  showOriginal
                    ? 'Original unmasked video frame preview'
                    : 'AI anonymized video frame preview'
                }
                className="block max-h-[540px] max-w-full h-auto w-auto"
              />

              {/* Interactive Click-to-Exempt Swiss Crosshair Overlay */}
              {videoReady && !showOriginal && previewDetections.length > 0 && (
                <div
                  className="pointer-events-none absolute inset-0"
                  aria-label="Detected faces — click any face to keep it sharp"
                >
                  {previewDetections.map((det, idx) => {
                    const isExempt = exemptedIndices.includes(idx);
                    const leftPct = (det.box.x / frameDims.w) * 100;
                    const topPct = (det.box.y / frameDims.h) * 100;
                    const widthPct = (det.box.width / frameDims.w) * 100;
                    const heightPct = (det.box.height / frameDims.h) * 100;

                    return (
                      <button
                        key={`face-hit-${idx}-${Math.round(det.box.x)}-${Math.round(det.box.y)}`}
                        type="button"
                        onClick={() => handleToggleFaceExempt(det, isExempt)}
                        aria-pressed={isExempt}
                        aria-label={
                          isExempt
                            ? `Face ${idx + 1} exempted (kept sharp) — click to blur`
                            : `Face ${idx + 1} anonymized — click to keep sharp`
                        }
                        title={
                          isExempt
                            ? 'Exempted (kept sharp) — click to re-enable blur'
                            : 'Click to exempt consenting face (keep sharp)'
                        }
                        className="group pointer-events-auto absolute cursor-pointer rounded-sm border transition-all duration-150 focus-visible:outline-2"
                        style={{
                          left: `${leftPct}%`,
                          top: `${topPct}%`,
                          width: `${widthPct}%`,
                          height: `${heightPct}%`,
                          borderColor: isExempt
                            ? 'var(--accent-ok)'
                            : 'rgba(255, 255, 255, 0.35)',
                          borderStyle: isExempt ? 'solid' : 'dashed',
                          borderWidth: isExempt ? '2px' : '1px',
                          backgroundColor: isExempt
                            ? 'rgba(18, 128, 92, 0.08)'
                            : 'transparent',
                        }}
                      >
                        <span
                          className={`font-mono-tech pointer-events-none absolute -top-5 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[9px] font-bold tracking-[0.06em] text-white uppercase shadow-sm transition-opacity ${
                            isExempt
                              ? 'opacity-100'
                              : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'
                          }`}
                          style={{
                            backgroundColor: isExempt
                              ? 'var(--accent-ok)'
                              : 'rgba(17, 17, 19, 0.85)',
                          }}
                        >
                          {isExempt ? 'EXEMPT · SHARP' : 'CLICK TO EXEMPT'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {!videoReady && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[#F5F5F0]/80">
                <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
                <span className="font-mono-tech text-xs tracking-[0.08em] uppercase">
                  DECODING PREVIEW FRAME…
                </span>
              </div>
            )}

            {/* Top-Left iOS Frosted AI Telemetry Pill */}
            <div
              className="glass-pill pointer-events-none absolute top-3 left-3 flex items-center gap-2 rounded-full border border-white/15 px-3 py-1.5 text-[#F5F5F0]"
              style={{ backgroundColor: 'var(--glass-video-bg)' }}
              role="status"
              aria-live="polite"
            >
              {isPreviewLoading ? (
                <Loader2
                  className="h-3.5 w-3.5 animate-spin"
                  style={{ color: 'var(--accent-signal)' }}
                  aria-hidden="true"
                />
              ) : (
                <ScanFace
                  className="h-3.5 w-3.5"
                  style={{
                    color: showOriginal ? '#F5F5F0' : 'var(--accent-signal)',
                  }}
                  aria-hidden="true"
                />
              )}
              <span className="font-mono-tech text-[10px] font-semibold tracking-[0.08em] uppercase sm:text-[11px]">
                {showOriginal
                  ? 'ORIGINAL FRAME · UNMASKED'
                  : isPreviewLoading && facesDetected === null
                    ? 'LIVE AI PREVIEW · ANALYZING…'
                    : `LIVE AI PREVIEW · ${facesDetected ?? 0} ${
                        facesDetected === 1 ? 'FACE' : 'FACES'
                      } DETECTED${
                        inferenceMs !== null ? ` · ${Math.round(inferenceMs)} ms` : ''
                      }`}
              </span>
            </div>

            {/* Top-Right Hold-to-Compare Button */}
            <motion.button
              type="button"
              whileTap={{ scale: 0.96 }}
              transition={SPRING_SNAPPY}
              onPointerDown={() => setShowOriginal(true)}
              onPointerUp={() => setShowOriginal(false)}
              onPointerLeave={() => setShowOriginal(false)}
              onPointerCancel={() => setShowOriginal(false)}
              onKeyDown={(event) => {
                if (event.key === ' ' || event.key === 'Enter') {
                  event.preventDefault();
                  setShowOriginal(true);
                }
              }}
              onKeyUp={(event) => {
                if (event.key === ' ' || event.key === 'Enter') {
                  setShowOriginal(false);
                }
              }}
              aria-pressed={showOriginal}
              className="glass-pill absolute top-3 right-3 inline-flex select-none items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11px] font-semibold transition-colors"
              style={{
                backgroundColor: showOriginal
                  ? 'var(--accent-signal)'
                  : 'var(--glass-video-bg)',
                borderColor: showOriginal
                  ? 'var(--accent-signal)'
                  : 'rgba(255,255,255,0.2)',
                color: '#FFFFFF',
              }}
            >
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{showOriginal ? 'Showing Original' : 'Hold to Compare Original'}</span>
            </motion.button>

            {previewError && (
              <div className="glass-pill absolute bottom-3 left-3 right-3 rounded border border-red-500/40 bg-red-950/80 px-3 py-2 text-xs text-red-100">
                Preview note: {previewError}
              </div>
            )}
          </div>

          {/* Integrated Swiss Frame Scrubber Console */}
          <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-3">
              <span className="font-mono-tech w-14 shrink-0 text-xs font-semibold text-[var(--ink-primary)]">
                {formatTimestamp(scrubTime)}
              </span>

              <input
                type="range"
                min={0}
                max={duration}
                step={0.05}
                value={scrubTime}
                onChange={(event) => handleSeekTo(Number(event.target.value))}
                aria-label="Scrub video timeline to inspect AI face detection at any frame"
                className="ycsm-range flex-1"
              />

              <span className="font-mono-tech w-14 shrink-0 text-right text-xs text-[var(--ink-secondary)]">
                {formatTimestamp(duration)}
              </span>
            </div>

            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] text-[var(--ink-secondary)]">
                Scrub to test masking on motion, profiles, or background crowds before processing.
              </span>
              <div className="flex items-center gap-1" role="group" aria-label="Quick timestamp jumps">
                {QUICK_JUMPS.map((jump) => (
                  <button
                    key={jump.label}
                    type="button"
                    onClick={() => handleSeekTo(duration * jump.ratio)}
                    className="font-mono-tech cursor-pointer border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-semibold text-[var(--ink-secondary)] hover:border-[var(--border-grid)] hover:text-[var(--ink-primary)]"
                  >
                    {jump.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* RIGHT 4 COLS: Brutalist Control Rail */}
        <aside
          aria-label="Anonymization configuration controls"
          className="space-y-4 lg:col-span-4"
        >
          {/* 0. Saved Checkpoint Resume Banner */}
          {resumableCheckpoint && (
            <div
              className="border p-4"
              style={{
                borderColor: 'var(--accent-ok)',
                backgroundColor: 'var(--accent-ok-soft)',
              }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <PlayCircle
                    className="h-4 w-4 shrink-0"
                    style={{ color: 'var(--accent-ok)' }}
                    aria-hidden="true"
                  />
                  <span className="font-mono-tech text-[10px] font-bold tracking-[0.1em] text-[var(--ink-primary)] uppercase">
                    SAVED CHECKPOINT FOUND · PART {resumableCheckpoint.completedSegments.length} /{' '}
                    {resumableCheckpoint.totalSegments}
                  </span>
                </div>
              </div>
              <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-primary)]">
                {resumableCheckpoint.completedSegments.length >=
                resumableCheckpoint.totalSegments
                  ? 'All video parts are already anonymized on disk — ready to run lossless stitching.'
                  : `${resumableCheckpoint.completedSegments.length} of ${resumableCheckpoint.totalSegments} parts are saved locally in OPFS. Resume without re-processing finished parts.`}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={hasBlockingError}
                  onClick={() => onStartProcessing({ startFresh: false })}
                  className="font-mono-tech inline-flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[10px] font-bold tracking-[0.08em] text-white uppercase transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  style={{ backgroundColor: 'var(--accent-ok)' }}
                >
                  <span>
                    {resumableCheckpoint.completedSegments.length >=
                    resumableCheckpoint.totalSegments
                      ? 'RESUME STITCHING →'
                      : `RESUME FROM PART ${resumableCheckpoint.completedSegments.length + 1} →`}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={onDiscardCheckpoint}
                  className="font-mono-tech inline-flex cursor-pointer items-center gap-1 border border-[var(--border-grid)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[10px] font-semibold tracking-[0.06em] text-[var(--ink-primary)] uppercase hover:bg-[var(--bg-subtle)]"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  Start Fresh
                </button>
              </div>
            </div>
          )}

          {/* 1. Privacy Strength Segmented Control */}
          <div className="brutal-border bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between">
              <span className="font-mono-tech text-[11px] font-bold tracking-[0.1em] text-[var(--ink-primary)] uppercase">
                PRIVACY STRENGTH
              </span>
              {config.privacyStrength === 'balanced' && (
                <span
                  className="font-mono-tech px-1.5 py-0.5 text-[9px] font-bold tracking-[0.08em] uppercase"
                  style={{
                    backgroundColor: 'var(--accent-ok-soft)',
                    color: 'var(--accent-ok)',
                  }}
                >
                  RECOMMENDED
                </span>
              )}
            </div>

            <div
              role="radiogroup"
              aria-label="Privacy strength preset"
              className="mt-3 grid grid-cols-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1"
            >
              {STRENGTH_ORDER.map((level) => {
                const preset = PRIVACY_PRESETS[level];
                const isSelected = config.privacyStrength === level;
                return (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    onClick={() =>
                      onChangeConfig({ ...config, privacyStrength: level })
                    }
                    className={`relative cursor-pointer rounded-md py-2 text-xs font-semibold ${
                      isSelected
                        ? 'text-[var(--ink-primary)]'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    {isSelected && (
                      <motion.span
                        layoutId="strength-pill"
                        transition={SPRING_SNAPPY}
                        className="pointer-events-none absolute inset-0 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] shadow-xs"
                        aria-hidden="true"
                      />
                    )}
                    <span className="pointer-events-none relative z-10">{preset.label}</span>
                  </button>
                );
              })}
            </div>

            <p className="mt-2.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
              {strengthPreset.shortDesc}
            </p>
          </div>

          {/* 2. Mask Style Visual Cards */}
          <div className="brutal-border bg-[var(--bg-surface)] p-4">
            <span className="font-mono-tech text-[11px] font-bold tracking-[0.1em] text-[var(--ink-primary)] uppercase">
              MASK STYLE
            </span>

            <div
              role="radiogroup"
              aria-label="Facial mask aesthetic style"
              className="mt-3 grid grid-cols-3 gap-2"
            >
              {MASK_STYLE_ORDER.map((styleId) => {
                const meta = MASK_STYLE_META[styleId];
                const isSelected = config.maskStyle === styleId;
                return (
                  <button
                    key={styleId}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    onClick={() =>
                      onChangeConfig({ ...config, maskStyle: styleId })
                    }
                    className="flex cursor-pointer flex-col items-start border p-2.5 text-left transition-transform duration-100 active:scale-[0.97]"
                    style={{
                      borderColor: isSelected
                        ? 'var(--accent-signal)'
                        : 'var(--border-hairline)',
                      backgroundColor: isSelected
                        ? 'var(--accent-signal-soft)'
                        : 'var(--bg-canvas)',
                    }}
                  >
                    <MaskStyleSwatch styleId={styleId} />
                    <span className="pointer-events-none mt-2 text-xs font-bold tracking-[-0.01em] text-[var(--ink-primary)]">
                      {meta.label}
                    </span>
                    <span className="pointer-events-none font-mono-tech mt-0.5 text-[9px] font-semibold tracking-[0.08em] text-[var(--ink-secondary)]">
                      [{meta.tag}]
                    </span>
                  </button>
                );
              })}
            </div>

            <p className="mt-2.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
              {MASK_STYLE_META[config.maskStyle].description}
            </p>
          </div>

          {/* 2.2. Consenting Subjects (Click-to-Exempt) */}
          <div className="brutal-border bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <UserCheck
                  className="h-3.5 w-3.5"
                  style={{
                    color:
                      exemptProfiles.length > 0
                        ? 'var(--accent-ok)'
                        : 'var(--ink-secondary)',
                  }}
                  aria-hidden="true"
                />
                <span className="font-mono-tech text-[11px] font-bold tracking-[0.1em] text-[var(--ink-primary)] uppercase">
                  CONSENTING SUBJECTS
                </span>
              </div>
              {exemptProfiles.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    onChangeConfig({ ...config, exemptProfiles: [] })
                  }
                  className="font-mono-tech cursor-pointer text-[10px] font-semibold tracking-[0.06em] text-[var(--ink-secondary)] uppercase hover:text-[var(--ink-primary)]"
                >
                  Clear All
                </button>
              )}
            </div>

            {exemptProfiles.length === 0 ? (
              <p className="mt-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
                Click any face directly on the preview to keep consenting people sharp while blurring bystanders. Ephemeral in RAM — never stored.
              </p>
            ) : (
              <div className="mt-3 space-y-2">
                <div className="flex flex-wrap gap-2">
                  {exemptProfiles.map((profile) => (
                    <div
                      key={profile.id}
                      className="inline-flex items-center gap-2 rounded-full border py-1 pr-2 pl-1"
                      style={{
                        borderColor: 'var(--accent-ok)',
                        backgroundColor: 'var(--accent-ok-soft)',
                      }}
                    >
                      {profile.thumbnailDataUrl ? (
                        <img
                          src={profile.thumbnailDataUrl}
                          alt={profile.label}
                          className="h-6 w-6 rounded-full object-cover"
                        />
                      ) : (
                        <span
                          className="flex h-6 w-6 items-center justify-center rounded-full text-white"
                          style={{ backgroundColor: 'var(--accent-ok)' }}
                        >
                          <UserCheck className="h-3.5 w-3.5" />
                        </span>
                      )}
                      <span className="font-mono-tech text-[10px] font-bold tracking-[0.06em] text-[var(--ink-primary)] uppercase">
                        {profile.label} · SHARP
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          onChangeConfig({
                            ...config,
                            exemptProfiles: exemptProfiles.filter(
                              (p) => p.id !== profile.id,
                            ),
                          })
                        }
                        aria-label={`Remove ${profile.label} exemption`}
                        className="flex h-4 w-4 cursor-pointer items-center justify-center rounded-full text-[var(--ink-secondary)] hover:bg-black/10 hover:text-[var(--ink-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
                <p className="font-mono-tech text-[10px] text-[var(--ink-secondary)]">
                  1-TO-1 LOCAL TRACK MATCHING · ZERO BIOMETRIC DB
                </p>
              </div>
            )}
          </div>

          {/* 2.5. Export Video Quality (Source-Matched Bitrate) */}
          <div className="brutal-border bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between">
              <span className="font-mono-tech text-[11px] font-bold tracking-[0.1em] text-[var(--ink-primary)] uppercase">
                EXPORT QUALITY
              </span>
              {metadata.averageBitrateBps && (
                <span className="font-mono-tech text-[10px] text-[var(--ink-secondary)]">
                  SRC {formatBitrate(metadata.averageBitrateBps)}
                </span>
              )}
            </div>

            <div
              role="radiogroup"
              aria-label="Output video quality preset"
              className="mt-3 grid grid-cols-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] p-1"
            >
              {QUALITY_ORDER.map((qId) => {
                const qMeta = EXPORT_QUALITY_PRESETS[qId];
                const activeQuality = config.exportQuality ?? 'match-source';
                const isSelected = activeQuality === qId;
                return (
                  <button
                    key={qId}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    onClick={() =>
                      onChangeConfig({ ...config, exportQuality: qId })
                    }
                    className={`relative cursor-pointer rounded-md py-2 text-xs font-semibold ${
                      isSelected
                        ? 'text-[var(--ink-primary)]'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                    }`}
                  >
                    {isSelected && (
                      <motion.span
                        layoutId="quality-pill"
                        transition={SPRING_SNAPPY}
                        className="pointer-events-none absolute inset-0 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] shadow-xs"
                        aria-hidden="true"
                      />
                    )}
                    <span className="pointer-events-none relative z-10">{qMeta.label}</span>
                  </button>
                );
              })}
            </div>

            <p className="mt-2.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
              {EXPORT_QUALITY_PRESETS[config.exportQuality ?? 'match-source'].shortDesc}
            </p>
          </div>

          {/* 3. Pipeline Toggles */}
          <div className="brutal-border divide-y divide-[var(--border-hairline)] bg-[var(--bg-surface)]">
            <PipelineToggleRow
              label="Temporal Tracking & Coasting"
              description="Kalman smoothing bridges brief head turns for zero flicker."
              checked={config.temporalSmoothing}
              onChange={(checked) =>
                onChangeConfig({ ...config, temporalSmoothing: checked })
              }
            />
            <PipelineToggleRow
              label="Two-Pass Bidirectional Tracking"
              description="Scans tracks first, then smooths backward & forward for zero entry-frame lag."
              checked={Boolean(config.twoPassSmoothing)}
              onChange={(checked) =>
                onChangeConfig({ ...config, twoPassSmoothing: checked })
              }
            />
            <PipelineToggleRow
              label="High-Recall Crowd Mode"
              description="Runs 2×2 overlapping tiles to catch tiny distant pedestrians in wide shots."
              checked={Boolean(config.crowdRecallMode)}
              onChange={(checked) =>
                onChangeConfig({ ...config, crowdRecallMode: checked })
              }
            />
            <PipelineToggleRow
              label="Privacy Verification Pass"
              description="Re-runs YuNet on sampled masked frames to verify coverage."
              checked={config.privacyVerification}
              onChange={(checked) =>
                onChangeConfig({ ...config, privacyVerification: checked })
              }
            />
            <PipelineToggleRow
              label="Fast 2× Cadence"
              description="Detect every 2nd frame and track in between for faster exports."
              checked={config.detectEveryNFrames === 2}
              onChange={(checked) =>
                onChangeConfig({
                  ...config,
                  detectEveryNFrames: checked ? 2 : 1,
                })
              }
            />
            {metadata.durationSec > 30 && config.detectEveryNFrames === 1 && (
              <div className="flex items-center justify-between gap-2 bg-[var(--bg-canvas)] px-4 py-2.5">
                <p className="text-[11px] leading-snug text-[var(--ink-secondary)]">
                  Clip is <strong className="font-mono-tech text-[var(--ink-primary)]">{formatDuration(metadata.durationSec)}</strong> — enable 2× cadence to export nearly twice as fast with Kalman tracking.
                </p>
                <button
                  type="button"
                  onClick={() =>
                    onChangeConfig({
                      ...config,
                      detectEveryNFrames: 2,
                    })
                  }
                  className="font-mono-tech shrink-0 cursor-pointer border border-[var(--border-grid)] bg-[var(--bg-surface)] px-2 py-1 text-[10px] font-bold tracking-[0.06em] text-[var(--ink-primary)] uppercase hover:bg-[var(--bg-subtle)]"
                >
                  Enable 2×
                </button>
              </div>
            )}
            {canToggleChunked && (
              <PipelineToggleRow
                label={
                  isAutoChunked
                    ? 'Chunked Memory-Saver Mode (Auto)'
                    : 'Chunked Memory-Saver Mode'
                }
                description={
                  isAutoChunked
                    ? 'Splits long footage into 2-minute OPFS parts and hard-flushes worker RAM between every part. Supports Pause & Resume.'
                    : 'Splits clip into ~20s isolated parts, flushes worker RAM between parts, and enables Pause & Resume checkpoints.'
                }
                checked={isChunkedActive}
                disabled={isAutoChunked}
                onChange={onToggleForceChunked}
              />
            )}
            {isAbove1080p && (
              <PipelineToggleRow
                label="Downscale 4K → 1080p"
                description="Exports at crisp 1080p for up to 4× faster browser encoding."
                checked={Boolean(config.downscaleTo1080p)}
                onChange={(checked) =>
                  onChangeConfig({
                    ...config,
                    downscaleTo1080p: checked,
                  })
                }
              />
            )}
          </div>

          {/* 3.5. Long-Video Engine & Direct-to-Disk Storage Card */}
          {showStorageCard && (
            <div className="brutal-border bg-[var(--bg-surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Layers
                    className="h-3.5 w-3.5"
                    style={{ color: 'var(--accent-signal)' }}
                    aria-hidden="true"
                  />
                  <span className="font-mono-tech text-[11px] font-bold tracking-[0.1em] text-[var(--ink-primary)] uppercase">
                    CHUNKED ENGINE &amp; STORAGE
                  </span>
                </div>
                {plannedSegments.length > 1 && (
                  <span className="font-mono-tech border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[9px] font-bold tracking-[0.08em] text-[var(--ink-primary)] uppercase">
                    {plannedSegments.length} PARTS
                  </span>
                )}
              </div>

              {plannedSegments.length > 1 && (
                <p className="mt-2 text-xs leading-relaxed text-[var(--ink-secondary)]">
                  Planned as{' '}
                  <strong className="font-mono-tech text-[var(--ink-primary)]">
                    {plannedSegments.length} × {isAutoChunked ? '2-min' : '20s'}
                  </strong>{' '}
                  parts. Worker RAM &amp; VRAM are hard-flushed between every part, then stitched losslessly with uncut original audio.
                </p>
              )}

              {storageHeadroom?.supported && storageHeadroom.availableBytes !== null && (
                <div
                  className="mt-2.5 border px-3 py-2 text-[11px]"
                  style={{
                    borderColor: storageHeadroom.isLowSpace
                      ? 'var(--accent-warn)'
                      : 'var(--border-hairline)',
                    backgroundColor: storageHeadroom.isLowSpace
                      ? 'var(--accent-warn-soft)'
                      : 'var(--bg-canvas)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2 font-mono-tech text-[10px]">
                    <span className="font-bold text-[var(--ink-primary)] uppercase">
                      LOCAL DISK FREE: {formatBytes(storageHeadroom.availableBytes)}
                    </span>
                    <span className="text-[var(--ink-secondary)] uppercase">
                      EST. ~{formatBytes(storageHeadroom.estimatedNeededBytes)}
                    </span>
                  </div>
                  {storageHeadroom.isLowSpace && (
                    <p className="mt-1 text-[11px] leading-snug text-[var(--ink-primary)]">
                      Browser storage quota is tight for this file. Choose Direct-to-Disk save below or use Compact quality to reduce temporary space.
                    </p>
                  )}
                </div>
              )}

              {directSaveSupported && (
                <div className="mt-3">
                  {directSaveFileName ? (
                    <div
                      className="flex items-center justify-between gap-2 border px-3 py-2"
                      style={{
                        borderColor: 'var(--accent-ok)',
                        backgroundColor: 'var(--accent-ok-soft)',
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <CheckCircle2
                          className="h-3.5 w-3.5 shrink-0"
                          style={{ color: 'var(--accent-ok)' }}
                          aria-hidden="true"
                        />
                        <span className="font-mono-tech truncate text-[10px] font-bold tracking-[0.06em] text-[var(--ink-primary)] uppercase">
                          DIRECT SAVE: {directSaveFileName}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={onClearDirectSaveFile}
                        className="font-mono-tech shrink-0 cursor-pointer text-[10px] font-semibold tracking-[0.06em] text-[var(--ink-secondary)] uppercase hover:text-[var(--ink-primary)]"
                      >
                        Clear
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={onPickDirectSaveFile}
                      className="font-mono-tech flex w-full cursor-pointer items-center justify-center gap-1.5 border border-[var(--border-grid)] bg-[var(--bg-canvas)] px-3 py-2 text-[10px] font-bold tracking-[0.08em] text-[var(--ink-primary)] uppercase transition-colors hover:bg-[var(--bg-subtle)]"
                    >
                      <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
                      Save Directly to Disk (.mp4)
                    </button>
                  )}
                  <p className="mt-1.5 text-[10px] leading-snug text-[var(--ink-secondary)]">
                    Optional (Chrome/Edge): streams the final stitched MP4 straight to your chosen folder with zero browser-RAM buffering.
                  </p>
                </div>
              )}
            </div>
          )}

          {/* 4. Monospace File Spec Readout */}
          <div className="brutal-border bg-[var(--bg-surface)]">
            <div className="border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3.5 py-2">
              <span className="font-mono-tech text-[10px] font-bold tracking-[0.12em] text-[var(--ink-secondary)] uppercase">
                SOURCE TELEMETRY
              </span>
            </div>
            <dl className="grid grid-cols-2 divide-y divide-[var(--border-hairline)] text-xs">
              <SpecCell
                label="RESOLUTION"
                value={`${metadata.displayWidth}×${metadata.displayHeight}`}
              />
              <SpecCell
                label="DURATION"
                value={formatDuration(metadata.durationSec)}
                borderLeft
              />
              <SpecCell
                label="FPS"
                value={metadata.fps > 0 ? `${metadata.fps.toFixed(1)} fps` : '—'}
              />
              <SpecCell
                label="SIZE"
                value={formatBytes(metadata.fileSizeBytes)}
                borderLeft
              />
              <SpecCell
                label="AUDIO"
                value={
                  metadata.hasAudio
                    ? `PRESERVED${metadata.audioCodec ? ` (${metadata.audioCodec.split('.')[0].toUpperCase()})` : ''}`
                    : 'NONE'
                }
              />
              <SpecCell
                label="BITRATE"
                value={formatBitrate(metadata.averageBitrateBps)}
                borderLeft
              />
            </dl>
          </div>

          {/* 5. Guardrail Alert Box */}
          {issues.length > 0 && (
            <div className="space-y-2" role="alert">
              {issues.map((issue) => {
                const isErr = issue.severity === 'error';
                return (
                  <div
                    key={`${issue.code}-${issue.message}`}
                    className="border p-3 text-xs"
                    style={{
                      borderColor: isErr
                        ? 'var(--accent-signal)'
                        : 'var(--accent-warn)',
                      backgroundColor: isErr
                        ? 'var(--accent-signal-soft)'
                        : 'var(--accent-warn-soft)',
                    }}
                  >
                    <div className="flex items-start gap-2">
                      {isErr ? (
                        <AlertCircle
                          className="mt-0.5 h-4 w-4 shrink-0"
                          style={{ color: 'var(--accent-signal)' }}
                          aria-hidden="true"
                        />
                      ) : (
                        <AlertTriangle
                          className="mt-0.5 h-4 w-4 shrink-0"
                          style={{ color: 'var(--accent-warn)' }}
                          aria-hidden="true"
                        />
                      )}
                      <div>
                        <p className="font-mono-tech text-[10px] font-bold tracking-[0.08em] text-[var(--ink-primary)] uppercase">
                          {isErr ? 'GUARDRAIL BLOCKED' : 'ADVISORY WARNING'} · {issue.code}
                        </p>
                        <p className="mt-0.5 leading-relaxed text-[var(--ink-primary)]">
                          {issue.message}
                        </p>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* 6. Primary CTA */}
          <div className="space-y-2 pt-1">
            <motion.button
              type="button"
              whileTap={hasBlockingError ? undefined : { scale: 0.98 }}
              transition={SPRING_SNAPPY}
              disabled={hasBlockingError}
              onClick={() => onStartProcessing({ startFresh: false })}
              className="font-mono-tech flex w-full cursor-pointer items-center justify-center gap-2 py-3.5 text-xs font-bold tracking-[0.12em] text-white uppercase shadow-sm transition-colors disabled:cursor-not-allowed disabled:opacity-45"
              style={{
                backgroundColor: 'var(--accent-signal)',
              }}
            >
              <span>
                {resumableCheckpoint ? 'RESUME ANONYMIZATION' : 'ANONYMIZE LOCALLY'}
              </span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </motion.button>
            <p className="text-center font-mono-tech text-[10px] tracking-[0.06em] text-[var(--ink-secondary)]">
              PROCESSED IN BROWSER WORKER · ZERO UPLOAD
            </p>
          </div>
        </aside>
      </div>
    </section>
  );
}

function MaskStyleSwatch({ styleId }: { styleId: MaskStyle }) {
  if (styleId === 'soft-blur') {
    return (
      <div
        aria-hidden="true"
        className="relative flex h-9 w-full items-center justify-center overflow-hidden rounded-sm bg-[#1A1A1E]"
      >
        <span className="h-6 w-5 rounded-full bg-gradient-to-br from-amber-200/80 via-rose-300/70 to-indigo-300/60 blur-[5px]" />
      </div>
    );
  }
  if (styleId === 'frosted') {
    return (
      <div
        aria-hidden="true"
        className="relative flex h-9 w-full items-center justify-center overflow-hidden rounded-sm bg-[#1A1A1E]"
      >
        <span className="h-6 w-5 rounded-full border border-white/35 bg-white/30 backdrop-blur-md" />
      </div>
    );
  }
  return (
    <div
      aria-hidden="true"
      className="grid h-9 w-full grid-cols-6 grid-rows-3 gap-px overflow-hidden rounded-sm bg-[#141416] p-1"
    >
      {[
        '#3a3a40', '#5a534c', '#8c7d70', '#a9998a', '#635a52', '#3a3a40',
        '#4b4744', '#9e8f80', '#cbb9a8', '#b8a594', '#7a6f66', '#454346',
        '#333338', '#685e56', '#8d7f73', '#7f7267', '#524b46', '#2e2e33',
      ].map((hex, i) => (
        <span key={i} style={{ backgroundColor: hex }} />
      ))}
    </div>
  );
}

function PipelineToggleRow({
  label,
  description,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0">
        <p className="text-xs font-semibold text-[var(--ink-primary)]">{label}</p>
        <p className="mt-0.5 text-[11px] leading-snug text-[var(--ink-secondary)]">
          {description}
        </p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => {
          if (!disabled) onChange(!checked);
        }}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border ${
          disabled ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'
        }`}
        style={{
          backgroundColor: checked ? 'var(--accent-signal)' : 'var(--bg-subtle)',
          borderColor: checked ? 'var(--accent-signal)' : 'var(--border-hairline)',
        }}
      >
        <motion.span
          layout
          transition={SPRING_SNAPPY}
          aria-hidden="true"
          className="pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-xs"
          style={{
            marginLeft: checked ? '22px' : '3px',
          }}
        />
      </button>
    </div>
  );
}

function SpecCell({
  label,
  value,
  borderLeft = false,
  fullWidth = false,
}: {
  label: string;
  value: string;
  borderLeft?: boolean;
  fullWidth?: boolean;
}) {
  return (
    <div
      className={`px-3.5 py-2.5 ${borderLeft ? 'border-l border-[var(--border-hairline)]' : ''} ${
        fullWidth ? 'col-span-2' : ''
      }`}
    >
      <dt className="font-mono-tech text-[9px] font-semibold tracking-[0.1em] text-[var(--ink-secondary)] uppercase">
        {label}
      </dt>
      <dd className="font-mono-tech mt-0.5 text-xs font-semibold text-[var(--ink-primary)]">
        {value}
      </dd>
    </div>
  );
}
