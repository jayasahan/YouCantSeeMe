import { describe, expect, it } from 'vitest';
import { computeExportBitrateBps } from './qualityConfig';

describe('computeExportBitrateBps', () => {
  it('produces monotonically increasing bitrates from compact -> match-source -> master', () => {
    const common = {
      sourceBitrateBps: 8_000_000,
      sourceWidth: 1920,
      sourceHeight: 1080,
      outputWidth: 1920,
      outputHeight: 1080,
      fps: 30,
    };

    const compact = computeExportBitrateBps({ ...common, quality: 'compact' });
    const match = computeExportBitrateBps({ ...common, quality: 'match-source' });
    const master = computeExportBitrateBps({ ...common, quality: 'master' });

    expect(compact).toBeLessThan(match);
    expect(match).toBeLessThan(master);
    expect(match).toBeGreaterThanOrEqual(8_000_000); // preserves source + headroom
  });

  it('scales source bitrate down proportionally when downscaling 4K to 1080p', () => {
    const native4k = computeExportBitrateBps({
      quality: 'match-source',
      sourceBitrateBps: 32_000_000,
      sourceWidth: 3840,
      sourceHeight: 2160,
      outputWidth: 3840,
      outputHeight: 2160,
      fps: 30,
    });

    const downscaled1080p = computeExportBitrateBps({
      quality: 'match-source',
      sourceBitrateBps: 32_000_000,
      sourceWidth: 3840,
      sourceHeight: 2160,
      outputWidth: 1920,
      outputHeight: 1080,
      fps: 30,
    });

    expect(native4k).toBeGreaterThan(25_000_000);
    expect(downscaled1080p).toBeLessThan(native4k * 0.5);
    expect(downscaled1080p).toBeGreaterThan(7_000_000);
  });

  it('falls back cleanly to resolution-based baseline when source bitrate is missing', () => {
    const sd = computeExportBitrateBps({
      quality: 'match-source',
      sourceWidth: 640,
      sourceHeight: 360,
      outputWidth: 640,
      outputHeight: 360,
      fps: 30,
    });
    const fhd = computeExportBitrateBps({
      quality: 'match-source',
      sourceWidth: 1920,
      sourceHeight: 1080,
      outputWidth: 1920,
      outputHeight: 1080,
      fps: 30,
    });

    expect(sd).toBeGreaterThanOrEqual(900_000);
    expect(fhd).toBeGreaterThan(6_000_000);
    expect(fhd).toBeLessThan(12_000_000);
  });
});
