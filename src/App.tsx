import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { AlertCircle, CheckCircle2, RefreshCw, X } from 'lucide-react';
import {
  LocalWorkerEngine,
  ProcessingPausedError,
} from '@/engine/video/localWorkerEngine';
import { detectEngineCapabilities } from '@/engine/capabilities';
import { generateSampleVideo } from '@/engine/sampleGenerator';
import { DEFAULT_ANONYMIZATION_CONFIG } from '@/engine/constants';
import { buildOutputFileName } from '@/engine/video/guardrails';
import type { ChunkedJobManifest } from '@/engine/video/opfsJobStore';
import { computeExportBitrateBps } from '@/engine/video/qualityConfig';
import {
  CHUNKED_AUTO_THRESHOLD_SEC,
  DEFAULT_SEGMENT_DURATION_SEC,
  estimateStorageHeadroom,
  MIN_TAIL_SEGMENT_SEC,
  type StorageHeadroomEstimate,
} from '@/engine/video/segmentPlanner';
import type {
  AnonymizationConfig,
  AnonymizationResult,
  FramePreviewResult,
  GuardrailIssue,
  InferenceBackend,
  ProcessingProgress,
  VideoMetadata,
} from '@/engine/types';
import { HeaderBar, type ThemeMode } from '@/ui/components/HeaderBar';
import { StepRail, type AppStage } from '@/ui/components/StepRail';
import { DropZoneStage } from '@/ui/components/DropZoneStage';
import { CalibrateStage } from '@/ui/components/CalibrateStage';
import { ProcessingStage } from '@/ui/components/ProcessingStage';
import { ReviewExportStage } from '@/ui/components/ReviewExportStage';
import { PrivacyPromiseModal } from '@/ui/components/PrivacyPromiseModal';
import { UnsavedExportModal } from '@/ui/components/UnsavedExportModal';
import { stageVariants } from '@/ui/motion';

const THEME_STORAGE_KEY = 'ycsm-theme';

const INITIAL_PROGRESS: ProcessingProgress = {
  phase: 'loading-model',
  progress: 0,
  processedFrames: 0,
  estimatedTotalFrames: 0,
  currentFacesDetected: 0,
  activeMaskedTracks: 0,
  fps: 0,
  elapsedMs: 0,
  etaMs: null,
};

interface ErrorBannerState {
  message: string;
  retryAction?: () => void;
  retryLabel?: string;
}

interface PendingLeaveAction {
  destinationLabel: string;
  run: () => void;
}

function getInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage access errors in private contexts
  }
  return 'light';
}

function isCancellationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  return (
    error.name === 'AbortError' ||
    msg.includes('cancel') ||
    msg.includes('abort')
  );
}

interface SavePickerWindow {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{
      description?: string;
      accept: Record<string, string[]>;
    }>;
  }) => Promise<FileSystemFileHandle>;
}

function resolveSegmentDuration(durationSec: number, forceChunked: boolean): number {
  if (durationSec > CHUNKED_AUTO_THRESHOLD_SEC + MIN_TAIL_SEGMENT_SEC) {
    return DEFAULT_SEGMENT_DURATION_SEC;
  }
  return forceChunked ? 20 : DEFAULT_SEGMENT_DURATION_SEC;
}

