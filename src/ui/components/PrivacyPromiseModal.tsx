import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CheckCircle2, Cpu, HardDrive, Lock, ShieldAlert, Trash2, X } from 'lucide-react';
import {
  clearAllYcsmStorage,
  getYcsmStorageUsageBytes,
} from '@/engine/video/opfsJobStore';
import { formatBytes } from '@/ui/format';
import { modalBackdropVariants, modalDialogVariants } from '@/ui/motion';

interface PrivacyPromiseModalProps {
  open: boolean;
  onClose: () => void;
}

const ETHICAL_PRINCIPLES = [
  {
    index: '01',
    title: 'Bystander Consent First',
    detail: 'People passing through public spaces are not unpaid actors in someone else’s content.',
  },
  {
    index: '02',
    title: 'Zero Server Uploads',
    detail: 'Your video bytes never touch a remote server, CDN bucket, or third-party inference API.',
  },
  {
    index: '03',
    title: 'Free & Watermark-Free',
    detail: 'Basic respect for bystander privacy should never be gated behind paywalls or forced branding.',
  },
  {
    index: '04',
    title: 'No Account, No Tracking',
    detail: 'Zero sign-up walls, zero telemetry beacons, and zero retention of footage or metadata.',
  },
  {
    index: '05',
    title: 'Conservative Recall Defaults',
    detail: 'Balanced strength with temporal Kalman coasting prioritizes catching faces over cosmetic minimalism.',
  },
  {
    index: '06',
    title: 'Transparent Verification',
    detail: 'Sampled post-mask checks and coasted tracks are surfaced as clickable timestamps for human inspection.',
  },
  {
    index: '07',
    title: 'Honest Limitations',
    detail: 'We explicitly state what facial blurring can and cannot protect so creators make informed choices.',
  },
] as const;

