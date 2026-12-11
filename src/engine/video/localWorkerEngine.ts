import type {
  AnonymizationConfig,
  AnonymizationResult,
  FlaggedTimestamp,
  FramePreviewResult,
  GuardrailIssue,
  InferenceBackend,
  PrivacyReport,
  ProcessingProgress,
  VideoAnonymizerEngine,
  VideoMetadata,
} from '../types';
import { ScreenWakeLockController } from '../wakeLock';
import { buildOutputFileName } from './guardrails';
import {
  deleteJob,
  isOpfsJobsAvailable,
  loadJobManifest,
  purgeExpiredJobs,
  saveJobManifest,
  type ChunkedJobManifest,
  type CompletedSegmentMeta,
} from './opfsJobStore';
import { cleanupOpfsTempFiles } from './opfsStream';
import {
  computeJobFingerprint,
  DEFAULT_SEGMENT_DURATION_SEC,
  planVideoSegments,
  shouldUseChunkedProcessing,
} from './segmentPlanner';
import type { WorkerRequest, WorkerResponse } from './workerProtocol';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  onProgress?: (progress: ProcessingProgress) => void;
}

export class ProcessingCancelledError extends Error {
  public readonly code = 'CANCELLED';

  constructor(message = 'Video anonymization was canceled.') {
    super(message);
    this.name = 'ProcessingCancelledError';
  }
}

export class ProcessingPausedError extends Error {
  public readonly code = 'PAUSED';
  public readonly completedSegments: number;
  public readonly totalSegments: number;

  constructor(completedSegments: number, totalSegments: number) {
    super(
      `Paused after ${completedSegments} of ${totalSegments} segments. Progress is saved locally — resume anytime.`,
    );
    this.name = 'ProcessingPausedError';
    this.completedSegments = completedSegments;
    this.totalSegments = totalSegments;
  }
}

export interface ChunkedProcessOptions {
  /** Override segment length (defaults to 120s = 2 minutes) */
  segmentDurationSec?: number;
  /** Force chunked mode even for short clips */
  forceChunked?: boolean;
  /** Start from segment 0 and discard any existing checkpoint for this file+config */
  startFresh?: boolean;
  /** Optional user-picked disk FileSystemFileHandle (Chrome/Edge Direct-to-Disk save) */
  directSaveHandle?: FileSystemFileHandle | null;
}

interface ProcessSegmentWorkerResult {
  segmentMeta: CompletedSegmentMeta;
  backendUsed: InferenceBackend;
  blurEngine: 'webgl2' | 'canvas2d';
}

interface StitchSegmentsWorkerResult {
  outputBlob?: Blob;
  outputBuffer?: ArrayBuffer;
  outputSizeBytes: number;
  audioPreserved: boolean;
  storageMode: 'disk' | 'opfs' | 'memory';
  directSaved: boolean;
}

function mergeFlaggedTimestamps(segments: readonly CompletedSegmentMeta[]): FlaggedTimestamp[] {
  const all: FlaggedTimestamp[] = [];
  for (const seg of segments) {
    for (const f of seg.flaggedTimestamps) {
      all.push(f);
    }
  }
  all.sort((a, b) => a.timestampSec - b.timestampSec);
  const deduped: FlaggedTimestamp[] = [];
  for (const item of all) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.abs(item.timestampSec - prev.timestampSec) >= 1.5) {
      deduped.push(item);
    }
  }
  return deduped.slice(0, 24);
}

/**
 * Browser-local implementation of VideoAnonymizerEngine backed by a dedicated
 * ES Web Worker running YuNet ONNX inference + Mediabunny WebCodecs transcoding.
 *
 * For long videos (> 2 min), automatically orchestrates 2-minute video-only segments
 * in OPFS, calls `worker.terminate()` between every segment to guarantee 100% OS-level
 * WASM/VRAM reclamation, supports Pause/Resume checkpoints, holds Screen Wake Lock,
 * and stitches the final MP4 losslessly with the uncut original audio track.
 */
export class LocalWorkerEngine implements VideoAnonymizerEngine {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingRequest>();
  private requestCounter = 0;
  private activeProcessId: string | null = null;
  private activeChunkedJobId: string | null = null;
  private chunkedStopMode: 'none' | 'cancel' | 'pause' = 'none';
  private wakeLock = new ScreenWakeLockController();
  private disposed = false;

