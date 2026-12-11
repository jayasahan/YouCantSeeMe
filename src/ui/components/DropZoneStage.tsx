import { useRef, useState } from 'react';
import { motion } from 'motion/react';
import { AlertTriangle, ArrowUpRight, Film, Loader2, Upload } from 'lucide-react';
import type { EngineCapabilities } from '@/engine/types';
import { YCSM_LIMITS } from '@/engine/constants';
import { SPRING_DROPZONE, SPRING_SNAPPY } from '@/ui/motion';

interface DropZoneStageProps {
  capabilities: EngineCapabilities;
  isBusy: boolean;
  busyLabel: string | null;
  onSelectFile: (file: File) => void;
  onLoadSample: () => void;
}

const ZERO_FRICTION_BADGES = [
  'FREE',
  'NO ACCOUNT',
  'NO WATERMARK',
  '0 BYTES UPLOADED',
] as const;

export function DropZoneStage({
  capabilities,
  isBusy,
  busyLabel,
  onSelectFile,
  onLoadSample,
}: DropZoneStageProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [isDragging, setIsDragging] = useState(false);

  const acceptAttr = [
    ...YCSM_LIMITS.acceptedExtensions,
    ...YCSM_LIMITS.acceptedMimeTypes,
  ].join(',');

  const isDisabled = !capabilities.webCodecsSupported || isBusy;

  const handleOpenPicker = () => {
    if (isDisabled) return;
    fileInputRef.current?.click();
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) {
      onSelectFile(file);
    }
  };

  const handleDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (isDisabled) return;
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!isDisabled) {
      event.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (isDisabled) return;
    const file = event.dataTransfer.files?.[0];
    if (file) {
      onSelectFile(file);
    }
  };

  return (
    <section
      aria-labelledby="hero-heading"
      className="mx-auto max-w-[1400px] px-4 py-8 sm:px-6 sm:py-10 lg:px-8 lg:py-12"
    >
      {/* Swiss Asymmetric 12-Column Hero */}
      <div className="grid grid-cols-1 gap-6 border-b border-[var(--border-grid)] pb-8 lg:grid-cols-12 lg:items-end lg:gap-8">
        <div className="lg:col-span-8">
          <p className="font-mono-tech mb-3 text-[11px] font-semibold tracking-[0.14em] text-[var(--ink-secondary)] uppercase">
            <span style={{ color: 'var(--accent-signal)' }}>01</span> / BROWSER-LOCAL VIDEO FACE ANONYMIZATION
          </p>
          <h1
            id="hero-heading"
            className="text-[2.75rem] leading-[0.94] font-black tracking-[-0.045em] text-[var(--ink-primary)] sm:text-6xl lg:text-[4.5rem]"
          >
            You Can&apos;t See Me
            <span style={{ color: 'var(--accent-signal)' }}>.</span>
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-snug font-medium tracking-[-0.015em] text-[var(--ink-secondary)] sm:text-xl">
            People are not unpaid actors in someone else&apos;s content.
          </p>
        </div>

        <div className="flex flex-col justify-between gap-4 border-t border-[var(--border-hairline)] pt-4 lg:col-span-4 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">
          <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">
            Automatic, temporally smoothed facial anonymization that runs inside your browser with YuNet ONNX and hardware WebCodecs. Audio preserved. Zero server handoff.
          </p>
          <ul
            aria-label="Privacy guarantees"
            className="flex flex-wrap gap-1.5"
          >
            {ZERO_FRICTION_BADGES.map((badge) => (
              <li
                key={badge}
                className="font-mono-tech border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-semibold tracking-[0.08em] text-[var(--ink-primary)]"
              >
                {badge}
              </li>
            ))}
          </ul>
        </div>
      </div>

      {/* Browser Compatibility Callout if WebCodecs missing */}
      {!capabilities.webCodecsSupported && (
        <div
          role="alert"
          className="mt-6 border p-5"
          style={{
            borderColor: 'var(--accent-signal)',
            backgroundColor: 'var(--accent-signal-soft)',
          }}
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              className="mt-0.5 h-5 w-5 shrink-0"
              style={{ color: 'var(--accent-signal)' }}
              aria-hidden="true"
            />
            <div className="space-y-1.5">
              <h2 className="font-mono-tech text-xs font-bold tracking-[0.1em] text-[var(--ink-primary)] uppercase">
                WEBCODECS REQUIRED FOR LOCAL VIDEO PROCESSING
              </h2>
              <p className="text-sm text-[var(--ink-primary)]">
                {capabilities.unsupportedReason ??
                  'This browser does not support the WebCodecs API needed to decode and re-encode MP4 video locally without uploading to a server.'}
              </p>
              <p className="font-mono-tech text-xs text-[var(--ink-secondary)]">
                Supported browsers: Chrome 94+, Edge 94+, Safari 16.4+, Firefox 130+.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Magnetic Drag-and-Drop Zone */}
      <div className="mt-8">
        <input
          ref={fileInputRef}
          type="file"
          accept={acceptAttr}
          onChange={handleFileChange}
          className="sr-only"
          aria-label="Select video file to anonymize"
          disabled={isDisabled}
        />

        <motion.div
          animate={{
            scale: isDragging ? 1.012 : 1,
          }}
          transition={SPRING_DROPZONE}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onClick={handleOpenPicker}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              handleOpenPicker();
            }
          }}
          role="button"
          tabIndex={isDisabled ? -1 : 0}
          aria-disabled={isDisabled}
          aria-label="Drop MP4 video here or press Enter to select a file"
          className={`group relative overflow-hidden border ${
            isDisabled
              ? 'cursor-not-allowed opacity-55'
              : 'cursor-pointer'
          }`}
          style={{
            borderColor: isDragging
              ? 'var(--accent-signal)'
              : 'var(--border-grid)',
            backgroundColor: isDragging
              ? 'var(--accent-signal-soft)'
              : 'var(--bg-surface)',
          }}
        >
          {/* Swiss Corner Registration Ticks */}
          <CornerTick position="top-left" active={isDragging} />
          <CornerTick position="top-right" active={isDragging} />
          <CornerTick position="bottom-left" active={isDragging} />
          <CornerTick position="bottom-right" active={isDragging} />

          {/* Center Drop Canvas */}
          <div className="swiss-grid-bg flex min-h-[260px] flex-col items-center justify-center px-6 py-12 text-center sm:min-h-[300px] sm:py-16">
            <motion.div
              animate={{
                y: isDragging ? -4 : 0,
                scale: isDragging ? 1.08 : 1,
              }}
              transition={SPRING_SNAPPY}
              className="mb-5 flex h-14 w-14 items-center justify-center rounded-full border transition-colors"
              style={{
                borderColor: isDragging
                  ? 'var(--accent-signal)'
                  : 'var(--border-grid)',
                backgroundColor: isDragging
                  ? 'var(--accent-signal)'
                  : 'var(--bg-canvas)',
                color: isDragging ? '#FFFFFF' : 'var(--ink-primary)',
              }}
            >
              {isBusy ? (
                <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
              ) : (
                <Upload className="h-6 w-6" aria-hidden="true" />
              )}
            </motion.div>

            <h2 className="text-xl font-bold tracking-[-0.03em] text-[var(--ink-primary)] sm:text-2xl">
              {isBusy
                ? (busyLabel ?? 'Inspecting video locally…')
                : isDragging
                  ? 'Release to load locally'
                  : 'Drop MP4 here or click to select'}
            </h2>

            <p className="mt-2 max-w-md text-xs leading-relaxed text-[var(--ink-secondary)] sm:text-sm">
              {isBusy
                ? 'Reading container metadata and preparing instant AI frame preview in your browser.'
                : 'Your clip stays in local memory. Preview live face detection and customize blur strength before exporting.'}
            </p>

            {!isBusy && capabilities.webCodecsSupported && (
              <span className="font-mono-tech mt-5 inline-flex items-center gap-1.5 rounded-full border border-[var(--border-grid)] bg-[var(--bg-canvas)] px-4 py-1.5 text-[11px] font-semibold tracking-[0.08em] text-[var(--ink-primary)] uppercase transition-colors group-hover:bg-[var(--ink-primary)] group-hover:text-[var(--bg-canvas)]">
                BROWSE LOCAL FILES
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            )}
          </div>

          {/* Architectural Spec Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-4 py-2.5 sm:px-6">
            <span className="font-mono-tech text-[10px] font-semibold tracking-[0.1em] text-[var(--ink-primary)] uppercase sm:text-[11px]">
              ≤ 5 MIN · ≤ 4K UHD · ≤ 250 MB · AUDIO PRESERVED
            </span>
            <span className="font-mono-tech text-[10px] tracking-[0.08em] text-[var(--ink-secondary)] uppercase">
              OPFS DISK STREAMING · MP4 / MOV / WEBM → MP4
            </span>
          </div>
        </motion.div>

        {/* Secondary Action Row: Try Demo Clip */}
        <div className="mt-5 flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
          <div className="flex flex-wrap items-center gap-3">
            <motion.button
              type="button"
              whileTap={isDisabled ? undefined : { scale: 0.97 }}
              transition={SPRING_SNAPPY}
              disabled={isDisabled}
              onClick={onLoadSample}
              className="inline-flex items-center gap-2 rounded-full border border-[var(--border-grid)] bg-[var(--bg-surface)] px-4 py-2 text-xs font-semibold tracking-[-0.01em] text-[var(--ink-primary)] shadow-xs transition-colors hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Film className="h-3.5 w-3.5" style={{ color: 'var(--accent-signal)' }} aria-hidden="true" />
              )}
              <span>Try Demo Clip</span>
            </motion.button>
            <span className="text-xs text-[var(--ink-secondary)]">
              Generates a real browser-local test MP4 in one click — no clip needed.
            </span>
          </div>

          <span className="font-mono-tech text-[10px] tracking-[0.08em] text-[var(--ink-secondary)] uppercase">
            CLIENT-SIDE ONLY · 0 NETWORK EGRESS
          </span>
        </div>
      </div>
    </section>
  );
}

function CornerTick({
  position,
  active,
}: {
  position: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  active: boolean;
}) {
  const posClasses: Record<typeof position, string> = {
    'top-left': 'top-3 left-3 border-t-2 border-l-2',
    'top-right': 'top-3 right-3 border-t-2 border-r-2',
    'bottom-left': 'bottom-12 left-3 border-b-2 border-l-2',
    'bottom-right': 'bottom-12 right-3 border-b-2 border-r-2',
  };

  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute z-10 h-3.5 w-3.5 transition-colors ${posClasses[position]}`}
      style={{
        borderColor: active ? 'var(--accent-signal)' : 'var(--border-grid)',
      }}
    />
  );
}
