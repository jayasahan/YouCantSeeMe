import type {
  AnonymizationConfig,
  FramePreviewResult,
  GuardrailIssue,
  InferenceBackend,
  PrivacyReport,
  ProcessingProgress,
  TrackedFaceMask,
  VideoMetadata,
} from '../types';
import type { CompletedSegmentMeta } from './opfsJobStore';

export type WorkerRequest =
  | {
      id: string;
      type: 'INIT';
    }
  | {
      id: string;
      type: 'INSPECT_VIDEO';
      file: File;
    }
  | {
      id: string;
      type: 'PREVIEW_FRAME';
      frameBitmap: ImageBitmap;
      config: AnonymizationConfig;
    }
  | {
      id: string;
      type: 'PROCESS_VIDEO';
      file: File;
      config: AnonymizationConfig;
    }
  | {
      id: string;
      type: 'PROCESS_SEGMENT';
      jobId: string;
      segmentIndex: number;
      startSec: number;
      endSec: number;
      file: File;
      config: AnonymizationConfig;
      seedMasks?: TrackedFaceMask[];
    }
  | {
      id: string;
      type: 'STITCH_SEGMENTS';
      jobId: string;
      segments: CompletedSegmentMeta[];
      originalFile: File;
      outputFileName: string;
      directSaveHandle?: FileSystemFileHandle | null;
    }
  | {
      id: string;
      type: 'CANCEL';
      targetRequestId?: string;
    }
  | {
      id: string;
      type: 'CLEANUP_TEMP';
    };

export type WorkerResultResponse =
  | {
      id: string;
      type: 'RESULT';
      operation: 'INIT';
      backend: InferenceBackend;
    }
  | {
      id: string;
      type: 'RESULT';
      operation: 'INSPECT_VIDEO';
      metadata: VideoMetadata;
      issues: GuardrailIssue[];
    }
  | {
      id: string;
      type: 'RESULT';
      operation: 'PREVIEW_FRAME';
      result: FramePreviewResult;
    }
  | {
      id: string;
      type: 'RESULT';
      operation: 'PROCESS_VIDEO';
      /** Disk-backed OPFS File when streamed to OPFS (zero RAM copy) */
      outputBlob?: Blob;
      /** Transferred ArrayBuffer fallback when OPFS is unavailable */
      outputBuffer?: ArrayBuffer;
      outputFileName: string;
      report: PrivacyReport;
    }
  | {
      id: string;
      type: 'RESULT';
      operation: 'PROCESS_SEGMENT';
      segmentMeta: CompletedSegmentMeta;
      backendUsed: InferenceBackend;
      blurEngine: 'webgl2' | 'canvas2d';
    }
  | {
      id: string;
      type: 'RESULT';
      operation: 'STITCH_SEGMENTS';
      outputBlob?: Blob;
      outputBuffer?: ArrayBuffer;
      outputSizeBytes: number;
      audioPreserved: boolean;
      storageMode: 'disk' | 'opfs' | 'memory';
      directSaved: boolean;
    }
  | {
      id: string;
      type: 'RESULT';
      operation: 'CANCEL';
    }
  | {
      id: string;
      type: 'RESULT';
      operation: 'CLEANUP_TEMP';
    };

export type WorkerProgressResponse = {
  id: string;
  type: 'PROGRESS';
  progress: ProcessingProgress;
};

export type WorkerErrorResponse = {
  id: string;
  type: 'ERROR';
  message: string;
  code?: 'CANCELLED' | 'UNSUPPORTED_FORMAT' | 'PROCESSING_ERROR';
};

export type WorkerResponse =
  | WorkerResultResponse
  | WorkerProgressResponse
  | WorkerErrorResponse;
