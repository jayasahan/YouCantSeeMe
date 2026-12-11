import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  CheckCircle2,
  Download,
  Flag,
  MoveHorizontal,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  AnonymizationResult,
  FlaggedTimestamp,
  VideoMetadata,
} from '@/engine/types';
import {
  formatBackendLabel,
  formatBitrate,
  formatBytes,
  formatTimestamp,
} from '@/ui/format';
import { SPRING_SNAPPY } from '@/ui/motion';

type CompareMode = 'split' | 'anonymized' | 'original';

interface ReviewExportStageProps {
  originalUrl: string;
  outputUrl: string;
  metadata: VideoMetadata;
  result: AnonymizationResult;
  hasDownloaded: boolean;
  onDownload: () => void;
  onReconfigure: () => void;
  onProcessAnother: () => void;
}

const COMPARE_MODES: readonly { id: CompareMode; label: string }[] = [
  { id: 'split', label: 'Split Wipe' },
  { id: 'anonymized', label: 'Anonymized' },
  { id: 'original', label: 'Original' },
] as const;

const FLAG_REASON_LABEL: Record<FlaggedTimestamp['reason'], string> = {
  'coasted-track': 'COASTED',
  'low-confidence': 'LOW CONF',
  'verification-residual': 'CHECK',
};

