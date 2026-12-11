import { describe, expect, it } from 'vitest';
import { DEFAULT_ANONYMIZATION_CONFIG } from '../constants';
import {
  computeJobFingerprint,
  estimateStorageHeadroom,
  planVideoSegments,
  shouldUseChunkedProcessing,
} from './segmentPlanner';

describe('planVideoSegments', () => {
  it('returns empty list for non-positive durations', () => {
    expect(planVideoSegments(0)).toEqual([]);
    expect(planVideoSegments(-10)).toEqual([]);
  });

  it('keeps clips <= 2m15s as a single segment (merges tiny tail)', () => {
    expect(planVideoSegments(55)).toEqual([
      { index: 0, startSec: 0, endSec: 55, durationSec: 55 },
    ]);
    // 2m08s -> tail is only 8s (< 15s minTail), merged into single segment
    expect(planVideoSegments(128)).toEqual([
      { index: 0, startSec: 0, endSec: 128, durationSec: 128 },
    ]);
  });

  it('splits a 30-minute video into 15 exact contiguous 2-minute segments', () => {
    const segments = planVideoSegments(1800, 120);
    expect(segments).toHaveLength(15);
    expect(segments[0]).toEqual({ index: 0, startSec: 0, endSec: 120, durationSec: 120 });
    expect(segments[14]).toEqual({ index: 14, startSec: 1680, endSec: 1800, durationSec: 120 });

    // Verify exact contiguity with zero gaps or overlaps
    for (let i = 1; i < segments.length; i++) {
      expect(segments[i].startSec).toBe(segments[i - 1].endSec);
    }
  });

  it('splits a 25-minute video into 13 segments and absorbs tiny <15s tails cleanly', () => {
    const seg25 = planVideoSegments(25 * 60, 120);
    expect(seg25).toHaveLength(13);
    expect(seg25[12]).toEqual({ index: 12, startSec: 1440, endSec: 1500, durationSec: 60 });

    // 4m10s = 250s -> tail is 10s (<15s), absorbed into 2nd segment (120..250)
    const seg250 = planVideoSegments(250, 120);
    expect(seg250).toHaveLength(2);
    expect(seg250[1]).toEqual({ index: 1, startSec: 120, endSec: 250, durationSec: 130 });
  });
});

describe('shouldUseChunkedProcessing', () => {
  it('stays single-pass for short clips and activates automatically above 2m15s', () => {
    expect(shouldUseChunkedProcessing(60)).toBe(false);
    expect(shouldUseChunkedProcessing(120)).toBe(false);
    expect(shouldUseChunkedProcessing(180)).toBe(true);
    expect(shouldUseChunkedProcessing(1800)).toBe(true);
  });

  it('supports forced chunked mode with custom segment length for testing', () => {
    expect(
      shouldUseChunkedProcessing(55, { forceChunked: true, segmentDurationSec: 20 }),
    ).toBe(true);
    expect(
      shouldUseChunkedProcessing(4, { forceChunked: true, segmentDurationSec: 2 }),
    ).toBe(true);
  });
});

describe('computeJobFingerprint', () => {
  const sampleFile = { name: 'vlog_30min.mp4', size: 1_450_000_000, lastModified: 1700000000000 };

  it('is deterministic for identical file + config', () => {
    const a = computeJobFingerprint(sampleFile, DEFAULT_ANONYMIZATION_CONFIG);
    const b = computeJobFingerprint(sampleFile, { ...DEFAULT_ANONYMIZATION_CONFIG });
    expect(a).toBe(b);
    expect(a).toMatch(/^job_[0-9a-f]{16}$/);
  });

  it('changes when privacy settings or file metadata change so stale checkpoints never collide', () => {
    const base = computeJobFingerprint(sampleFile, DEFAULT_ANONYMIZATION_CONFIG);
    const diffStyle = computeJobFingerprint(sampleFile, {
      ...DEFAULT_ANONYMIZATION_CONFIG,
      maskStyle: 'frosted',
    });
    const diffStrength = computeJobFingerprint(sampleFile, {
      ...DEFAULT_ANONYMIZATION_CONFIG,
      privacyStrength: 'strict',
    });
    const diffFile = computeJobFingerprint(
      { ...sampleFile, size: sampleFile.size + 1 },
      DEFAULT_ANONYMIZATION_CONFIG,
    );

    expect(diffStyle).not.toBe(base);
    expect(diffStrength).not.toBe(base);
    expect(diffFile).not.toBe(base);
  });
});

describe('estimateStorageHeadroom', () => {
  it('computes lower needed space when direct-to-disk streaming is enabled', async () => {
    const opfsOnly = await estimateStorageHeadroom(200_000_000, 8_000_000, 300, false);
    const directDisk = await estimateStorageHeadroom(200_000_000, 8_000_000, 300, true);

    expect(directDisk.estimatedNeededBytes).toBeLessThan(opfsOnly.estimatedNeededBytes);
    expect(opfsOnly.estimatedNeededBytes).toBeGreaterThan(300_000_000);
  });
});
