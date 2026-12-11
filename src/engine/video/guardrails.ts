import { YCSM_LIMITS } from '../constants';
import type { GuardrailIssue, VideoMetadata } from '../types';

/**
 * Rounds a pixel dimension to the nearest even integer >= 2.
 * Required by H.264 / AVC YUV420 WebCodecs VideoEncoder implementations.
 */
export function normalizeEvenDimension(value: number): number {
  if (!Number.isFinite(value) || value <= 2) {
    return 2;
  }
  return Math.max(2, Math.round(value / 2) * 2);
}

/**
 * Validates an inspected video's metadata against YCSM's browser-local guardrails:
 * - valid video dimensions
 * - max 60 seconds duration
 * - max 1080p short-side / 1920px long-side resolution (supports portrait & landscape)
 * - max 50 MB file size
 */
export function validateVideoGuardrails(metadata: VideoMetadata): GuardrailIssue[] {
  const issues: GuardrailIssue[] = [];

  const displayW = metadata.displayWidth;
  const displayH = metadata.displayHeight;

  if (
    !Number.isFinite(displayW) ||
    !Number.isFinite(displayH) ||
    displayW <= 0 ||
    displayH <= 0
  ) {
    issues.push({
      code: 'NO_VIDEO_TRACK',
      severity: 'error',
      message: 'No valid video track with decodable frame dimensions was found in this file.',
    });
  } else {
    const shortSide = Math.min(displayW, displayH);
    const longSide = Math.max(displayW, displayH);

    if (
      shortSide > YCSM_LIMITS.maxShortSidePx ||
      longSide > YCSM_LIMITS.maxLongSidePx
    ) {
      issues.push({
        code: 'RESOLUTION_EXCEEDED',
        severity: 'error',
        message: `Video resolution (${Math.round(displayW)}×${Math.round(displayH)}) exceeds the 1080p browser-local limit (${YCSM_LIMITS.maxLongSidePx}×${YCSM_LIMITS.maxShortSidePx}).`,
      });
    }
  }

  if (
    Number.isFinite(metadata.durationSec) &&
    metadata.durationSec > YCSM_LIMITS.maxDurationSec
  ) {
    issues.push({
      code: 'DURATION_EXCEEDED',
      severity: 'error',
      message: `Video duration (${metadata.durationSec.toFixed(1)}s) exceeds the ${YCSM_LIMITS.maxDurationSec}s browser-local limit.`,
    });
  }

  if (
    Number.isFinite(metadata.fileSizeBytes) &&
    metadata.fileSizeBytes > YCSM_LIMITS.maxFileSizeBytes
  ) {
    const sizeMb = (metadata.fileSizeBytes / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(YCSM_LIMITS.maxFileSizeBytes / (1024 * 1024));
    issues.push({
      code: 'SIZE_EXCEEDED',
      severity: 'error',
      message: `File size (${sizeMb} MB) exceeds the ${limitMb} MB browser-local limit.`,
    });
  }

  return issues;
}

/**
 * Generates the anonymized MP4 output file name from the source file name.
 * Example: `street_vlog.mp4` -> `street_vlog_ycsm.mp4`
 */
export function buildOutputFileName(originalName: string): string {
  const trimmed = originalName.trim();
  if (!trimmed) {
    return 'anonymized_ycsm.mp4';
  }

  // Strip path separators if any and isolate base name
  const leaf = trimmed.split(/[/\\]/).pop() ?? trimmed;
  const lastDot = leaf.lastIndexOf('.');
  const rawBase = lastDot > 0 ? leaf.slice(0, lastDot) : leaf;
  const cleanBase = rawBase.trim() || 'anonymized';

  if (cleanBase.toLowerCase().endsWith('_ycsm')) {
    return `${cleanBase}.mp4`;
  }
  return `${cleanBase}_ycsm.mp4`;
}
