import { describe, expect, it } from 'vitest';
import { YCSM_LIMITS } from '../constants';
import type { VideoMetadata } from '../types';
import {
  buildOutputFileName,
  normalizeEvenDimension,
  validateVideoGuardrails,
} from './guardrails';
import { computeExportDimensions } from './opfsStream';

function makeValidMetadata(overrides: Partial<VideoMetadata> = {}): VideoMetadata {
  return {
    fileName: 'street_vlog.mp4',
    fileSizeBytes: 12 * 1024 * 1024,
    mimeType: 'video/mp4',
    durationSec: 18.5,
    width: 1920,
    height: 1080,
    displayWidth: 1920,
    displayHeight: 1080,
    rotation: 0,
    fps: 30,
    estimatedFrameCount: 555,
    hasAudio: true,
    videoCodec: 'avc',
    audioCodec: 'aac',
    ...overrides,
  };
}

describe('normalizeEvenDimension', () => {
  it('preserves already even positive dimensions', () => {
    expect(normalizeEvenDimension(1920)).toBe(1920);
    expect(normalizeEvenDimension(1080)).toBe(1080);
    expect(normalizeEvenDimension(2)).toBe(2);
  });

  it('rounds odd and fractional dimensions to nearest even integer >= 2', () => {
    expect(normalizeEvenDimension(1081)).toBe(1082);
    expect(normalizeEvenDimension(1079)).toBe(1080);
    expect(normalizeEvenDimension(721.4)).toBe(722);
    expect(normalizeEvenDimension(3)).toBe(4);
  });

  it('clamps non-positive or non-finite values to 2', () => {
    expect(normalizeEvenDimension(0)).toBe(2);
    expect(normalizeEvenDimension(-100)).toBe(2);
    expect(normalizeEvenDimension(1)).toBe(2);
    expect(normalizeEvenDimension(Number.NaN)).toBe(2);
    expect(normalizeEvenDimension(Number.POSITIVE_INFINITY)).toBe(2);
  });
});

describe('computeExportDimensions', () => {
  it('keeps native even dimensions when downscaleTo1080p is false', () => {
    expect(computeExportDimensions(3840, 2160, false)).toEqual({
      width: 3840,
      height: 2160,
    });
    expect(computeExportDimensions(1920, 1080, false)).toEqual({
      width: 1920,
      height: 1080,
    });
  });

  it('downscales 4K landscape and portrait clips cleanly to 1080p', () => {
    expect(computeExportDimensions(3840, 2160, true)).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(computeExportDimensions(2160, 3840, true)).toEqual({
      width: 1080,
      height: 1920,
    });
  });

  it('never upscales clips already <= 1080p when downscaleTo1080p is true', () => {
    expect(computeExportDimensions(1280, 720, true)).toEqual({
      width: 1280,
      height: 720,
    });
    expect(computeExportDimensions(640, 360, true)).toEqual({
      width: 640,
      height: 360,
    });
  });
});

describe('validateVideoGuardrails', () => {
  it('returns no issues for a compliant landscape 1080p clip', () => {
    expect(validateVideoGuardrails(makeValidMetadata())).toEqual([]);
  });

  it('returns no issues for a compliant portrait 1080x1920 smartphone clip', () => {
    const portrait = makeValidMetadata({
      width: 1920,
      height: 1080,
      displayWidth: 1080,
      displayHeight: 1920,
      rotation: 90,
    });
    expect(validateVideoGuardrails(portrait)).toEqual([]);
  });

  it('emits non-blocking advisory warnings for 4K, >2 min, and >250 MB clips', () => {
    const issues = validateVideoGuardrails(
      makeValidMetadata({
        durationSec: 1500, // 25 minutes
        displayWidth: 3840,
        displayHeight: 2160,
        fileSizeBytes: 600 * 1024 * 1024, // 600 MB
      }),
    );
    expect(issues).toHaveLength(3);
    expect(issues.every((i) => i.severity === 'warning')).toBe(true);
    expect(issues.map((i) => i.code).sort()).toEqual([
      'DURATION_EXCEEDED',
      'RESOLUTION_EXCEEDED',
      'SIZE_EXCEEDED',
    ]);
  });

  it('flags DURATION_EXCEEDED error above 60 minutes (3600s)', () => {
    const issues = validateVideoGuardrails(
      makeValidMetadata({ durationSec: YCSM_LIMITS.maxDurationSec + 1 }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('DURATION_EXCEEDED');
    expect(issues[0].severity).toBe('error');
  });

  it('flags RESOLUTION_EXCEEDED error above 4K UHD', () => {
    const issues5k = validateVideoGuardrails(
      makeValidMetadata({ displayWidth: 5120, displayHeight: 2880 }),
    );
    expect(issues5k[0].code).toBe('RESOLUTION_EXCEEDED');
    expect(issues5k[0].severity).toBe('error');
  });

  it('flags SIZE_EXCEEDED error above 4 GB', () => {
    const issues = validateVideoGuardrails(
      makeValidMetadata({ fileSizeBytes: YCSM_LIMITS.maxFileSizeBytes + 1 }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('SIZE_EXCEEDED');
    expect(issues[0].severity).toBe('error');
  });

  it('flags NO_VIDEO_TRACK when dimensions are invalid', () => {
    const issues = validateVideoGuardrails(
      makeValidMetadata({ displayWidth: 0, displayHeight: 0 }),
    );
    expect(issues.map((i) => i.code)).toContain('NO_VIDEO_TRACK');
  });

  it('reports multiple simultaneous guardrail errors', () => {
    const issues = validateVideoGuardrails(
      makeValidMetadata({
        durationSec: 4000,
        displayWidth: 5120,
        displayHeight: 2880,
        fileSizeBytes: 5 * 1024 * 1024 * 1024,
      }),
    );
    expect(issues.every((i) => i.severity === 'error')).toBe(true);
    expect(issues.map((i) => i.code).sort()).toEqual([
      'DURATION_EXCEEDED',
      'RESOLUTION_EXCEEDED',
      'SIZE_EXCEEDED',
    ]);
  });
});

describe('buildOutputFileName', () => {
  it('appends _ycsm and normalizes extension to .mp4', () => {
    expect(buildOutputFileName('street_vlog.mp4')).toBe('street_vlog_ycsm.mp4');
    expect(buildOutputFileName('iphone_clip.MOV')).toBe('iphone_clip_ycsm.mp4');
    expect(buildOutputFileName('archive.2026.cut.webm')).toBe('archive.2026.cut_ycsm.mp4');
  });

  it('handles extensionless names, paths, empty strings, and existing _ycsm suffix', () => {
    expect(buildOutputFileName('rawclip')).toBe('rawclip_ycsm.mp4');
    expect(buildOutputFileName('C:\\videos\\demo.mp4')).toBe('demo_ycsm.mp4');
    expect(buildOutputFileName('   ')).toBe('anonymized_ycsm.mp4');
    expect(buildOutputFileName('street_vlog_ycsm.mp4')).toBe('street_vlog_ycsm.mp4');
  });
});
