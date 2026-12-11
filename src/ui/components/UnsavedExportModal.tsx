import { useEffect } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertTriangle, Download, Trash2, X } from 'lucide-react';
import { formatBytes } from '@/ui/format';
import { modalBackdropVariants, modalDialogVariants } from '@/ui/motion';

interface UnsavedExportModalProps {
  open: boolean;
  fileName: string;
  fileSizeBytes: number;
  destinationLabel: string;
  onDownloadAndContinue: () => void;
  onDiscardAndContinue: () => void;
  onCancel: () => void;
}

export function UnsavedExportModal({
  open,
  fileName,
  fileSizeBytes,
  destinationLabel,
  onDownloadAndContinue,
  onDiscardAndContinue,
  onCancel,
}: UnsavedExportModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="unsaved-export-backdrop"
          variants={modalBackdropVariants}
          initial="initial"
          animate="animate"
          exit="exit"
          onClick={onCancel}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-md sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-labelledby="unsaved-export-title"
          aria-describedby="unsaved-export-desc"
        >
          <motion.div
            variants={modalDialogVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            onClick={(event) => event.stopPropagation()}
            className="brutal-border w-full max-w-md overflow-hidden bg-[var(--bg-surface)] shadow-2xl"
          >
            {/* Header */}
            <div className="flex items-start justify-between gap-4 border-b border-[var(--border-grid)] px-5 py-4">
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className="mt-0.5 h-5 w-5 shrink-0"
                  style={{ color: 'var(--accent-warn)' }}
                  aria-hidden="true"
                />
                <div>
                  <p
                    className="font-mono-tech text-[10px] font-bold tracking-[0.14em] uppercase"
                    style={{ color: 'var(--accent-warn)' }}
                  >
                    UNSAVED LOCAL EXPORT
                  </p>
                  <h2
                    id="unsaved-export-title"
                    className="mt-0.5 text-lg font-bold tracking-[-0.03em] text-[var(--ink-primary)]"
                  >
                    Save your video before leaving?
                  </h2>
                </div>
              </div>
              <button
                type="button"
                onClick={onCancel}
                aria-label="Stay on export screen"
                className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:border-[var(--border-grid)] hover:bg-[var(--bg-subtle)] hover:text-[var(--ink-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Body */}
            <div className="space-y-4 px-5 py-4">
              <p
                id="unsaved-export-desc"
                className="text-xs leading-relaxed text-[var(--ink-secondary)]"
              >
                Your anonymized video hasn&apos;t been downloaded yet. Because YCSM runs 100% locally with zero server storage, leaving will permanently clear this export from browser memory.
              </p>

              <div className="flex items-center justify-between gap-2 border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3.5 py-2.5">
                <span className="font-mono-tech truncate text-xs font-semibold text-[var(--ink-primary)]">
                  {fileName}
                </span>
                <span className="font-mono-tech shrink-0 text-[11px] font-semibold text-[var(--ink-secondary)]">
                  {formatBytes(fileSizeBytes)}
                </span>
              </div>

              {/* Actions */}
              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  onClick={onDownloadAndContinue}
                  className="font-mono-tech flex w-full cursor-pointer items-center justify-center gap-2 px-4 py-3 text-xs font-bold tracking-[0.1em] text-white uppercase shadow-sm transition-transform duration-100 hover:opacity-95 active:scale-[0.98]"
                  style={{ backgroundColor: 'var(--accent-signal)' }}
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  <span>Download MP4 &amp; {destinationLabel}</span>
                </button>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={onDiscardAndContinue}
                    className="font-mono-tech inline-flex cursor-pointer items-center justify-center gap-1.5 border border-[var(--border-grid)] bg-[var(--bg-surface)] px-3 py-2.5 text-[10px] font-semibold tracking-[0.06em] text-[var(--ink-primary)] uppercase hover:bg-[var(--bg-subtle)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Discard &amp; Leave</span>
                  </button>
                  <button
                    type="button"
                    onClick={onCancel}
                    className="font-mono-tech inline-flex cursor-pointer items-center justify-center border border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-3 py-2.5 text-[10px] font-semibold tracking-[0.06em] text-[var(--ink-secondary)] uppercase hover:border-[var(--border-grid)] hover:text-[var(--ink-primary)]"
                  >
                    Stay Here
                  </button>
                </div>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