export function ReviewExportStage({
  originalUrl,
  outputUrl,
  metadata,
  result,
  hasDownloaded,
  onDownload,
  onReconfigure,
  onProcessAnother,
}: ReviewExportStageProps) {
  const originalVideoRef = useRef<HTMLVideoElement | null>(null);
  const outputVideoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);

  const [mode, setMode] = useState<CompareMode>('split');
  const [splitPct, setSplitPct] = useState<number>(52);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(Math.max(metadata.durationSec, 0.1));

  const { report } = result;

  // Keep original & anonymized videos tightly synchronized during playback
  useEffect(() => {
    let rafId = 0;
    const syncTick = () => {
      const outVid = outputVideoRef.current;
      const origVid = originalVideoRef.current;
      if (outVid) {
        setCurrentTime(outVid.currentTime);
        if (origVid && Math.abs(origVid.currentTime - outVid.currentTime) > 0.12) {
          origVid.currentTime = outVid.currentTime;
        }
      }
      if (isPlaying) {
        rafId = window.requestAnimationFrame(syncTick);
      }
    };

    if (isPlaying) {
      rafId = window.requestAnimationFrame(syncTick);
    }
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [isPlaying]);

  const seekBoth = useCallback(
    (targetSec: number, pauseAfter = false) => {
      const outVid = outputVideoRef.current;
      const origVid = originalVideoRef.current;
      const maxDur =
        outVid && Number.isFinite(outVid.duration) && outVid.duration > 0
          ? outVid.duration
          : duration;
      const clamped = Math.max(0, Math.min(targetSec, maxDur));

      if (outVid) {
        if (pauseAfter) outVid.pause();
        outVid.currentTime = clamped;
      }
      if (origVid) {
        if (pauseAfter) origVid.pause();
        origVid.currentTime = clamped;
      }
      if (pauseAfter) {
        setIsPlaying(false);
      }
      setCurrentTime(clamped);
    },
    [duration],
  );

  const togglePlay = async () => {
    const outVid = outputVideoRef.current;
    const origVid = originalVideoRef.current;
    if (!outVid || !origVid) return;

    if (isPlaying) {
      outVid.pause();
      origVid.pause();
      setIsPlaying(false);
      return;
    }

    // Restart cleanly if at the end
    if (outVid.ended || outVid.currentTime >= (outVid.duration || duration) - 0.05) {
      outVid.currentTime = 0;
      origVid.currentTime = 0;
    } else if (Math.abs(origVid.currentTime - outVid.currentTime) > 0.08) {
      origVid.currentTime = outVid.currentTime;
    }

    try {
      await outVid.play();
    } catch (err) {
      // Autoplay restriction with audio: fall back to muted playback rather than stalling
      if (err instanceof DOMException && err.name === 'NotAllowedError' && !outVid.muted) {
        outVid.muted = true;
        setIsMuted(true);
        try {
          await outVid.play();
        } catch {
          outVid.pause();
          origVid.pause();
          setIsPlaying(false);
          return;
        }
      } else {
        outVid.pause();
        origVid.pause();
        setIsPlaying(false);
        return;
      }
    }

    setIsPlaying(true);
    origVid.play().catch(() => {
      // Original comparison track may still be seeking; syncTick will align it
    });
  };

  const toggleMute = () => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    if (outputVideoRef.current) {
      outputVideoRef.current.muted = nextMuted;
    }
  };

  const updateSplitFromClientX = useCallback((clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const rawPct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPct(Math.max(0, Math.min(100, rawPct)));
  }, []);

  const handleDividerPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (mode !== 'split') return;
    event.preventDefault();
    isDraggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    updateSplitFromClientX(event.clientX);
  };

  const handleDividerPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (!isDraggingRef.current) return;
    updateSplitFromClientX(event.clientX);
  };

  const handleDividerPointerUp = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleDividerKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 10 : 2;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSplitPct((prev) => Math.max(0, prev - step));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSplitPct((prev) => Math.min(100, prev + step));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSplitPct(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setSplitPct(100);
    }
  };

  // Keyboard shortcuts: Space (play/pause), M (mute), 1/2/3 (view mode), ArrowLeft/Right (seek or Shift+wipe)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.getAttribute('role') === 'slider')
      ) {
        return;
      }

      if (event.key === ' ') {
        if (target?.tagName === 'BUTTON') return;
        event.preventDefault();
        void togglePlay();
      } else if (event.key === 'm' || event.key === 'M') {
        if (!report.audioPreserved) return;
        event.preventDefault();
        toggleMute();
      } else if (event.key === '1') {
        setMode('split');
      } else if (event.key === '2') {
        setMode('anonymized');
      } else if (event.key === '3') {
        setMode('original');
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        if (event.shiftKey) {
          setSplitPct((prev) => Math.max(0, prev - 5));
        } else {
          seekBoth(Math.max(0, currentTime - 1));
        }
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        if (event.shiftKey) {
          setSplitPct((prev) => Math.min(100, prev + 5));
        } else {
          seekBoth(Math.min(duration, currentTime + 1));
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const verificationPct =
    report.verificationSamplesChecked > 0
      ? `${Math.round(report.verificationPassRate * 100)}%`
      : 'SKIPPED';

  return (
    <section
      aria-labelledby="review-heading"
      className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8"
    >
      {/* Header Row */}
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3 border-b border-[var(--border-hairline)] pb-4">
        <div>
          <p className="font-mono-tech text-[11px] font-semibold tracking-[0.12em] text-[var(--ink-secondary)] uppercase">
            <span style={{ color: 'var(--accent-ok)' }}>04</span> / VERIFY &amp; EXPORT READY
          </p>
          <h1
            id="review-heading"
            className="mt-1 truncate text-xl font-bold tracking-[-0.03em] text-[var(--ink-primary)] sm:text-2xl"
          >
            {result.outputFileName}
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <span
            className="font-mono-tech inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[10px] font-bold tracking-[0.08em] uppercase"
            style={{
              backgroundColor: 'var(--accent-ok-soft)',
              color: 'var(--accent-ok)',
            }}
          >
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            {report.directSavedToDisk
              ? 'SAVED DIRECTLY TO DISK'
              : 'LOCAL EXPORT COMPLETE'}{' '}
            · {formatBytes(report.outputSizeBytes)}
          </span>
        </div>
      </div>

      {/* 12-Column Review Studio */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
        {/* LEFT 8 COLS: Synchronized Before / After Split-Wipe Player */}
        <div className="brutal-border flex flex-col overflow-hidden bg-[var(--bg-surface)] lg:col-span-8">
          <div
            ref={stageRef}
            className="relative flex min-h-[280px] select-none items-center justify-center overflow-hidden bg-[#09090B] sm:min-h-[420px] lg:min-h-[480px]"
          >
            {/* Base Video: Original (always muted to prevent echo) */}
            <video
              ref={originalVideoRef}
              src={originalUrl}
              muted
              playsInline
              preload="auto"
              aria-label="Original unmasked video"
              className="h-full max-h-[540px] w-full object-contain"
              style={{
                opacity: mode === 'anonymized' ? 0 : 1,
              }}
            />

            {/* Top Video: Anonymized Output (carries preserved audio) */}
            <video
              ref={outputVideoRef}
              src={outputUrl}
              muted={isMuted}
              playsInline
              preload="auto"
              onLoadedMetadata={(event) => {
                const d = event.currentTarget.duration;
                if (Number.isFinite(d) && d > 0) setDuration(d);
              }}
              onTimeUpdate={(event) => {
                if (!isPlaying) setCurrentTime(event.currentTarget.currentTime);
              }}
              onEnded={() => {
                setIsPlaying(false);
                originalVideoRef.current?.pause();
              }}
              aria-label="Anonymized output video"
              className="pointer-events-none absolute inset-0 h-full max-h-[540px] w-full object-contain"
              style={{
                opacity: mode === 'original' ? 0 : 1,
                clipPath:
                  mode === 'split'
                    ? `inset(0 ${100 - splitPct}% 0 0)`
                    : 'inset(0 0 0 0)',
              }}
            />

            {/* Frosted Top-Center Mode Switch */}
            <div
              role="radiogroup"
              aria-label="Comparison view mode"
              className="glass-pill absolute top-3 left-1/2 z-30 flex -translate-x-1/2 items-center rounded-full border border-white/15 p-1"
              style={{ backgroundColor: 'var(--glass-video-bg)' }}
            >
              {COMPARE_MODES.map((item) => {
                const active = mode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setMode(item.id)}
                    className={`relative rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                      active ? 'text-[#111111]' : 'text-white/80 hover:text-white'
                    }`}
                  >
                    {active && (
                      <motion.span
                        layoutId="review-mode-pill"
                        transition={SPRING_SNAPPY}
                        className="absolute inset-0 rounded-full bg-[#F5F5F0]"
                        aria-hidden="true"
                      />
                    )}
                    <span className="relative z-10">{item.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Frosted Corner Labels */}
            {(mode === 'anonymized' || (mode === 'split' && splitPct > 12)) && (
              <span
                className="glass-pill pointer-events-none absolute bottom-3 left-3 z-20 rounded-full border border-white/15 px-2.5 py-1 font-mono-tech text-[10px] font-bold tracking-[0.1em] text-white uppercase"
                style={{ backgroundColor: 'var(--glass-video-bg)' }}
              >
                AFTER (YCSM)
              </span>
            )}

            {(mode === 'original' || (mode === 'split' && splitPct < 88)) && (
              <span
                className="glass-pill pointer-events-none absolute right-3 bottom-3 z-20 rounded-full border border-white/15 px-2.5 py-1 font-mono-tech text-[10px] font-bold tracking-[0.1em] text-white/90 uppercase"
                style={{ backgroundColor: 'var(--glass-video-bg)' }}
              >
                BEFORE
              </span>
            )}

            {/* Draggable Swiss Hairline & iOS Circular Handle */}
            {mode === 'split' && (
              <div
                role="slider"
                tabIndex={0}
                aria-label="Before and after split wipe position"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(splitPct)}
                onPointerDown={handleDividerPointerDown}
                onPointerMove={handleDividerPointerMove}
                onPointerUp={handleDividerPointerUp}
                onPointerCancel={handleDividerPointerUp}
                onKeyDown={handleDividerKeyDown}
                className="group absolute top-0 bottom-0 z-30 flex w-9 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus:outline-none"
                style={{ left: `${splitPct}%` }}
              >
                {/* Crisp Swiss Hairline */}
                <span
                  aria-hidden="true"
                  className="pointer-events-none h-full w-[1.5px] bg-white/90 shadow-[0_0_8px_rgba(0,0,0,0.65)]"
                />
                {/* Tactile iOS Frosted Circular Handle */}
                <span
                  aria-hidden="true"
                  className="glass-pill pointer-events-none absolute flex h-9 w-9 items-center justify-center rounded-full border border-white/60 bg-black/55 text-white shadow-lg transition-transform group-hover:scale-110 group-focus-visible:ring-2 group-focus-visible:ring-[var(--accent-signal)]"
                >
                  <MoveHorizontal className="h-4 w-4" />
                </span>
              </div>
            )}
          </div>

          {/* Unified Transport Bar */}
          <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => void togglePlay()}
                aria-label={isPlaying ? 'Pause comparison playback' : 'Play comparison playback'}
                className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[var(--border-grid)] bg-[var(--ink-primary)] text-[var(--bg-canvas)] transition-transform duration-100 hover:opacity-85 active:scale-90"
              >
                {isPlaying ? (
                  <Pause className="h-4 w-4 fill-current" aria-hidden="true" />
                ) : (
                  <Play className="ml-0.5 h-4 w-4 fill-current" aria-hidden="true" />
                )}
              </button>

              <span className="font-mono-tech w-14 shrink-0 text-xs font-semibold text-[var(--ink-primary)]">
                {formatTimestamp(currentTime)}
              </span>

              {/* Timeline Scrubber with Flagged Checkpoint Ticks */}
              <div className="relative flex flex-1 items-center">
                <input
                  type="range"
                  min={0}
                  max={duration}
                  step={0.05}
                  value={currentTime}
                  onChange={(event) => seekBoth(Number(event.target.value))}
                  aria-label="Seek comparison video timeline"
                  className="ycsm-range relative z-10 w-full"
                />
                {report.flaggedTimestamps.map((ts, idx) => {
                  const pctPos = Math.max(
                    0,
                    Math.min(100, (ts.timestampSec / Math.max(duration, 0.1)) * 100),
                  );
                  return (
                    <span
                      key={`${ts.timestampSec}-${idx}`}
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 h-2.5 w-1 -translate-y-1/2 rounded-full"
                      style={{
                        left: `${pctPos}%`,
                        backgroundColor: 'var(--accent-warn)',
                      }}
                    />
                  );
                })}
              </div>

              <span className="font-mono-tech w-14 shrink-0 text-right text-xs text-[var(--ink-secondary)]">
                {formatTimestamp(duration)}
              </span>

              <button
                type="button"
                onClick={toggleMute}
                disabled={!report.audioPreserved}
                aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] bg-[var(--bg-surface)] text-[var(--ink-primary)] transition-colors hover:border-[var(--border-grid)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isMuted || !report.audioPreserved ? (
                  <VolumeX className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
            <div className="mt-2.5 hidden items-center justify-between border-t border-[var(--border-hairline)] pt-2 sm:flex">
              <span className="font-mono-tech text-[9px] tracking-[0.08em] text-[var(--ink-secondary)] uppercase">
                SPACE PLAY/PAUSE · M MUTE · 1/2/3 VIEW · ←/→ SEEK · SHIFT+←/→ WIPE
              </span>
              <span className="font-mono-tech text-[9px] tracking-[0.08em] text-[var(--ink-secondary)] uppercase">
                SYNCHRONIZED DUAL PLAYBACK
              </span>
            </div>
          </div>
        </div>

        {/* RIGHT 4 COLS: Privacy Verification Report Card + Export Actions */}
        <aside
          aria-label="Privacy verification report and export actions"
          className="space-y-4 lg:col-span-4"
        >
          {/* Verification Telemetry Card */}
          <div className="brutal-border bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-4 py-2.5">
              <span className="font-mono-tech text-[10px] font-bold tracking-[0.12em] text-[var(--ink-primary)] uppercase">
                PRIVACY VERIFICATION REPORT
              </span>
              <span className="font-mono-tech text-[10px] font-semibold text-[var(--ink-secondary)]">
                {formatBackendLabel(report.backendUsed)}
                {report.blurEngine === 'webgl2' ? ' · WEBGL2' : ''}
                {report.storageMode
                  ? ` · ${
                      report.storageMode === 'disk'
                        ? 'DISK'
                        : report.storageMode === 'opfs'
                          ? 'OPFS'
                          : 'RAM'
                    }`
                  : ''}
                {report.segmentsProcessed && report.segmentsProcessed > 1
                  ? ` · ${report.segmentsProcessed} PARTS`
                  : ''}
              </span>
            </div>

            <dl className="grid grid-cols-2 divide-y divide-[var(--border-hairline)]">
              <ReportCell
                label="FRAMES MASKED"
                value={`${report.framesWithFaces} / ${report.totalFramesProcessed}`}
              />
              <ReportCell
                label="PEAK FACES"
                value={`${report.maxSimultaneousFaces}`}
                borderLeft
              />
              <ReportCell
                label="UNIQUE TRACKS"
                value={`${report.uniqueTracksCreated}`}
                sub={
                  report.exemptedTracksCount && report.exemptedTracksCount > 0
                    ? `${report.exemptedTracksCount} EXEMPT SHARP`
                    : undefined
                }
              />
              <ReportCell
                label="PROCESSING SPEED"
                value={`${report.realtimeMultiplier.toFixed(1)}×`}
                sub={`${report.averageFps.toFixed(1)} fps`}
                borderLeft
              />
              <ReportCell
                label="AUDIO PRESERVED"
                value={report.audioPreserved ? 'YES' : 'NONE'}
                sub={
                  report.outputBitrateBps
                    ? `OUT ${formatBitrate(report.outputBitrateBps)}`
                    : undefined
                }
              />
              <ReportCell
                label="VERIFICATION PASS"
                value={verificationPct}
                sub={
                  report.verificationSamplesChecked > 0
                    ? `${report.verificationSamplesChecked} SAMPLED`
                    : undefined
                }
                borderLeft
              />
            </dl>
          </div>

          {/* Review Checkpoints */}
          <div className="brutal-border bg-[var(--bg-surface)] p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono-tech text-[10px] font-bold tracking-[0.12em] text-[var(--ink-primary)] uppercase">
                REVIEW CHECKPOINTS
              </span>
              <span className="font-mono-tech text-[10px] text-[var(--ink-secondary)]">
                {report.flaggedTimestamps.length} FLAGGED
              </span>
            </div>

            {report.flaggedTimestamps.length > 0 ? (
              <>
                <p className="mt-1.5 text-xs text-[var(--ink-secondary)]">
                  Click any timestamp to jump the player and visually verify mask coverage:
                </p>
                <div className="mt-2.5 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                  {report.flaggedTimestamps.map((ts, index) => (
                    <button
                      key={`${ts.timestampSec}-${ts.reason}-${index}`}
                      type="button"
                      onClick={() => seekBoth(ts.timestampSec, true)}
                      className="font-mono-tech inline-flex items-center gap-1.5 border px-2 py-1 text-[10px] font-semibold transition-colors hover:opacity-85"
                      style={{
                        borderColor: 'var(--accent-warn)',
                        backgroundColor: 'var(--accent-warn-soft)',
                        color: 'var(--ink-primary)',
                      }}
                    >
                      <Flag
                        className="h-2.5 w-2.5 shrink-0"
                        style={{ color: 'var(--accent-warn)' }}
                        aria-hidden="true"
                      />
                      <span>
                        {formatTimestamp(ts.timestampSec)} · {FLAG_REASON_LABEL[ts.reason]}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <div
                className="mt-2.5 flex items-center gap-2 border px-3 py-2"
                style={{
                  borderColor: 'var(--accent-ok)',
                  backgroundColor: 'var(--accent-ok-soft)',
                }}
              >
                <CheckCircle2
                  className="h-4 w-4 shrink-0"
                  style={{ color: 'var(--accent-ok)' }}
                  aria-hidden="true"
                />
                <span className="font-mono-tech text-[11px] font-bold tracking-[0.06em] text-[var(--ink-primary)]">
                  ALL SAMPLED FRAMES VERIFIED
                </span>
              </div>
            )}
          </div>

          {/* Mandatory Ethical Disclosure Box */}
          <div
            className="border p-3.5"
            style={{
              borderColor: 'var(--accent-warn)',
              backgroundColor: 'var(--accent-warn-soft)',
            }}
          >
            <div className="flex items-start gap-2.5">
              <ShieldAlert
                className="mt-0.5 h-4 w-4 shrink-0"
                style={{ color: 'var(--accent-warn)' }}
                aria-hidden="true"
              />
              <p className="text-xs leading-relaxed text-[var(--ink-primary)]">
                Facial blurring reduces identification risk but does not guarantee complete anonymity. Please review your exported video before publishing.
              </p>
            </div>
          </div>

          {/* Export Actions */}
          <div className="space-y-2.5 pt-1">
            <button
              type="button"
              onClick={onDownload}
              className="font-mono-tech flex w-full cursor-pointer items-center justify-between px-4 py-3.5 text-xs font-bold tracking-[0.1em] text-white uppercase shadow-sm transition-transform duration-100 hover:opacity-95 active:scale-[0.98]"
              style={{
                backgroundColor: hasDownloaded
                  ? 'var(--accent-ok)'
                  : 'var(--accent-signal)',
              }}
            >
              <span className="inline-flex items-center gap-2">
                {hasDownloaded || report.directSavedToDisk ? (
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Download className="h-4 w-4" aria-hidden="true" />
                )}
                {report.directSavedToDisk
                  ? 'SAVED DIRECTLY TO DISK — DOWNLOAD COPY'
                  : hasDownloaded
                    ? 'SAVED — DOWNLOAD AGAIN'
                    : 'DOWNLOAD MP4'}
              </span>
              <span className="opacity-90">{formatBytes(report.outputSizeBytes)}</span>
            </button>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onReconfigure}
                className="font-mono-tech inline-flex cursor-pointer items-center justify-center gap-1.5 border border-[var(--border-grid)] bg-[var(--bg-surface)] px-3 py-2.5 text-[10px] font-semibold tracking-[0.06em] text-[var(--ink-primary)] uppercase hover:bg-[var(--bg-subtle)]"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                Re-configure
              </button>
              <button
                type="button"
                onClick={onProcessAnother}
                className="font-mono-tech inline-flex cursor-pointer items-center justify-center gap-1.5 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2.5 text-[10px] font-semibold tracking-[0.06em] text-[var(--ink-primary)] uppercase hover:border-[var(--border-grid)] hover:bg-[var(--bg-subtle)]"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Another Video
              </button>
            </div>
          </div>
        </aside>
      </div>
    </section>
  );
}

function ReportCell({
  label,
  value,
  sub,
  borderLeft = false,
}: {
  label: string;
  value: string;
  sub?: string;
  borderLeft?: boolean;
}) {
  return (
    <div
      className={`px-3.5 py-2.5 ${
        borderLeft ? 'border-l border-[var(--border-hairline)]' : ''
      }`}
    >
      <dt className="font-mono-tech text-[9px] font-bold tracking-[0.1em] text-[var(--ink-secondary)] uppercase">
        {label}
      </dt>
      <dd className="font-mono-tech mt-0.5 text-sm font-bold text-[var(--ink-primary)]">
        {value}
      </dd>
      {sub && (
        <p className="font-mono-tech text-[9px] text-[var(--ink-secondary)] uppercase">
          {sub}
        </p>
      )}
    </div>
  );
}
