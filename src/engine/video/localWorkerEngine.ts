import type {
  AnonymizationConfig,
  AnonymizationResult,
  FramePreviewResult,
  GuardrailIssue,
  InferenceBackend,
  ProcessingProgress,
  VideoAnonymizerEngine,
  VideoMetadata,
} from '../types';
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

/**
 * Browser-local implementation of VideoAnonymizerEngine backed by a dedicated
 * ES Web Worker running YuNet ONNX inference + Mediabunny WebCodecs transcoding.
 */
export class LocalWorkerEngine implements VideoAnonymizerEngine {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingRequest>();
  private requestCounter = 0;
  private activeProcessId: string | null = null;
  private disposed = false;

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

  private nextId(prefix: string): string {
    this.requestCounter += 1;
    return `${prefix}_${this.requestCounter}_${Date.now()}`;
  }

  private handleMessage(msg: WorkerResponse): void {
    const entry = this.pending.get(msg.id);
    if (!entry) {
      // Close any stray previewBitmap to avoid leaking GPU memory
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

  public processVideo(
    file: File,
    config: AnonymizationConfig,
    onProgress: (progress: ProcessingProgress) => void,
  ): Promise<AnonymizationResult> {
    if (this.activeProcessId) {
      this.cancel();
    }
    const id = this.nextId('process');
    this.activeProcessId = id;
    return this.sendRequest<AnonymizationResult>(
      {
        id,
        type: 'PROCESS_VIDEO',
        file,
        config,
      },
      undefined,
      onProgress,
    );
  }

  public cancel(): void {
    const hadActive = Boolean(this.activeProcessId) || this.pending.size > 0;
    const worker = this.worker;

    // Immediately reject any in-flight processing/preview promises so the UI recovers cleanly
    if (hadActive) {
      this.rejectAllPending(new ProcessingCancelledError('Video anonymization was canceled.'));
    }

    // Hard-terminate the worker to immediately kill any in-flight decode/encode/ONNX work
    // and release all worker memory, then lazily respawn a clean worker on the next request.
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
      this.worker = null;
    }

    // Eagerly warm up a fresh worker in the background so calibration previews stay instant
    if (!this.disposed) {
      void this.init().catch(() => {
        // Initialization errors will surface naturally if the user retries
      });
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
    this.rejectAllPending(new ProcessingCancelledError('Engine disposed.'));
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