  constructor() {
    // Sweep orphaned temp exports and >24h abandoned checkpoints ONCE on fresh app load
    void cleanupOpfsTempFiles();
    void purgeExpiredJobs();
  }

  private getChunkedStopMode(): 'none' | 'cancel' | 'pause' {
    return this.chunkedStopMode;
  }

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error('LocalWorkerEngine has been disposed.');
    }
    if (!this.worker) {
      this.worker = new Worker(new URL('./anonymizer.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        this.handleMessage(event.data);
      };
      this.worker.onerror = (event: ErrorEvent) => {
        const err = new Error(event.message || 'Anonymizer worker encountered an unexpected error.');
        this.rejectAllPending(err);
      };
      this.worker.onmessageerror = () => {
        this.rejectAllPending(new Error('Failed to deserialize message from anonymizer worker.'));
      };
    }
    return this.worker;
  }

  /**
   * Hard-terminates the current worker thread so the OS immediately reclaims 100%
   * of WASM linear memory, WebGL2 textures, and WebCodecs hardware surfaces.
   */
  private terminateWorkerOnly(): void {
    const worker = this.worker;
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
    this.worker = null;
  }

  private nextId(prefix: string): string {
    this.requestCounter += 1;
    return `${prefix}_${this.requestCounter}_${Date.now()}`;
  }

  private handleMessage(msg: WorkerResponse): void {
    const entry = this.pending.get(msg.id);
    if (!entry) {
      if (msg.type === 'PROGRESS' && msg.progress.previewBitmap) {
        msg.progress.previewBitmap.close();
      } else if (msg.type === 'RESULT' && msg.operation === 'PREVIEW_FRAME') {
        msg.result.bitmap.close();
      }
      return;
    }

    if (msg.type === 'PROGRESS') {
      entry.onProgress?.(msg.progress);
      return;
    }

    this.pending.delete(msg.id);
    if (this.activeProcessId === msg.id) {
      this.activeProcessId = null;
    }

    if (msg.type === 'ERROR') {
      if (msg.code === 'CANCELLED') {
        entry.reject(new ProcessingCancelledError(msg.message));
      } else {
        entry.reject(new Error(msg.message));
      }
      return;
    }

    switch (msg.operation) {
      case 'INIT':
        entry.resolve(msg.backend);
        break;
      case 'INSPECT_VIDEO':
        entry.resolve({ metadata: msg.metadata, issues: msg.issues });
        break;
      case 'PREVIEW_FRAME':
        entry.resolve(msg.result);
        break;
      case 'PROCESS_VIDEO': {
        const outputBlob =
          msg.outputBlob ??
          (msg.outputBuffer
            ? new Blob([msg.outputBuffer], { type: 'video/mp4' })
            : new Blob([], { type: 'video/mp4' }));
        const result: AnonymizationResult = {
          outputBlob,
          outputFileName: msg.outputFileName,
          report: msg.report,
        };
        entry.resolve(result);
        break;
      }
      case 'PROCESS_SEGMENT': {
        const segResult: ProcessSegmentWorkerResult = {
          segmentMeta: msg.segmentMeta,
          backendUsed: msg.backendUsed,
          blurEngine: msg.blurEngine,
        };
        entry.resolve(segResult);
        break;
      }
      case 'STITCH_SEGMENTS': {
        const stitchResult: StitchSegmentsWorkerResult = {
          outputBlob: msg.outputBlob,
          outputBuffer: msg.outputBuffer,
          outputSizeBytes: msg.outputSizeBytes,
          audioPreserved: msg.audioPreserved,
          storageMode: msg.storageMode,
          directSaved: msg.directSaved,
        };
        entry.resolve(stitchResult);
        break;
      }
      case 'CANCEL':
      case 'CLEANUP_TEMP':
        entry.resolve(undefined);
        break;
    }
  }

  private rejectAllPending(error: Error): void {
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
    this.activeProcessId = null;
  }

  private sendRequest<T>(
    request: WorkerRequest,
    transfer?: Transferable[],
    onProgress?: (progress: ProcessingProgress) => void,
  ): Promise<T> {
    const worker = this.ensureWorker();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(request.id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        onProgress,
      });

      try {
        if (transfer && transfer.length > 0) {
          worker.postMessage(request, transfer);
        } else {
          worker.postMessage(request);
        }
      } catch (err) {
        this.pending.delete(request.id);
        reject(err);
      }
    });
  }

  public init(): Promise<InferenceBackend> {
    const id = this.nextId('init');
    return this.sendRequest<InferenceBackend>({ id, type: 'INIT' });
  }

  public inspectVideo(
    file: File,
  ): Promise<{ metadata: VideoMetadata; issues: GuardrailIssue[] }> {
    const id = this.nextId('inspect');
    return this.sendRequest<{ metadata: VideoMetadata; issues: GuardrailIssue[] }>({
      id,
      type: 'INSPECT_VIDEO',
      file,
    });
  }

  public previewFrame(
    frameSource: ImageBitmap,
    config: AnonymizationConfig,
  ): Promise<FramePreviewResult> {
    const id = this.nextId('preview');
    return this.sendRequest<FramePreviewResult>(
      {
        id,
        type: 'PREVIEW_FRAME',
        frameBitmap: frameSource,
        config,
      },
      [frameSource],
    );
  }

  /**
   * Checks whether a resumable OPFS chunked checkpoint exists for the given file & config.
   */
  public async checkResumableJob(
    file: File,
    config: AnonymizationConfig,
    segmentDurationSec: number = DEFAULT_SEGMENT_DURATION_SEC,
  ): Promise<ChunkedJobManifest | null> {
    const jobId = computeJobFingerprint(file, config, segmentDurationSec);
    const manifest = await loadJobManifest(jobId);
    if (!manifest || manifest.completedSegments.length === 0) {
      return null;
    }
    if (manifest.completedSegments.length >= manifest.totalSegments) {
      // Even if all segments are complete (crashed during stitch), it's resumable!
      return manifest;
    }
    return manifest;
  }

  public async discardResumableJob(
    file: File,
    config: AnonymizationConfig,
    segmentDurationSec: number = DEFAULT_SEGMENT_DURATION_SEC,
  ): Promise<void> {
    const jobId = computeJobFingerprint(file, config, segmentDurationSec);
    await deleteJob(jobId);
  }

  public async processVideo(
    file: File,
    config: AnonymizationConfig,
    onProgress: (progress: ProcessingProgress) => void,
    metadata?: VideoMetadata,
    options?: ChunkedProcessOptions,
  ): Promise<AnonymizationResult> {
    if (this.activeProcessId || this.activeChunkedJobId) {
      this.cancel();
    }

    const durationSec = metadata?.durationSec ?? 0;
    const useChunked =
      durationSec > 0 &&
      shouldUseChunkedProcessing(durationSec, {
        segmentDurationSec: options?.segmentDurationSec,
        forceChunked: options?.forceChunked,
      }) &&
      (await isOpfsJobsAvailable());

    if (useChunked && metadata) {
      return this.processVideoChunked(file, metadata, config, onProgress, options);
    }

    // Standard single-pass OPFS pipeline for clips <= 2 minutes
    const wakeActive = await this.wakeLock.acquire();
    try {
      const id = this.nextId('process');
      this.activeProcessId = id;
      return await this.sendRequest<AnonymizationResult>(
        {
          id,
          type: 'PROCESS_VIDEO',
          file,
          config,
        },
        undefined,
        (prog) => {
          onProgress({
            ...prog,
            segmentInfo: wakeActive
              ? {
                  currentSegment: 1,
                  totalSegments: 1,
                  completedSegments: 0,
                  memoryFlushes: 0,
                  wakeLockActive: this.wakeLock.isActive(),
                }
              : undefined,
          });
        },
      );
    } finally {
      await this.wakeLock.release();
    }
  }

  /**
   * Executes long videos as isolated 2-minute OPFS segments with hard worker termination
   * between every segment (100% OS-level WASM/VRAM flush), Pause/Resume checkpoints,
   * Screen Wake Lock, and lossless packet-level stitching with uncut original audio.
   */
  public async processVideoChunked(
    file: File,
    metadata: VideoMetadata,
    config: AnonymizationConfig,
    onProgress: (progress: ProcessingProgress) => void,
    options?: ChunkedProcessOptions,
  ): Promise<AnonymizationResult> {
    const segLen = options?.segmentDurationSec ?? DEFAULT_SEGMENT_DURATION_SEC;
    const segments = planVideoSegments(metadata.durationSec, segLen);
    if (segments.length <= 1) {
      return this.processVideo(file, config, onProgress);
    }

    const jobId = computeJobFingerprint(file, config, segLen);
    this.activeChunkedJobId = jobId;
    this.chunkedStopMode = 'none';

    const overallStartMs = performance.now();
    await this.wakeLock.acquire();

    try {
      if (options?.startFresh) {
        await deleteJob(jobId);
      }

      const existingManifest = options?.startFresh ? null : await loadJobManifest(jobId);
      const completedMap = new Map<number, CompletedSegmentMeta>();
      if (existingManifest && existingManifest.totalSegments === segments.length) {
        for (const seg of existingManifest.completedSegments) {
          completedMap.set(seg.index, seg);
        }
      }

      const totalEstimatedFrames = Math.max(
        1,
        metadata.estimatedFrameCount || Math.round(metadata.durationSec * (metadata.fps || 30)),
      );

      let memoryFlushes = 0;
      let lastBackend: InferenceBackend = 'wasm-threaded';
      let lastBlurEngine: 'webgl2' | 'canvas2d' = 'webgl2';
      let sessionFramesProcessed = 0;
      const sessionComputeStartMs = performance.now();

      const sumCompletedFrames = (): number => {
        let sum = 0;
        for (const seg of completedMap.values()) {
          sum += seg.framesProcessed;
        }
        return sum;
      };

      // Step 1: Process each remaining 2-minute segment inside an isolated worker
      for (const seg of segments) {
        if (completedMap.has(seg.index)) {
          continue;
        }

        if (this.getChunkedStopMode() === 'pause') {
          throw new ProcessingPausedError(completedMap.size, segments.length);
        }
        if (this.getChunkedStopMode() === 'cancel') {
          await deleteJob(jobId);
          throw new ProcessingCancelledError('Video anonymization was canceled.');
        }

        const priorCompletedFrames = sumCompletedFrames();
        const priorCompletedCount = completedMap.size;
        const segId = this.nextId(`seg_${seg.index}`);
        this.activeProcessId = segId;

        const prevMeta = completedMap.get(seg.index - 1);

        let segResult: ProcessSegmentWorkerResult;
        try {
          segResult = await this.sendRequest<ProcessSegmentWorkerResult>(
            {
              id: segId,
              type: 'PROCESS_SEGMENT',
              jobId,
              segmentIndex: seg.index,
              startSec: seg.startSec,
              endSec: seg.endSec,
              file,
              config,
              seedMasks: prevMeta?.endMasks,
            },
            undefined,
            (segProg) => {
              const globalFrames = priorCompletedFrames + segProg.processedFrames;
              const sessionFramesNow = sessionFramesProcessed + segProg.processedFrames;
              const elapsedSessionSec = Math.max(
                0.001,
                (performance.now() - sessionComputeStartMs) / 1000,
              );
              const avgFps = sessionFramesNow / elapsedSessionSec;
              const remainingFrames = Math.max(0, totalEstimatedFrames - globalFrames);
              const etaMs =
                avgFps > 0.2 ? Math.round((remainingFrames / avgFps) * 1000) : null;

              const globalRatio =
                ((priorCompletedCount + Math.min(0.99, segProg.progress)) / segments.length) *
                0.94;

              onProgress({
                ...segProg,
                progress: Math.max(0.02, Math.min(0.94, globalRatio)),
                processedFrames: globalFrames,
                estimatedTotalFrames: Math.max(totalEstimatedFrames, globalFrames),
                fps: Number(avgFps.toFixed(1)),
                elapsedMs: Math.round(performance.now() - overallStartMs),
                etaMs,
                segmentInfo: {
                  currentSegment: seg.index + 1,
                  totalSegments: segments.length,
                  completedSegments: priorCompletedCount,
                  memoryFlushes,
                  wakeLockActive: this.wakeLock.isActive(),
                },
              });
            },
          );
        } catch (err) {
          if (this.getChunkedStopMode() === 'pause') {
            throw new ProcessingPausedError(completedMap.size, segments.length);
          }
          if (this.getChunkedStopMode() === 'cancel') {
            await deleteJob(jobId);
            throw new ProcessingCancelledError('Video anonymization was canceled.');
          }
          throw err;
        }

        lastBackend = segResult.backendUsed;
        lastBlurEngine = segResult.blurEngine;
        sessionFramesProcessed += segResult.segmentMeta.framesProcessed;
        completedMap.set(seg.index, segResult.segmentMeta);

        // Persist checkpoint manifest to OPFS immediately
        const manifest: ChunkedJobManifest = {
          jobId,
          fileName: file.name,
          fileSizeBytes: file.size,
          durationSec: metadata.durationSec,
          totalSegments: segments.length,
          segmentDurationSec: segLen,
          updatedAtMs: Date.now(),
          completedSegments: Array.from(completedMap.values()).sort(
            (a, b) => a.index - b.index,
          ),
        };
        await saveJobManifest(manifest);

        // HARD OS-LEVEL MEMORY & VRAM RECLAMATION between segments!
        // Terminating the worker guarantees 100% WASM heap + WebGL2 + codec cleanup.
        this.terminateWorkerOnly();
        memoryFlushes += 1;

        if (this.getChunkedStopMode() === 'pause') {
          throw new ProcessingPausedError(completedMap.size, segments.length);
        }
        if (this.getChunkedStopMode() === 'cancel') {
          await deleteJob(jobId);
          throw new ProcessingCancelledError('Video anonymization was canceled.');
        }
      }

      // Step 2: Lossless packet-level stitch + uncut original audio remux in a fresh 0-MB worker
      const orderedCompleted = Array.from(completedMap.values()).sort(
        (a, b) => a.index - b.index,
      );
      const outputFileName = buildOutputFileName(file.name);
      const stitchId = this.nextId('stitch');
      this.activeProcessId = stitchId;

      const totalProcessedFrames = sumCompletedFrames();

      onProgress({
        phase: 'stitching',
        progress: 0.95,
        processedFrames: totalProcessedFrames,
        estimatedTotalFrames: Math.max(totalEstimatedFrames, totalProcessedFrames),
        currentFacesDetected: 0,
        activeMaskedTracks: 0,
        fps: 0,
        elapsedMs: Math.round(performance.now() - overallStartMs),
        etaMs: 2000,
        segmentInfo: {
          currentSegment: segments.length,
          totalSegments: segments.length,
          completedSegments: segments.length,
          memoryFlushes,
          wakeLockActive: this.wakeLock.isActive(),
        },
      });

      const stitchRes = await this.sendRequest<StitchSegmentsWorkerResult>(
        {
          id: stitchId,
          type: 'STITCH_SEGMENTS',
          jobId,
          segments: orderedCompleted,
          originalFile: file,
          outputFileName,
          directSaveHandle: options?.directSaveHandle ?? null,
        },
        undefined,
        (stitchProg) => {
          onProgress({
            ...stitchProg,
            phase: 'stitching',
            progress: 0.95 + Math.min(1, stitchProg.progress) * 0.04,
            processedFrames: totalProcessedFrames,
            estimatedTotalFrames: Math.max(totalEstimatedFrames, totalProcessedFrames),
            elapsedMs: Math.round(performance.now() - overallStartMs),
            segmentInfo: {
              currentSegment: segments.length,
              totalSegments: segments.length,
              completedSegments: segments.length,
              memoryFlushes,
              wakeLockActive: this.wakeLock.isActive(),
            },
          });
        },
      );

      const totalProcessingMs = Math.max(1, performance.now() - overallStartMs);
      const totalFramesWithFaces = orderedCompleted.reduce((s, m) => s + m.framesWithFaces, 0);
      const maxSimultaneousFaces = orderedCompleted.reduce(
        (mx, m) => Math.max(mx, m.maxSimultaneousFaces),
        0,
      );
      const uniqueTracksCreated = orderedCompleted.reduce(
        (s, m) => s + m.uniqueTracksCreated,
        0,
      );
      const coastedFrameCount = orderedCompleted.reduce((s, m) => s + m.coastedFrameCount, 0);
      const verChecked = orderedCompleted.reduce(
        (s, m) => s + m.verificationSamplesChecked,
        0,
      );
      const verPassed = orderedCompleted.reduce(
        (s, m) => s + m.verificationSamplesPassed,
        0,
      );
      const maxExempted = orderedCompleted.reduce(
        (mx, m) => Math.max(mx, m.exemptedTracksCount),
        0,
      );

      const outputBlob =
        stitchRes.outputBlob ??
        (stitchRes.outputBuffer
          ? new Blob([stitchRes.outputBuffer], { type: 'video/mp4' })
          : new Blob([], { type: 'video/mp4' }));

      const avgFps = totalProcessedFrames / (totalProcessingMs / 1000);
      const realtimeMultiplier = metadata.durationSec / (totalProcessingMs / 1000);
      const outputBitrateBps =
        metadata.durationSec > 0 && stitchRes.outputSizeBytes > 0
          ? Math.round((stitchRes.outputSizeBytes * 8) / metadata.durationSec)
          : undefined;

      const report: PrivacyReport = {
        totalFramesProcessed: totalProcessedFrames,
        framesWithFaces: totalFramesWithFaces,
        maxSimultaneousFaces,
        uniqueTracksCreated,
        coastedFrameCount,
        verificationSamplesChecked: verChecked,
        verificationPassRate: verChecked > 0 ? verPassed / verChecked : 1,
        flaggedTimestamps: mergeFlaggedTimestamps(orderedCompleted),
        processingTimeMs: Math.round(totalProcessingMs),
        averageFps: Number(avgFps.toFixed(2)),
        realtimeMultiplier: Number(realtimeMultiplier.toFixed(2)),
        backendUsed: lastBackend,
        outputSizeBytes: stitchRes.outputSizeBytes,
        audioPreserved: stitchRes.audioPreserved,
        storageMode: stitchRes.storageMode,
        blurEngine: lastBlurEngine,
        outputBitrateBps,
        exemptedTracksCount: maxExempted,
        segmentsProcessed: segments.length,
        directSavedToDisk: stitchRes.directSaved,
      };

      // Warm up a fresh worker for instant future calibration previews
      this.terminateWorkerOnly();
      if (!this.disposed) {
        void this.init().catch(() => {});
      }

      return {
        outputBlob,
        outputFileName,
        report,
      };
    } finally {
      this.activeChunkedJobId = null;
      this.chunkedStopMode = 'none';
      await this.wakeLock.release();
    }
  }

  /**
   * Pauses a chunked job immediately while preserving all completed OPFS segments
   * so the user can resume from the last completed 2-minute checkpoint.
   */
  public pause(): void {
    this.chunkedStopMode = 'pause';
    const hadActive = Boolean(this.activeProcessId) || this.pending.size > 0;
    if (hadActive) {
      this.rejectAllPending(new ProcessingPausedError(0, 0));
    }
    this.terminateWorkerOnly();
    void this.wakeLock.release();
    if (!this.disposed) {
      void this.init().catch(() => {});
    }
  }

  public cancel(): void {
    const jobIdToDelete = this.activeChunkedJobId;
    this.chunkedStopMode = 'cancel';

    const hadActive = Boolean(this.activeProcessId) || this.pending.size > 0;
    if (hadActive) {
      this.rejectAllPending(new ProcessingCancelledError('Video anonymization was canceled.'));
    }

    this.terminateWorkerOnly();
    void this.wakeLock.release();

    if (jobIdToDelete) {
      void deleteJob(jobIdToDelete);
    }

    if (!this.disposed) {
      void this.init().catch(() => {});
    }
  }

  public cleanupTemp(): void {
    if (this.disposed || !this.worker) {
      return;
    }
    const id = this.nextId('cleanup');
    const request: WorkerRequest = { id, type: 'CLEANUP_TEMP' };
    try {
      this.worker.postMessage(request);
    } catch {
      // Ignore cleanup post failures if worker is terminating
    }
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.chunkedStopMode = 'cancel';
    this.rejectAllPending(new ProcessingCancelledError('Engine disposed.'));
    this.terminateWorkerOnly();
    void this.wakeLock.release();
  }
}
