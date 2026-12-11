import type { AnonymizationConfig } from '../types';

export const DEFAULT_SEGMENT_DURATION_SEC = 120; // 2-minute isolated worker chunks
export const MIN_TAIL_SEGMENT_SEC = 15; // Merge tiny <15s tails into the previous segment
export const CHUNKED_AUTO_THRESHOLD_SEC = 120; // Videos > 2 min automatically use chunked mode

export interface VideoSegmentSpec {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface StorageHeadroomEstimate {
  supported: boolean;
  quotaBytes: number | null;
  usageBytes: number | null;
  availableBytes: number | null;
  estimatedNeededBytes: number;
  isLowSpace: boolean;
}

/**
 * Determines whether a video should execute via multi-segment chunked processing
 * with hard worker-termination RAM reclamation between segments.
 */
export function shouldUseChunkedProcessing(
  durationSec: number,
  options?: { segmentDurationSec?: number; forceChunked?: boolean },
): boolean {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return false;
  }
  if (options?.forceChunked) {
    const segLen = Math.max(2, options.segmentDurationSec ?? DEFAULT_SEGMENT_DURATION_SEC);
    return durationSec > segLen + 0.5;
  }
  const threshold = options?.segmentDurationSec ?? CHUNKED_AUTO_THRESHOLD_SEC;
  return durationSec > threshold + MIN_TAIL_SEGMENT_SEC;
}

/**
 * Splits a video's duration into contiguous, non-overlapping segment time ranges.
 * Tiny trailing remainders (< minTailSec) are merged into the final segment so we never
 * create awkward 2-second tail chunks.
 */
export function planVideoSegments(
  durationSec: number,
  segmentDurationSec: number = DEFAULT_SEGMENT_DURATION_SEC,
  minTailSec: number = MIN_TAIL_SEGMENT_SEC,
): VideoSegmentSpec[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return [];
  }

  const chunkLen = Math.max(2, segmentDurationSec);
  const tailMin = Math.min(Math.max(0, minTailSec), chunkLen * 0.45);

  if (durationSec <= chunkLen + tailMin) {
    return [
      {
        index: 0,
        startSec: 0,
        endSec: Number(durationSec.toFixed(4)),
        durationSec: Number(durationSec.toFixed(4)),
      },
    ];
  }

  const segments: VideoSegmentSpec[] = [];
  let cursor = 0;
  let index = 0;

  while (cursor < durationSec - 1e-4) {
    const remaining = durationSec - cursor;
    // Absorb small tail into the current (last) segment
    const nextEnd =
      remaining <= chunkLen + tailMin ? durationSec : Math.min(durationSec, cursor + chunkLen);

    const startSec = Number(cursor.toFixed(4));
    const endSec = Number(nextEnd.toFixed(4));
    segments.push({
      index,
      startSec,
      endSec,
      durationSec: Number(Math.max(0, endSec - startSec).toFixed(4)),
    });

    cursor = nextEnd;
    index += 1;
  }

  return segments;
}

/**
 * Fast, deterministic FNV-1a 64-bit-ish (two 32-bit halves) hex fingerprint
 * uniquely identifying a source file + anonymization configuration so OPFS
 * checkpoints only resume when settings match exactly.
 */
export function computeJobFingerprint(
  file: { name: string; size: number; lastModified: number },
  config: AnonymizationConfig,
  segmentDurationSec: number = DEFAULT_SEGMENT_DURATION_SEC,
): string {
  const exemptSig = (config.exemptProfiles ?? [])
    .map(
      (p) =>
        `${p.anchorTimeSec.toFixed(2)}:${p.anchorNormBox.cx.toFixed(3)},${p.anchorNormBox.cy.toFixed(3)}`,
    )
    .sort()
    .join('|');

  const payload = [
    file.name,
    file.size,
    file.lastModified,
    config.privacyStrength,
    config.maskStyle,
    config.temporalSmoothing ? 1 : 0,
    config.privacyVerification ? 1 : 0,
    config.detectEveryNFrames,
    config.downscaleTo1080p ? 1 : 0,
    config.exportQuality ?? 'match-source',
    config.crowdRecallMode ? 1 : 0,
    config.twoPassSmoothing ? 1 : 0,
    exemptSig,
    Math.round(segmentDurationSec),
  ].join('::');

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }

  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `job_${hex1}${hex2}`;
}

/**
 * Estimates browser OPFS disk headroom before starting a long-video export.
 * When saving directly to user disk (`hasDirectDiskSave`), only ~1.15× temp segment space
 * is needed in OPFS; otherwise ~2.1× (segments + stitched OPFS output during progressive cleanup).
 */
export async function estimateStorageHeadroom(
  fileSizeBytes: number,
  targetBitrateBps: number,
  durationSec: number,
  hasDirectDiskSave = false,
): Promise<StorageHeadroomEstimate> {
  const estimatedVideoBytes =
    durationSec > 0 && targetBitrateBps > 0
      ? Math.round((targetBitrateBps / 8) * durationSec)
      : Math.max(fileSizeBytes, 5 * 1024 * 1024);

  // Add ~15% container/audio overhead; progressive deletion during stitch keeps peak <= 1.25x for direct save
  const baseOutputBytes = Math.max(estimatedVideoBytes, Math.round(fileSizeBytes * 0.45));
  const multiplier = hasDirectDiskSave ? 1.25 : 2.1;
  const estimatedNeededBytes = Math.round(baseOutputBytes * multiplier);

  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) {
    return {
      supported: false,
      quotaBytes: null,
      usageBytes: null,
      availableBytes: null,
      estimatedNeededBytes,
      isLowSpace: false,
    };
  }

  try {
    const est = await navigator.storage.estimate();
    const quotaBytes = typeof est.quota === 'number' ? est.quota : null;
    const usageBytes = typeof est.usage === 'number' ? est.usage : null;
    const availableBytes =
      quotaBytes !== null && usageBytes !== null ? Math.max(0, quotaBytes - usageBytes) : null;

    return {
      supported: true,
      quotaBytes,
      usageBytes,
      availableBytes,
      estimatedNeededBytes,
      isLowSpace: availableBytes !== null && availableBytes < estimatedNeededBytes * 1.15,
    };
  } catch {
    return {
      supported: false,
      quotaBytes: null,
      usageBytes: null,
      availableBytes: null,
      estimatedNeededBytes,
      isLowSpace: false,
    };
  }
}
