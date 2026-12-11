import type {
  FlaggedTimestamp,
  InferenceBackend,
  PrivacyReport,
  TrackedFaceMask,
} from '../types';

const DEDUPE_WINDOW_SEC = 1.5;
const MAX_FLAGGED_TIMESTAMPS = 24;

const REASON_PRIORITY: Record<FlaggedTimestamp['reason'], number> = {
  'verification-residual': 3,
  'low-confidence': 2,
  'coasted-track': 1,
};

export interface BuildPrivacyReportParams {
  uniqueTracksCreated: number;
  processingTimeMs: number;
  videoDurationSec: number;
  backendUsed: InferenceBackend;
  outputSizeBytes: number;
  audioPreserved: boolean;
  storageMode?: 'disk' | 'opfs' | 'memory';
  blurEngine?: 'webgl2' | 'canvas2d';
  outputBitrateBps?: number;
  exemptedTracksCount?: number;
}

/**
 * Collects per-frame anonymization telemetry, coasting counts, sampled post-mask
 * YuNet verification pass rates, and deduplicated review timestamps.
 */
export class PrivacyMetricsCollector {
  private totalFramesProcessed = 0;
  private framesWithFaces = 0;
  private maxSimultaneousFaces = 0;
  private coastedFrameCount = 0;
  private verificationSamplesChecked = 0;
  private verificationSamplesPassed = 0;
  private flaggedTimestamps: FlaggedTimestamp[] = [];

  public reset(): void {
    this.totalFramesProcessed = 0;
    this.framesWithFaces = 0;
    this.maxSimultaneousFaces = 0;
    this.coastedFrameCount = 0;
    this.verificationSamplesChecked = 0;
    this.verificationSamplesPassed = 0;
    this.flaggedTimestamps = [];
  }

  public recordFrame(
    timestampSec: number,
    detectionsCount: number,
    masks: TrackedFaceMask[],
    coastedCount: number,
    lowConfidenceCount: number,
  ): void {
    this.totalFramesProcessed += 1;

    const activeFaces = Math.max(detectionsCount, masks.length);
    if (activeFaces > 0) {
      this.framesWithFaces += 1;
      if (activeFaces > this.maxSimultaneousFaces) {
        this.maxSimultaneousFaces = activeFaces;
      }
    }

    if (coastedCount > 0) {
      this.coastedFrameCount += 1;
    }

    if (lowConfidenceCount > 0) {
      this.addFlaggedTimestamp(timestampSec, 'low-confidence', lowConfidenceCount);
    } else if (coastedCount > 0) {
      this.addFlaggedTimestamp(timestampSec, 'coasted-track', coastedCount);
    }
  }

  public recordVerificationCheck(timestampSec: number, residualDetections: number): void {
    this.verificationSamplesChecked += 1;
    if (residualDetections <= 0) {
      this.verificationSamplesPassed += 1;
    } else {
      this.addFlaggedTimestamp(timestampSec, 'verification-residual', residualDetections);
    }
  }

  private addFlaggedTimestamp(
    timestampSec: number,
    reason: FlaggedTimestamp['reason'],
    facesCount: number,
  ): void {
    const safeTimestamp = Math.max(0, Number.isFinite(timestampSec) ? timestampSec : 0);
    const safeFaces = Math.max(1, Math.round(facesCount));

    // Deduplicate within a 1.5-second window; upgrade if higher priority or more faces
    const nearbyIndex = this.flaggedTimestamps.findIndex(
      (entry) => Math.abs(entry.timestampSec - safeTimestamp) < DEDUPE_WINDOW_SEC,
    );

    if (nearbyIndex !== -1) {
      const existing = this.flaggedTimestamps[nearbyIndex];
      const incomingPriority = REASON_PRIORITY[reason];
      const existingPriority = REASON_PRIORITY[existing.reason];

      if (
        incomingPriority > existingPriority ||
        (incomingPriority === existingPriority && safeFaces > existing.facesCount)
      ) {
        this.flaggedTimestamps[nearbyIndex] = {
          timestampSec: Number(safeTimestamp.toFixed(2)),
          reason,
          facesCount: safeFaces,
        };
      }
      return;
    }

    this.flaggedTimestamps.push({
      timestampSec: Number(safeTimestamp.toFixed(2)),
      reason,
      facesCount: safeFaces,
    });
  }

  private selectTopFlaggedTimestamps(): FlaggedTimestamp[] {
    if (this.flaggedTimestamps.length <= MAX_FLAGGED_TIMESTAMPS) {
      return [...this.flaggedTimestamps].sort((a, b) => a.timestampSec - b.timestampSec);
    }

    // Keep the 24 most important entries, then sort chronologically
    const prioritized = [...this.flaggedTimestamps].sort((a, b) => {
      const priorityDiff = REASON_PRIORITY[b.reason] - REASON_PRIORITY[a.reason];
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      const facesDiff = b.facesCount - a.facesCount;
      if (facesDiff !== 0) {
        return facesDiff;
      }
      return a.timestampSec - b.timestampSec;
    });

    return prioritized
      .slice(0, MAX_FLAGGED_TIMESTAMPS)
      .sort((a, b) => a.timestampSec - b.timestampSec);
  }

  public buildReport(params: BuildPrivacyReportParams): PrivacyReport {
    const processingSec = params.processingTimeMs > 0 ? params.processingTimeMs / 1000 : 0;
    const averageFps = processingSec > 0 ? this.totalFramesProcessed / processingSec : 0;
    const realtimeMultiplier =
      processingSec > 0 && params.videoDurationSec > 0
        ? params.videoDurationSec / processingSec
        : 0;

    const verificationPassRate =
      this.verificationSamplesChecked > 0
        ? this.verificationSamplesPassed / this.verificationSamplesChecked
        : 1;

    return {
      totalFramesProcessed: this.totalFramesProcessed,
      framesWithFaces: this.framesWithFaces,
      maxSimultaneousFaces: this.maxSimultaneousFaces,
      uniqueTracksCreated: params.uniqueTracksCreated,
      coastedFrameCount: this.coastedFrameCount,
      verificationSamplesChecked: this.verificationSamplesChecked,
      verificationPassRate,
      flaggedTimestamps: this.selectTopFlaggedTimestamps(),
      processingTimeMs: Math.max(0, Math.round(params.processingTimeMs)),
      averageFps: Number(averageFps.toFixed(2)),
      realtimeMultiplier: Number(realtimeMultiplier.toFixed(2)),
      backendUsed: params.backendUsed,
      outputSizeBytes: Math.max(0, params.outputSizeBytes),
      audioPreserved: params.audioPreserved,
      storageMode: params.storageMode,
      blurEngine: params.blurEngine,
      outputBitrateBps: params.outputBitrateBps,
      exemptedTracksCount: params.exemptedTracksCount,
    };
  }
}