export function App() {
  const capabilities = useMemo(() => detectEngineCapabilities(), []);
  const directSaveSupported = useMemo(
    () =>
      typeof window !== 'undefined' &&
      typeof (window as unknown as SavePickerWindow).showSaveFilePicker === 'function',
    [],
  );
  const engineRef = useRef<LocalWorkerEngine | null>(null);
  const originalUrlRef = useRef<string | null>(null);
  const outputUrlRef = useRef<string | null>(null);
  const cancelledByUserRef = useRef(false);

  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
  const [stage, setStage] = useState<AppStage>('input');
  const [backend, setBackend] = useState<InferenceBackend | null>(null);
  const [privacyModalOpen, setPrivacyModalOpen] = useState(false);

  const [isInputBusy, setIsInputBusy] = useState(false);
  const [inputBusyLabel, setInputBusyLabel] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<ErrorBannerState | null>(null);
  const [infoBanner, setInfoBanner] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [originalVideoUrl, setOriginalVideoUrl] = useState<string | null>(null);
  const [metadata, setMetadata] = useState<VideoMetadata | null>(null);
  const [issues, setIssues] = useState<GuardrailIssue[]>([]);
  const [config, setConfig] = useState<AnonymizationConfig>(
    DEFAULT_ANONYMIZATION_CONFIG,
  );
  const [forceChunkedMode, setForceChunkedMode] = useState(false);
  const [directSaveHandle, setDirectSaveHandle] = useState<FileSystemFileHandle | null>(
    null,
  );
  const [resumableCheckpoint, setResumableCheckpoint] =
    useState<ChunkedJobManifest | null>(null);
  const [storageHeadroom, setStorageHeadroom] =
    useState<StorageHeadroomEstimate | null>(null);

  const [progress, setProgress] = useState<ProcessingProgress>(INITIAL_PROGRESS);
  const [result, setResult] = useState<AnonymizationResult | null>(null);
  const [outputVideoUrl, setOutputVideoUrl] = useState<string | null>(null);
  const [hasDownloadedExport, setHasDownloadedExport] = useState(false);
  const [pendingLeaveAction, setPendingLeaveAction] =
    useState<PendingLeaveAction | null>(null);

  const revokeOriginalUrl = useCallback(() => {
    if (originalUrlRef.current) {
      URL.revokeObjectURL(originalUrlRef.current);
      originalUrlRef.current = null;
    }
    setOriginalVideoUrl(null);
  }, []);

  const revokeOutputUrl = useCallback(() => {
    if (outputUrlRef.current) {
      URL.revokeObjectURL(outputUrlRef.current);
      outputUrlRef.current = null;
    }
    setOutputVideoUrl(null);
  }, []);

  // Sync theme token attribute & browser chrome theme-color
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', theme === 'dark' ? '#0A0A0B' : '#F5F5F0');
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage access errors
    }
  }, [theme]);

  // Eagerly initialize LocalWorkerEngine on mount so YuNet warms up in background
  useEffect(() => {
    const engine = new LocalWorkerEngine();
    engineRef.current = engine;
    let active = true;

    engine
      .init()
      .then((detectedBackend) => {
        if (active) setBackend(detectedBackend);
      })
      .catch((err) => {
        if (!active) return;
        setErrorBanner({
          message:
            err instanceof Error
              ? `Could not initialize local AI engine: ${err.message}`
              : 'Could not initialize local AI engine.',
        });
      });

    return () => {
      active = false;
      engine.dispose();
      engineRef.current = null;
      if (originalUrlRef.current) {
        URL.revokeObjectURL(originalUrlRef.current);
        originalUrlRef.current = null;
      }
      if (outputUrlRef.current) {
        URL.revokeObjectURL(outputUrlRef.current);
        outputUrlRef.current = null;
      }
    };
  }, []);

  // Warn before accidental browser tab close / reload during processing or unsaved export
  useEffect(() => {
    const shouldWarn =
      stage === 'processing' || (stage === 'review' && Boolean(result) && !hasDownloadedExport);
    if (!shouldWarn) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [stage, result, hasDownloadedExport]);

  // Check for saved OPFS checkpoints and estimate disk headroom whenever on Stage 02 Calibrate
  useEffect(() => {
    if (stage !== 'calibrate' || !selectedFile || !metadata) {
      return;
    }

    let active = true;
    const engine = engineRef.current;
    const segLen = resolveSegmentDuration(metadata.durationSec, forceChunkedMode);

    if (engine) {
      void engine
        .checkResumableJob(selectedFile, config, segLen)
        .then((manifest) => {
          if (active) setResumableCheckpoint(manifest);
        })
        .catch(() => {
          if (active) setResumableCheckpoint(null);
        });
    }

    const downscale = Boolean(config.downscaleTo1080p);
    const outW =
      downscale && Math.max(metadata.displayWidth, metadata.displayHeight) > 1920
        ? metadata.displayWidth >= metadata.displayHeight
          ? 1920
          : Math.round((metadata.displayWidth / metadata.displayHeight) * 1920)
        : metadata.displayWidth;
    const outH =
      downscale && Math.max(metadata.displayWidth, metadata.displayHeight) > 1920
        ? metadata.displayHeight > metadata.displayWidth
          ? 1920
          : Math.round((metadata.displayHeight / metadata.displayWidth) * 1920)
        : metadata.displayHeight;

    const estBitrate = computeExportBitrateBps({
      quality: config.exportQuality ?? 'match-source',
      sourceBitrateBps: metadata.averageBitrateBps,
      sourceWidth: metadata.displayWidth,
      sourceHeight: metadata.displayHeight,
      outputWidth: outW,
      outputHeight: outH,
      fps: metadata.fps || 30,
    });

    void estimateStorageHeadroom(
      selectedFile.size,
      estBitrate,
      metadata.durationSec,
      Boolean(directSaveHandle),
    ).then((est) => {
      if (active) setStorageHeadroom(est);
    });

    return () => {
      active = false;
    };
  }, [stage, selectedFile, metadata, config, forceChunkedMode, directSaveHandle]);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  }, []);

  const triggerExportDownload = useCallback(() => {
    if (!outputVideoUrl || !result) return;
    const anchor = document.createElement('a');
    anchor.href = outputVideoUrl;
    anchor.download = result.outputFileName;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setHasDownloadedExport(true);
  }, [outputVideoUrl, result]);

  const performResetToInput = useCallback(() => {
    setPendingLeaveAction(null);
    setErrorBanner(null);
    setInfoBanner(null);
    setHasDownloadedExport(false);
    revokeOutputUrl();
    revokeOriginalUrl();
    engineRef.current?.cleanupTemp?.();
    setResult(null);
    setSelectedFile(null);
    setMetadata(null);
    setIssues([]);
    setDirectSaveHandle(null);
    setResumableCheckpoint(null);
    setStorageHeadroom(null);
    setForceChunkedMode(false);
    setConfig((prev) =>
      prev.exemptProfiles && prev.exemptProfiles.length > 0
        ? { ...prev, exemptProfiles: [] }
        : prev,
    );
    setProgress(INITIAL_PROGRESS);
    setStage('input');
  }, [revokeOriginalUrl, revokeOutputUrl]);

  const performReconfigure = useCallback(() => {
    setPendingLeaveAction(null);
    setErrorBanner(null);
    setInfoBanner(null);
    setHasDownloadedExport(false);
    revokeOutputUrl();
    engineRef.current?.cleanupTemp?.();
    setResult(null);
    setProgress(INITIAL_PROGRESS);
    setStage('calibrate');
  }, [revokeOutputUrl]);

  const guardUnsavedLeave = useCallback(
    (destinationLabel: string, action: () => void) => {
      if (stage === 'review' && result && !hasDownloadedExport) {
        setPendingLeaveAction({ destinationLabel, run: action });
        return;
      }
      action();
    },
    [stage, result, hasDownloadedExport],
  );

  const handleResetToInput = useCallback(() => {
    if (stage === 'processing') return;
    guardUnsavedLeave('Upload Another', performResetToInput);
  }, [stage, guardUnsavedLeave, performResetToInput]);

  const handleReconfigure = useCallback(() => {
    if (stage === 'processing') return;
    guardUnsavedLeave('Re-configure', performReconfigure);
  }, [stage, guardUnsavedLeave, performReconfigure]);

  const handleSelectFile = useCallback(
    async (file: File) => {
      const engine = engineRef.current;
      if (!engine) return;

      setErrorBanner(null);
      setInfoBanner(null);
      setIsInputBusy(true);
      setInputBusyLabel(`Inspecting "${file.name}" locally…`);

      try {
        const inspected = await engine.inspectVideo(file);
        revokeOutputUrl();
        revokeOriginalUrl();

        const nextUrl = URL.createObjectURL(file);
        originalUrlRef.current = nextUrl;

        setSelectedFile(file);
        setOriginalVideoUrl(nextUrl);
        setMetadata(inspected.metadata);
        setIssues(inspected.issues);
        setDirectSaveHandle(null);
        setResumableCheckpoint(null);
        setStorageHeadroom(null);
        setForceChunkedMode(false);
        setConfig((prev) =>
          prev.exemptProfiles && prev.exemptProfiles.length > 0
            ? { ...prev, exemptProfiles: [] }
            : prev,
        );
        setResult(null);
        setStage('calibrate');
      } catch (err) {
        setErrorBanner({
          message:
            err instanceof Error
              ? `Failed to read video: ${err.message}`
              : 'Could not inspect the selected video file.',
          retryAction: () => {
            void handleSelectFile(file);
          },
          retryLabel: 'Retry Inspect',
        });
      } finally {
        setIsInputBusy(false);
        setInputBusyLabel(null);
      }
    },
    [revokeOriginalUrl, revokeOutputUrl],
  );

  const handleLoadSample = useCallback(async () => {
    setErrorBanner(null);
    setIsInputBusy(true);
    setInputBusyLabel('Synthesizing local demo MP4 in browser…');

    try {
      const sampleFile = await generateSampleVideo();
      await handleSelectFile(sampleFile);
    } catch (err) {
      setIsInputBusy(false);
      setInputBusyLabel(null);
      setErrorBanner({
        message:
          err instanceof Error
            ? `Could not generate demo clip: ${err.message}`
            : 'Could not generate local demo clip.',
        retryAction: () => {
          void handleLoadSample();
        },
        retryLabel: 'Retry Demo',
      });
    }
  }, [handleSelectFile]);

  const handlePreviewFrame = useCallback(
    async (
      bitmap: ImageBitmap,
      previewConfig: AnonymizationConfig,
    ): Promise<FramePreviewResult> => {
      const engine = engineRef.current;
      if (!engine) {
        bitmap.close();
        throw new Error('Local worker engine is not ready.');
      }
      const res = await engine.previewFrame(bitmap, previewConfig);
      setBackend(res.backendUsed);
      return res;
    },
    [],
  );

  const handlePickDirectSaveFile = useCallback(async () => {
    const picker = (window as unknown as SavePickerWindow).showSaveFilePicker;
    if (!picker || !metadata) return;
    try {
      const handle = await picker({
        suggestedName: buildOutputFileName(metadata.fileName),
        types: [
          {
            description: 'MP4 Video',
            accept: { 'video/mp4': ['.mp4'] },
          },
        ],
      });
      setDirectSaveHandle(handle);
    } catch (err) {
      // User canceled the native file picker — ignore cleanly
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setErrorBanner({
        message:
          err instanceof Error
            ? `Could not open direct save picker: ${err.message}`
            : 'Could not open direct save file picker.',
      });
    }
  }, [metadata]);

  const handleDiscardCheckpoint = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !selectedFile || !metadata) return;
    const segLen = resolveSegmentDuration(metadata.durationSec, forceChunkedMode);
    await engine.discardResumableJob(selectedFile, config, segLen);
    setResumableCheckpoint(null);
    setInfoBanner(null);
  }, [selectedFile, metadata, config, forceChunkedMode]);

  const handleStartProcessing = useCallback(
    async (options?: { startFresh?: boolean }) => {
      const engine = engineRef.current;
      if (!engine || !selectedFile) return;

      setErrorBanner(null);
      setInfoBanner(null);
      revokeOutputUrl();
      setResult(null);
      cancelledByUserRef.current = false;
      setProgress({
        ...INITIAL_PROGRESS,
        estimatedTotalFrames: metadata?.estimatedFrameCount ?? 0,
      });
      setStage('processing');

      const durationSec = metadata?.durationSec ?? 0;
      const segmentDurationSec = resolveSegmentDuration(durationSec, forceChunkedMode);

      try {
        const output = await engine.processVideo(
          selectedFile,
          config,
          (nextProgress) => {
            setProgress(nextProgress);
          },
          metadata ?? undefined,
          {
            segmentDurationSec,
            forceChunked: forceChunkedMode,
            startFresh: options?.startFresh,
            directSaveHandle,
          },
        );

        if (cancelledByUserRef.current) {
          return;
        }

        const nextOutputUrl = URL.createObjectURL(output.outputBlob);
        outputUrlRef.current = nextOutputUrl;
        setBackend(output.report.backendUsed);
        setHasDownloadedExport(Boolean(output.report.directSavedToDisk));
        setResumableCheckpoint(null);
        setResult(output);
        setOutputVideoUrl(nextOutputUrl);
        setStage('review');
      } catch (err) {
        if (err instanceof ProcessingPausedError) {
          setStage('calibrate');
          setInfoBanner(
            err.completedSegments > 0
              ? `Paused after ${err.completedSegments} of ${err.totalSegments} parts — progress saved locally in OPFS. Resume anytime.`
              : 'Paused before Part 1 finished — click Anonymize Locally when ready to restart.',
          );
          return;
        }
        if (cancelledByUserRef.current || isCancellationError(err)) {
          setStage('calibrate');
          return;
        }
        setStage('calibrate');
        setErrorBanner({
          message:
            err instanceof Error
              ? `Local processing error: ${err.message}`
              : 'An unexpected error occurred during local video processing.',
          retryAction: () => {
            void handleStartProcessing(options);
          },
          retryLabel: 'Retry Processing',
        });
      }
    },
    [selectedFile, config, metadata, forceChunkedMode, directSaveHandle, revokeOutputUrl],
  );

  const handlePauseProcessing = useCallback(() => {
    engineRef.current?.pause();
  }, []);

  const handleCancelProcessing = useCallback(() => {
    cancelledByUserRef.current = true;
    engineRef.current?.cancel();
    setResumableCheckpoint(null);
    setStage('calibrate');
  }, []);

  const handleStepNavigation = useCallback(
    (target: AppStage) => {
      if (stage === 'processing') return;
      if (target === 'input') {
        handleResetToInput();
      } else if (target === 'calibrate' && selectedFile && metadata) {
        handleReconfigure();
      }
    },
    [stage, selectedFile, metadata, handleResetToInput, handleReconfigure],
  );

  return (
    <MotionConfig reducedMotion="user">
      <div className="flex min-h-dvh flex-col bg-[var(--bg-canvas)] text-[var(--ink-primary)]">
        <HeaderBar
          theme={theme}
          onToggleTheme={handleToggleTheme}
          backend={backend}
          canResetHome={stage !== 'processing' && stage !== 'input'}
          onResetHome={handleResetToInput}
          onOpenPrivacyModal={() => setPrivacyModalOpen(true)}
        />

        <StepRail currentStage={stage} onSelectStage={handleStepNavigation} />

        {/* Dismissible Brutalist Error Banner */}
        <AnimatePresence>
          {errorBanner && (
            <motion.div
              key="error-banner"
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              role="alert"
              className="mx-auto mt-4 w-full max-w-[1400px] px-4 sm:px-6 lg:px-8"
            >
              <div
                className="flex flex-wrap items-center justify-between gap-3 border px-4 py-3 text-xs"
                style={{
                  borderColor: 'var(--accent-signal)',
                  backgroundColor: 'var(--accent-signal-soft)',
                }}
              >
                <div className="flex items-center gap-2.5">
                  <AlertCircle
                    className="h-4 w-4 shrink-0"
                    style={{ color: 'var(--accent-signal)' }}
                    aria-hidden="true"
                  />
                  <span className="font-medium text-[var(--ink-primary)]">
                    {errorBanner.message}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {errorBanner.retryAction && (
                    <button
                      type="button"
                      onClick={() => {
                        const action = errorBanner.retryAction;
                        setErrorBanner(null);
                        action?.();
                      }}
                      className="font-mono-tech inline-flex items-center gap-1 border border-[var(--border-grid)] bg-[var(--bg-surface)] px-2.5 py-1 text-[10px] font-bold tracking-[0.06em] text-[var(--ink-primary)] uppercase hover:bg-[var(--bg-subtle)]"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      {errorBanner.retryLabel ?? 'Retry'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setErrorBanner(null)}
                    aria-label="Dismiss error notification"
                    className="flex h-6 w-6 items-center justify-center rounded-full text-[var(--ink-secondary)] hover:bg-black/10 hover:text-[var(--ink-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Dismissible Info Banner (Pause / Checkpoint Notice) */}
        <AnimatePresence>
          {infoBanner && !errorBanner && (
            <motion.div
              key="info-banner"
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              role="status"
              className="mx-auto mt-4 w-full max-w-[1400px] px-4 sm:px-6 lg:px-8"
            >
              <div
                className="flex flex-wrap items-center justify-between gap-3 border px-4 py-3 text-xs"
                style={{
                  borderColor: 'var(--accent-ok)',
                  backgroundColor: 'var(--accent-ok-soft)',
                }}
              >
                <div className="flex items-center gap-2.5">
                  <CheckCircle2
                    className="h-4 w-4 shrink-0"
                    style={{ color: 'var(--accent-ok)' }}
                    aria-hidden="true"
                  />
                  <span className="font-medium text-[var(--ink-primary)]">
                    {infoBanner}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setInfoBanner(null)}
                  aria-label="Dismiss status notification"
                  className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--ink-secondary)] hover:bg-black/10 hover:text-[var(--ink-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Main 4-Stage Workspace */}
        <main className="flex-1">
          <AnimatePresence mode="wait">
            {stage === 'input' && (
              <motion.div
                key="stage-input"
                variants={stageVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                <DropZoneStage
                  capabilities={capabilities}
                  isBusy={isInputBusy}
                  busyLabel={inputBusyLabel}
                  onSelectFile={(file) => {
                    void handleSelectFile(file);
                  }}
                  onLoadSample={() => {
                    void handleLoadSample();
                  }}
                />
              </motion.div>
            )}

            {stage === 'calibrate' && originalVideoUrl && metadata && (
              <motion.div
                key="stage-calibrate"
                variants={stageVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                <CalibrateStage
                  videoUrl={originalVideoUrl}
                  metadata={metadata}
                  issues={issues}
                  config={config}
                  resumableCheckpoint={resumableCheckpoint}
                  storageHeadroom={storageHeadroom}
                  directSaveSupported={directSaveSupported}
                  directSaveFileName={directSaveHandle?.name ?? null}
                  forceChunkedMode={forceChunkedMode}
                  onToggleForceChunked={setForceChunkedMode}
                  onPickDirectSaveFile={() => {
                    void handlePickDirectSaveFile();
                  }}
                  onClearDirectSaveFile={() => setDirectSaveHandle(null)}
                  onDiscardCheckpoint={() => {
                    void handleDiscardCheckpoint();
                  }}
                  onChangeConfig={setConfig}
                  onPreviewFrame={handlePreviewFrame}
                  onStartProcessing={(opts) => {
                    void handleStartProcessing(opts);
                  }}
                  onChangeVideo={handleResetToInput}
                />
              </motion.div>
            )}

            {stage === 'processing' && metadata && (
              <motion.div
                key="stage-processing"
                variants={stageVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                <ProcessingStage
                  fileName={metadata.fileName}
                  progress={progress}
                  onPause={handlePauseProcessing}
                  onCancel={handleCancelProcessing}
                />
              </motion.div>
            )}

            {stage === 'review' &&
              originalVideoUrl &&
              outputVideoUrl &&
              metadata &&
              result && (
                <motion.div
                  key="stage-review"
                  variants={stageVariants}
                  initial="initial"
                  animate="animate"
                  exit="exit"
                >
                  <ReviewExportStage
                    originalUrl={originalVideoUrl}
                    outputUrl={outputVideoUrl}
                    metadata={metadata}
                    result={result}
                    hasDownloaded={hasDownloadedExport}
                    onDownload={triggerExportDownload}
                    onReconfigure={handleReconfigure}
                    onProcessAnother={handleResetToInput}
                  />
                </motion.div>
              )}
          </AnimatePresence>
        </main>

        {/* Architectural Footer */}
        <footer className="border-t border-[var(--border-hairline)] bg-[var(--bg-surface)]">
          <div className="mx-auto flex max-w-[1400px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
            <span className="font-mono-tech text-[10px] tracking-[0.1em] text-[var(--ink-secondary)] uppercase">
              YCSM. — YOUR CONTENT. THEIR PRIVACY.
            </span>
            <div className="flex flex-wrap items-center gap-3 sm:gap-4">
              <span className="font-mono-tech hidden text-[10px] tracking-[0.08em] text-[var(--ink-secondary)] uppercase md:inline">
                FREE · NO ACCOUNT · NO WATERMARK · 100% BROWSER-LOCAL
              </span>
              <a
                href="https://github.com/jayasahan/YouCantSeeMe"
                target="_blank"
                rel="noopener noreferrer"
                className="font-mono-tech text-[10px] font-semibold tracking-[0.08em] text-[var(--ink-secondary)] uppercase underline-offset-4 hover:text-[var(--ink-primary)] hover:underline"
              >
                GitHub
              </a>
              <a
                href="https://github.com/jayasahan/YouCantSeeMe/issues/new"
                target="_blank"
                rel="noopener noreferrer"
                className="font-mono-tech text-[10px] font-semibold tracking-[0.08em] text-[var(--ink-secondary)] uppercase underline-offset-4 hover:text-[var(--ink-primary)] hover:underline"
              >
                Feedback / Report Issue
              </a>
            </div>
          </div>
        </footer>

        <PrivacyPromiseModal
          open={privacyModalOpen}
          onClose={() => setPrivacyModalOpen(false)}
        />

        <UnsavedExportModal
          open={Boolean(pendingLeaveAction && result)}
          fileName={result?.outputFileName ?? ''}
          fileSizeBytes={result?.report.outputSizeBytes ?? 0}
          destinationLabel={pendingLeaveAction?.destinationLabel ?? 'Continue'}
          onDownloadAndContinue={() => {
            triggerExportDownload();
            const action = pendingLeaveAction;
            setPendingLeaveAction(null);
            // Allow browser download dispatch to kick off before revoking the blob URL
            window.setTimeout(() => {
              action?.run();
            }, 150);
          }}
          onDiscardAndContinue={() => {
            const action = pendingLeaveAction;
            setPendingLeaveAction(null);
            action?.run();
          }}
          onCancel={() => setPendingLeaveAction(null)}
        />
      </div>
    </MotionConfig>
  );
}

export default App;