export function PrivacyPromiseModal({ open, onClose }: PrivacyPromiseModalProps) {
  const [cacheBytes, setCacheBytes] = useState<number | null>(null);
  const [isClearingCache, setIsClearingCache] = useState(false);
  const [cacheClearedMsg, setCacheClearedMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setCacheClearedMsg(null);
    let active = true;
    void getYcsmStorageUsageBytes().then((bytes) => {
      if (active) setCacheBytes(bytes);
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      active = false;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  const handleClearCache = async () => {
    setIsClearingCache(true);
    try {
      const { clearedBytes } = await clearAllYcsmStorage();
      const remaining = await getYcsmStorageUsageBytes();
      setCacheBytes(remaining);
      setCacheClearedMsg(
        clearedBytes > 0 ? `Cleared ${formatBytes(clearedBytes)}` : 'Cache already empty',
      );
    } finally {
      setIsClearingCache(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="privacy-modal-backdrop"
          variants={modalBackdropVariants}
          initial="initial"
          animate="animate"
          exit="exit"
          onClick={onClose}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-md sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-labelledby="privacy-modal-title"
        >
          <motion.div
            variants={modalDialogVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            onClick={(event) => event.stopPropagation()}
            className="brutal-border flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden bg-[var(--bg-surface)] shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-4 border-b border-[var(--border-grid)] px-5 py-4 sm:px-6">
              <div>
                <p
                  className="font-mono-tech text-[10px] font-bold tracking-[0.14em] uppercase"
                  style={{ color: 'var(--accent-signal)' }}
                >
                  YCSM ETHICAL CHARTER &amp; ARCHITECTURE
                </p>
                <h2
                  id="privacy-modal-title"
                  className="mt-1 text-xl font-bold tracking-[-0.03em] text-[var(--ink-primary)] sm:text-2xl"
                >
                  Your Content. Their Privacy.
                </h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close Ethics and Privacy dialog"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] text-[var(--ink-secondary)] transition-colors hover:border-[var(--border-grid)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Scrollable Body */}
            <div className="space-y-5 overflow-y-auto px-5 py-5 sm:px-6">
              {/* Zero-Upload Local Stack */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3.5">
                  <div className="flex items-center gap-2">
                    <Lock className="h-4 w-4" style={{ color: 'var(--accent-ok)' }} aria-hidden="true" />
                    <span className="font-mono-tech text-[11px] font-bold tracking-[0.08em] uppercase">
                      100% LOCAL EXECUTION
                    </span>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
                    Demuxing, neural face detection, temporal tracking, masking, and MP4 encoding run strictly inside an isolated browser Web Worker.
                  </p>
                </div>

                <div className="border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3.5">
                  <div className="flex items-center gap-2">
                    <Cpu className="h-4 w-4 text-[var(--ink-primary)]" aria-hidden="true" />
                    <span className="font-mono-tech text-[11px] font-bold tracking-[0.08em] uppercase">
                      YUNET ~227 KB ONNX
                    </span>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
                    Powered by the open-source YuNet ONNX face detector via ONNX Runtime Web (Multi-Threaded WASM SIMD) and native hardware WebCodecs.
                  </p>
                </div>
              </div>

              {/* Local OPFS Cache & Checkpoints Control */}
              <div className="flex flex-wrap items-center justify-between gap-3 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] p-3.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <HardDrive className="h-4 w-4 text-[var(--ink-primary)]" aria-hidden="true" />
                    <span className="font-mono-tech text-[11px] font-bold tracking-[0.08em] uppercase">
                      LOCAL BROWSER STORAGE (OPFS)
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">
                    Used solely for temporary disk streaming and paused long-video checkpoints on this device. Auto-purged after 24 hours.
                  </p>
                  <p className="font-mono-tech mt-1 text-[10px] font-semibold tracking-[0.06em] text-[var(--ink-primary)] uppercase">
                    CURRENT USAGE: {cacheBytes === null ? 'MEASURING…' : formatBytes(cacheBytes)}
                    {cacheClearedMsg ? ` · ${cacheClearedMsg}` : ''}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isClearingCache}
                  onClick={() => void handleClearCache()}
                  className="font-mono-tech inline-flex shrink-0 cursor-pointer items-center gap-1.5 border border-[var(--border-grid)] bg-[var(--bg-surface)] px-3 py-1.5 text-[10px] font-bold tracking-[0.08em] text-[var(--ink-primary)] uppercase transition-colors hover:bg-[var(--bg-subtle)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {cacheClearedMsg ? (
                    <CheckCircle2 className="h-3.5 w-3.5" style={{ color: 'var(--accent-ok)' }} aria-hidden="true" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {isClearingCache ? 'Clearing…' : 'Clear Local Cache'}
                </button>
              </div>

              {/* 7 Ethical Principles */}
              <div>
                <h3 className="font-mono-tech mb-2.5 text-[11px] font-bold tracking-[0.12em] text-[var(--ink-secondary)] uppercase">
                  SEVEN ETHICAL PRINCIPLES
                </h3>
                <ol className="divide-y divide-[var(--border-hairline)] border border-[var(--border-hairline)]">
                  {ETHICAL_PRINCIPLES.map((item) => (
                    <li
                      key={item.index}
                      className="grid grid-cols-[2.25rem_1fr] items-baseline gap-2 px-3.5 py-2.5 text-xs"
                    >
                      <span
                        className="font-mono-tech text-[11px] font-bold"
                        style={{ color: 'var(--accent-signal)' }}
                      >
                        {item.index}
                      </span>
                      <div>
                        <span className="font-semibold text-[var(--ink-primary)]">
                          {item.title}
                        </span>
                        <span className="mx-1.5 text-[var(--ink-secondary)]">—</span>
                        <span className="text-[var(--ink-secondary)]">{item.detail}</span>
                      </div>
                    </li>
                  ))}
                </ol>
              </div>

              {/* Mandatory Limitation Disclosure */}
              <div
                className="border p-4"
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
                  <div className="space-y-1 text-xs leading-relaxed">
                    <p className="font-mono-tech font-bold tracking-[0.08em] text-[var(--ink-primary)] uppercase">
                      DISCLOSURE OF LIMITATIONS
                    </p>
                    <p className="text-[var(--ink-primary)]">
                      Facial blurring reduces identification risk but does not guarantee complete anonymity. Distinctive clothing, tattoos, voice, gait, license plates, or brief reflections may still identify individuals. Always review your exported video before publishing.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-5 py-3 sm:px-6">
              <span className="font-mono-tech text-[10px] tracking-[0.08em] text-[var(--ink-secondary)] uppercase">
                OPEN PRIVACY STANDARD · ZERO TELEMETRY
              </span>
              <button
                type="button"
                onClick={onClose}
                className="font-mono-tech rounded-full bg-[var(--ink-primary)] px-4 py-1.5 text-[11px] font-semibold tracking-[0.08em] text-[var(--bg-canvas)] uppercase transition-opacity hover:opacity-85"
              >
                UNDERSTOOD
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
