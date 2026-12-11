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
 * - max 5 minutes (300s) duration (advisory warning above 2 minutes)
 * - max 4K UHD (2160p short-side / 3840px long-side; advisory above 1080p)
 * - max 250 MB file size via OPFS disk streaming (advisory above 100 MB)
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
        message: `Video resolution (${Math.round(displayW)}×${Math.round(displayH)}) exceeds the 4K UHD browser-local limit (${YCSM_LIMITS.maxLongSidePx}×${YCSM_LIMITS.maxShortSidePx}).`,
      });
    } else if (
      shortSide > YCSM_LIMITS.advisoryShortSidePx ||
      longSide > YCSM_LIMITS.advisoryLongSidePx
    ) {
      issues.push({
        code: 'RESOLUTION_EXCEEDED',
        severity: 'warning',
        message: `High-resolution ${Math.round(displayW)}×${Math.round(displayH)} clip detected. Enable "Downscale 4K → 1080p" or "Fast 2× Cadence" for significantly faster local export.`,
      });
    }
  }

  if (Number.isFinite(metadata.durationSec)) {
    if (metadata.durationSec > YCSM_LIMITS.maxDurationSec) {
      const mins = Math.round(YCSM_LIMITS.maxDurationSec / 60);
      issues.push({
        code: 'DURATION_EXCEEDED',
        severity: 'error',
        message: `Video duration (${Math.round(metadata.durationSec / 60)}m) exceeds the ${mins}-minute browser-local limit.`,
      });
    } else if (metadata.durationSec > YCSM_LIMITS.advisoryDurationSec) {
      const mins = (metadata.durationSec / 60).toFixed(1);
      issues.push({
        code: 'DURATION_EXCEEDED',
        severity: 'warning',
        message: `Long-form video (${mins} min). YCSM will automatically process in 2-minute segments, flush worker RAM between parts, and let you Pause & Resume anytime.`,
      });
    }
  }

  if (Number.isFinite(metadata.fileSizeBytes)) {
    const sizeMb = metadata.fileSizeBytes / (1024 * 1024);
    const limitGb = (YCSM_LIMITS.maxFileSizeBytes / (1024 * 1024 * 1024)).toFixed(0);
    if (metadata.fileSizeBytes > YCSM_LIMITS.maxFileSizeBytes) {
      issues.push({
        code: 'SIZE_EXCEEDED',
        severity: 'error',
        message: `File size (${(sizeMb / 1024).toFixed(2)} GB) exceeds the ${limitGb} GB browser-local limit.`,
      });
    } else if (metadata.fileSizeBytes > YCSM_LIMITS.advisoryFileSizeBytes) {
      issues.push({
        code: 'SIZE_EXCEEDED',
        severity: 'warning',
        message: `Large file (${sizeMb.toFixed(0)} MB). Use "Save Directly to Disk" below (Chrome/Edge) to stream the final MP4 straight to your hard drive with zero extra browser quota.`,
      });
    }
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
