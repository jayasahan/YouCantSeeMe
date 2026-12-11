import { useEffect, useRef } from 'react';
import { motion } from 'motion/react';
import { Cpu, Pause, RefreshCw, ShieldCheck, Square } from 'lucide-react';
import type { ProcessingProgress } from '@/engine/types';
import { formatEta } from '@/ui/format';
import { SPRING_FLUID, SPRING_SNAPPY } from '@/ui/motion';

interface ProcessingStageProps {
  fileName: string;
  progress: ProcessingProgress;
  onCancel: () => void;
  onPause?: () => void;
}

const PHASE_LABELS: Record<ProcessingProgress['phase'], string> = {
  'loading-model': 'LOADING YUNET MODEL',
  demuxing: 'DEMUXING MP4',
  scanning: 'PASS 1/2 · SCANNING & SMOOTHING TRACKS',
  processing: 'MASKING & ENCODING VIDEO',
  stitching: 'STITCHING SEGMENTS & UNCUT AUDIO (LOSSLESS)',
  finalizing: 'FINALIZING MP4 STREAM',
};

export function ProcessingStage({
  fileName,
  progress,
  onCancel,
  onPause,
}: ProcessingStageProps) {
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastBitmapRef = useRef<ImageBitmap | null>(null);
  const hasDrawnFrameRef = useRef(false);

  // Draw incoming worker previewBitmap and close any previously held bitmap
  useEffect(() => {
    const incoming = progress.previewBitmap;
    if (!incoming || incoming === lastBitmapRef.current) return;

    const canvas = previewCanvasRef.current;
    if (canvas) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        if (canvas.width !== incoming.width || canvas.height !== incoming.height) {
          canvas.width = incoming.width;
          canvas.height = incoming.height;
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(incoming, 0, 0, canvas.width, canvas.height);
        hasDrawnFrameRef.current = true;
      }
    }

    if (lastBitmapRef.current) {
      lastBitmapRef.current.close();
    }
    lastBitmapRef.current = incoming;
  }, [progress.previewBitmap]);

  // Ensure last bitmap is closed on unmount
  useEffect(() => {
    return () => {
      if (lastBitmapRef.current) {
        lastBitmapRef.current.close();
        lastBitmapRef.current = null;
      }
    };
  }, []);

  const pct = Math.max(0, Math.min(100, Math.round(progress.progress * 100)));
  const phaseLabel = PHASE_LABELS[progress.phase];
  const segInfo = progress.segmentInfo;
  const isChunkedRun = Boolean(segInfo && segInfo.totalSegments > 1);
  const canPauseNow = Boolean(onPause && isChunkedRun && progress.phase !== 'stitching');

  return (
    <section
      aria-labelledby="processing-heading"
      className="mx-auto max-w-3xl px-4 py-8 sm:px-6 sm:py-12"
    >
      <div className="brutal-border overflow-hidden bg-[var(--bg-surface)]">
        {/* Top Instrument Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2 overflow-hidden">
            <span
              className="font-mono-tech text-[11px] font-bold tracking-[0.12em]"
              style={{ color: 'var(--accent-signal)' }}
            >
              03
            </span>
            <h1
              id="processing-heading"
              className="font-mono-tech truncate text-xs font-semibold tracking-[0.08em] text-[var(--ink-primary)] uppercase"
            >
              {fileName}
            </h1>
          </div>
          <span className="font-mono-tech text-[10px] font-semibold tracking-[0.1em] text-[var(--ink-secondary)] uppercase">
            LOCAL WORKER PIPELINE
          </span>
        </div>

        {/* Live Miniature Worker Preview Viewport */}
        <div className="relative flex aspect-video max-h-[340px] w-full items-center justify-center bg-[#09090B]">
          <canvas
            ref={previewCanvasRef}
            aria-label="Live anonymized video frame streaming from browser worker"
            className="h-full w-full object-contain"
          />

          {!progress.previewBitmap && !hasDrawnFrameRef.current && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-[#F5F5F0]/65">
              <Cpu className="h-6 w-6 animate-pulse" aria-hidden="true" />
              <span className="font-mono-tech text-[11px] tracking-[0.12em] uppercase">
                {phaseLabel}…
              </span>
            </div>
          )}

          {/* Frosted Processing Badge */}
          <div
            className="glass-pill absolute top-3 left-3 flex items-center gap-2 rounded-full border border-white/15 px-3 py-1.5 text-[#F5F5F0]"
            style={{ backgroundColor: 'var(--glass-video-bg)' }}
          >
            <span className="relative flex h-2 w-2" aria-hidden="true">
              <span
                className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75"
                style={{ backgroundColor: 'var(--accent-signal)' }}
              />
              <span
                className="relative inline-flex h-2 w-2 rounded-full"
                style={{ backgroundColor: 'var(--accent-signal)' }}
              />
            </span>
            <span className="font-mono-tech text-[10px] font-semibold tracking-[0.1em] uppercase">
              PROCESSING IN BROWSER WORKER
            </span>
          </div>

          {/* Active Track Pill */}
          <div
            className="glass-pill absolute right-3 bottom-3 rounded-full border border-white/15 px-3 py-1 text-[#F5F5F0]"
            style={{ backgroundColor: 'var(--glass-video-bg)' }}
          >
            <span className="font-mono-tech text-[10px] font-semibold tracking-[0.08em] uppercase">
              {progress.activeMaskedTracks}{' '}
              {progress.activeMaskedTracks === 1 ? 'TRACK' : 'TRACKS'} MASKED
            </span>
          </div>
        </div>

        {/* Oversized Tabular Percentage + Swiss Progress Bar */}
        <div className="px-5 py-6 sm:px-6">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div className="flex items-baseline gap-1">
              <span
                className="tabular-nums text-5xl leading-none font-black tracking-[-0.05em] text-[var(--ink-primary)] sm:text-6xl"
                role="status"
                aria-live="polite"
              >
                {pct}%
              </span>
            </div>
            <div className="text-right">
              <p
                className="font-mono-tech text-xs font-bold tracking-[0.12em] uppercase"
                style={{ color: 'var(--accent-signal)' }}
              >
                {phaseLabel}
              </p>
              <p className="font-mono-tech mt-0.5 text-[11px] text-[var(--ink-secondary)]">
                0 BYTES UPLOADED · HARDWARE WEBCODECS
              </p>
            </div>
          </div>

          {/* Crisp Swiss Progress Track */}
          <div
            role="progressbar"
            aria-label="Video anonymization progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="relative mt-5 h-3 w-full overflow-hidden border border-[var(--border-grid)] bg-[var(--bg-subtle)]"
          >
            <motion.div
              initial={{ width: 0 }}
              animate={{ width: `${pct}%` }}
              transition={SPRING_FLUID}
              className="h-full"
              style={{ backgroundColor: 'var(--accent-signal)' }}
            />
            {/* Quarter Registration Ticks */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 left-1/4 w-px bg-[var(--border-hairline)]"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 left-1/2 w-px bg-[var(--border-hairline)]"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 left-3/4 w-px bg-[var(--border-hairline)]"
            />
          </div>

          {/* Swiss Multi-Segment Progress Bar & Memory Reclamation Badges */}
          {isChunkedRun && segInfo && (
            <div className="mt-4 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono-tech text-[10px] font-bold tracking-[0.1em] text-[var(--ink-primary)] uppercase">
                  {progress.phase === 'stitching'
                    ? `STITCHING ALL ${segInfo.totalSegments} PARTS`
                    : `PART ${segInfo.currentSegment} / ${segInfo.totalSegments}`}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono-tech inline-flex items-center gap-1 border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[9px] font-bold tracking-[0.08em] text-[var(--ink-primary)] uppercase">
                    <RefreshCw className="h-2.5 w-2.5" aria-hidden="true" />
                    RAM FLUSHED {segInfo.memoryFlushes}×
                  </span>
                  {segInfo.wakeLockActive && (
                    <span
                      className="font-mono-tech inline-flex items-center gap-1 px-2 py-0.5 text-[9px] font-bold tracking-[0.08em] uppercase"
                      style={{
                        backgroundColor: 'var(--accent-ok-soft)',
                        color: 'var(--accent-ok)',
                      }}
                    >
                      <ShieldCheck className="h-2.5 w-2.5" aria-hidden="true" />
                      WAKE LOCK ACTIVE
                    </span>
                  )}
                </div>
              </div>

              <div
                aria-label={`Completed ${segInfo.completedSegments} of ${segInfo.totalSegments} video segments`}
                className="mt-2.5 grid gap-1"
                style={{
                  gridTemplateColumns: `repeat(${Math.min(segInfo.totalSegments, 30)}, minmax(0, 1fr))`,
                }}
              >
                {Array.from({ length: segInfo.totalSegments }, (_, idx) => {
                  const isDone = idx < segInfo.completedSegments;
                  const isActive =
                    progress.phase !== 'stitching' && idx === segInfo.currentSegment - 1;
                  return (
                    <div
                      key={`seg-cell-${idx}`}
                      title={`Part ${idx + 1} of ${segInfo.totalSegments}: ${
                        isDone ? 'Completed & Flushed' : isActive ? 'Processing' : 'Queued'
                      }`}
                      className={`h-2 border border-[var(--border-hairline)] transition-colors ${
                        isActive ? 'animate-pulse' : ''
                      }`}
                      style={{
                        backgroundColor: isDone
                          ? 'var(--accent-ok)'
                          : isActive
                            ? 'var(--accent-signal)'
                            : 'var(--bg-subtle)',
                      }}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {/* 4-Cell Brutalist Monospace Telemetry Grid */}
          <dl className="mt-6 grid grid-cols-2 divide-y divide-[var(--border-hairline)] border border-[var(--border-grid)] sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <TelemetryCell
              label="FRAMES"
              value={
                progress.estimatedTotalFrames > 0
                  ? `${progress.processedFrames} / ${progress.estimatedTotalFrames}`
                  : `${progress.processedFrames}`
              }
            />
            <TelemetryCell
              label="FACES MASKED"
              value={`${progress.currentFacesDetected} LIVE`}
              subValue={`${progress.activeMaskedTracks} ACTIVE`}
            />
            <TelemetryCell
              label="SPEED (FPS)"
              value={progress.fps > 0 ? `${progress.fps.toFixed(1)}` : '—'}
              subValue="FRAMES / SEC"
            />
            <TelemetryCell
              label="EST. REMAINING"
              value={formatEta(progress.etaMs)}
              subValue={`${Math.round(progress.elapsedMs / 1000)}s ELAPSED`}
            />
          </dl>

          {/* Footer Actions: Pause & Save / Cancel Processing */}
          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-[var(--ink-secondary)]">
                {isChunkedRun
                  ? 'Completed parts are checkpointed locally to OPFS after each RAM flush.'
                  : 'Keep this tab open while frames are encoded locally.'}
              </span>
              {!isChunkedRun && segInfo?.wakeLockActive && (
                <span
                  className="font-mono-tech inline-flex items-center gap-1 px-2 py-0.5 text-[9px] font-bold tracking-[0.08em] uppercase"
                  style={{
                    backgroundColor: 'var(--accent-ok-soft)',
                    color: 'var(--accent-ok)',
                  }}
                >
                  <ShieldCheck className="h-2.5 w-2.5" aria-hidden="true" />
                  WAKE LOCK
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {canPauseNow && (
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.97 }}
                  transition={SPRING_SNAPPY}
                  onClick={onPause}
                  className="font-mono-tech inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-grid)] bg-[var(--bg-surface)] px-4 py-2 text-[11px] font-semibold tracking-[0.08em] text-[var(--ink-primary)] uppercase transition-colors hover:bg-[var(--bg-subtle)]"
                >
                  <Pause className="h-3 w-3 fill-current" aria-hidden="true" />
                  Pause &amp; Save Progress
                </motion.button>
              )}

              <motion.button
                type="button"
                whileTap={{ scale: 0.97 }}
                transition={SPRING_SNAPPY}
                onClick={onCancel}
                className="font-mono-tech inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-grid)] bg-[var(--bg-canvas)] px-4 py-2 text-[11px] font-semibold tracking-[0.08em] text-[var(--ink-primary)] uppercase transition-colors hover:border-[var(--accent-signal)] hover:bg-[var(--accent-signal)] hover:text-white"
              >
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                Cancel Processing
              </motion.button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function TelemetryCell({
  label,
  value,
  subValue,
}: {
  label: string;
  value: string;
  subValue?: string;
}) {
  return (
    <div className="bg-[var(--bg-canvas)] px-3.5 py-3">
      <dt className="font-mono-tech text-[9px] font-bold tracking-[0.12em] text-[var(--ink-secondary)] uppercase">
        {label}
      </dt>
      <dd className="font-mono-tech mt-1 text-base font-bold text-[var(--ink-primary)]">
        {value}
      </dd>
      {subValue && (
        <p className="font-mono-tech mt-0.5 text-[9px] tracking-[0.08em] text-[var(--ink-secondary)] uppercase">
          {subValue}
        </p>
      )}
    </div>
  );
}
