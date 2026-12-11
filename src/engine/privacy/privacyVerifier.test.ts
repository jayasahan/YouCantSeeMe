import { describe, expect, it } from 'vitest';
import type { TrackedFaceMask } from '../types';
import { PrivacyMetricsCollector } from './privacyVerifier';

function makeMask(id: number, isCoasted = false, score = 0.85): TrackedFaceMask {
  return {
    trackId: id,
    cx: 200,
    cy: 150,
    rx: 40,
    ry: 55,
    angle: 0,
    score,
    opacity: 1,
    isCoasted,
    box: { x: 160, y: 95, width: 80, height: 110 },
  };
}

describe('PrivacyMetricsCollector', () => {
  it('aggregates frame counts, max simultaneous faces, coasting, and verification pass rate', () => {
    const collector = new PrivacyMetricsCollector();

    collector.recordFrame(0.0, 0, [], 0, 0);
    collector.recordFrame(0.04, 2, [makeMask(1), makeMask(2)], 0, 0);
    collector.recordFrame(0.08, 1, [makeMask(1), makeMask(2, true)], 1, 0);
    collector.recordFrame(0.12, 3, [makeMask(1), makeMask(2), makeMask(3)], 0, 1);

    collector.recordVerificationCheck(0.04, 0);
    collector.recordVerificationCheck(0.6, 0);
    collector.recordVerificationCheck(2.5, 1);

    const report = collector.buildReport({
      uniqueTracksCreated: 3,
      processingTimeMs: 2000,
      videoDurationSec: 4,
      backendUsed: 'webgpu',
      outputSizeBytes: 512_000,
      audioPreserved: true,
    });

    expect(report.totalFramesProcessed).toBe(4);
    expect(report.framesWithFaces).toBe(3);
    expect(report.maxSimultaneousFaces).toBe(3);
    expect(report.uniqueTracksCreated).toBe(3);
    expect(report.coastedFrameCount).toBe(1);
    expect(report.verificationSamplesChecked).toBe(3);
    expect(report.verificationPassRate).toBeCloseTo(2 / 3, 5);
    expect(report.averageFps).toBe(2);
    expect(report.realtimeMultiplier).toBe(2);
    expect(report.backendUsed).toBe('webgpu');
    expect(report.outputSizeBytes).toBe(512_000);
    expect(report.audioPreserved).toBe(true);
  });

  it('deduplicates flagged timestamps within 1.5s windows and upgrades priority', () => {
    const collector = new PrivacyMetricsCollector();

    // First flag at 1.0s: coasted-track (priority 1)
    collector.recordFrame(1.0, 0, [makeMask(1, true)], 1, 0);
    // 0.2s later: low-confidence (priority 2) -> should upgrade instead of adding duplicate
    collector.recordFrame(1.2, 1, [makeMask(1, false, 0.56)], 0, 1);
    // 0.3s later: verification-residual (priority 3) -> should upgrade again
    collector.recordVerificationCheck(1.5, 2);
    // Well outside 1.5s window: adds a second entry
    collector.recordFrame(4.0, 0, [makeMask(1, true)], 1, 0);

    const report = collector.buildReport({
      uniqueTracksCreated: 1,
      processingTimeMs: 1000,
      videoDurationSec: 5,
      backendUsed: 'wasm-threaded',
      outputSizeBytes: 100_000,
      audioPreserved: false,
    });

    expect(report.flaggedTimestamps).toHaveLength(2);
    expect(report.flaggedTimestamps[0]).toEqual({
      timestampSec: 1.5,
      reason: 'verification-residual',
      facesCount: 2,
    });
    expect(report.flaggedTimestamps[1]).toEqual({
      timestampSec: 4,
      reason: 'coasted-track',
      facesCount: 1,
    });
  });

  it('caps flagged timestamps at 24 keeping highest-importance events sorted chronologically', () => {
    const collector = new PrivacyMetricsCollector();

    // Add 30 low-priority coasted timestamps spaced 2 seconds apart
    for (let i = 0; i < 30; i++) {
      collector.recordFrame(i * 2, 0, [makeMask(1, true)], 1, 0);
    }

    // Add 3 high-priority verification-residual timestamps near the end
    collector.recordVerificationCheck(62, 1);
    collector.recordVerificationCheck(66, 2);
    collector.recordVerificationCheck(70, 1);

    const report = collector.buildReport({
      uniqueTracksCreated: 1,
      processingTimeMs: 3000,
      videoDurationSec: 72,
      backendUsed: 'wasm-single',
      outputSizeBytes: 250_000,
      audioPreserved: true,
    });

    expect(report.flaggedTimestamps).toHaveLength(24);
    const residualEntries = report.flaggedTimestamps.filter(
      (f) => f.reason === 'verification-residual',
    );
    expect(residualEntries).toHaveLength(3);

    // Must be sorted chronologically ascending
    for (let i = 1; i < report.flaggedTimestamps.length; i++) {
      expect(report.flaggedTimestamps[i].timestampSec).toBeGreaterThanOrEqual(
        report.flaggedTimestamps[i - 1].timestampSec,
      );
    }
  });

  it('defaults verificationPassRate to 1 when no verification samples were checked', () => {
    const collector = new PrivacyMetricsCollector();
    collector.recordFrame(0, 0, [], 0, 0);

    const report = collector.buildReport({
      uniqueTracksCreated: 0,
      processingTimeMs: 500,
      videoDurationSec: 1,
      backendUsed: 'webgpu',
      outputSizeBytes: 1024,
      audioPreserved: true,
    });

    expect(report.verificationSamplesChecked).toBe(0);
    expect(report.verificationPassRate).toBe(1);
  });
});
