import type {
  AnonymizationConfig,
  FramePreviewResult,
  GuardrailIssue,
  InferenceBackend,
  PrivacyReport,
  ProcessingProgress,
  VideoMetadata,
} from '../types';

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
      type: 'CANCEL';
      targetRequestId?: string;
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
      outputBuffer: ArrayBuffer;
      outputFileName: string;
      report: PrivacyReport;
    }
  | {
      id: string;
      type: 'RESULT';
      operation: 'CANCEL';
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
