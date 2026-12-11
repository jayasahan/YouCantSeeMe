import { describe, expect, it } from 'vitest';
import type { ExemptFaceProfile, TrackedFaceMask } from '../types';
import {
  computeHistogramSimilarity,
  ExemptTrackMatcher,
  HISTOGRAM_LENGTH,
} from './exemptMatcher';

function makeNormalizedHist(peakFaceBin: number, peakTorsoBin: number): number[] {
  const arr = new Array<number>(HISTOGRAM_LENGTH).fill(0);
  arr[peakFaceBin] = 1;
  arr[24 + peakTorsoBin] = 1;
  return arr;
}

function makeMockCtx(colorForX: (x: number) => [number, number, number]) {
  return {
    getImageData(x: number, _y: number, w: number, h: number) {
      const [r, g, b] = colorForX(x);
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < data.length; i += 4) {
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
      return { data, width: w, height: h } as ImageData;
    },
  } as unknown as CanvasRenderingContext2D;
}

function makeMask(trackId: number, cx: number, cy: number): TrackedFaceMask {
  const rx = 40;
  const ry = 50;
  return {
    trackId,
    cx,
    cy,
    rx,
    ry,
    angle: 0,
    score: 0.92,
    opacity: 1,
    isCoasted: false,
    box: { x: cx - rx, y: cy - ry, width: rx * 2, height: ry * 2 },
  };
}

describe('computeHistogramSimilarity', () => {
  it('returns 1.0 for identical histograms and 0.0 for orthogonal histograms', () => {
    const a = makeNormalizedHist(2, 5);
    const b = makeNormalizedHist(2, 5);
    const c = makeNormalizedHist(7, 1);

    expect(computeHistogramSimilarity(a, b)).toBeCloseTo(1, 5);
    expect(computeHistogramSimilarity(a, c)).toBeCloseTo(0, 5);
  });
});

describe('ExemptTrackMatcher', () => {
  it('exempts only the matching consenting subject and keeps bystanders anonymized (1-to-1)', () => {
    // Left person (x < 400) wears olive/greenish [80, 120, 60]; right person (x >= 400) wears dark blue [20, 40, 220]
    const mockCtx = makeMockCtx((x) => (x < 400 ? [80, 120, 60] : [20, 40, 220]));

    // Build profile matching right person's RGB bins ([20>>5=0, 40>>5=1, 220>>5=6])
    const rightHist = new Array<number>(HISTOGRAM_LENGTH).fill(0);
    const invSqrt3 = 1 / Math.sqrt(3);
    rightHist[0] = invSqrt3;
    rightHist[8 + 1] = invSqrt3;
    rightHist[16 + 6] = invSqrt3;
    rightHist[24 + 0] = invSqrt3;
    rightHist[24 + 8 + 1] = invSqrt3;
    rightHist[24 + 16 + 6] = invSqrt3;

    const profile: ExemptFaceProfile = {
      id: 'exempt-1',
      label: 'Subject 01',
      anchorTimeSec: 0.5,
      anchorNormBox: { cx: 600 / 960, cy: 240 / 540, width: 80 / 960, height: 100 / 540 },
      appearanceHistogram: rightHist,
    };

    const matcher = new ExemptTrackMatcher([profile]);
    const masks = [makeMask(1, 260, 240), makeMask(2, 600, 240)];

    const exempted = matcher.matchFrameTracks(mockCtx, masks, 960, 540, 0.5);
    expect(exempted.has(2)).toBe(true);
    expect(exempted.has(1)).toBe(false);
    expect(matcher.getUniqueExemptedTrackCount()).toBe(1);

    // Next frame: track 2 stays bound cleanly even if lighting shifts slightly
    const exemptedNext = matcher.matchFrameTracks(mockCtx, masks, 960, 540, 1.5);
    expect(exemptedNext.has(2)).toBe(true);
    expect(exemptedNext.has(1)).toBe(false);
  });
});
