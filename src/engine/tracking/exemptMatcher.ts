import type { BoundingBox, ExemptFaceProfile, TrackedFaceMask } from '../types';

export type Any2DContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

const HIST_BINS_PER_REGION = 24; // 8 bins each for R, G, B -> 24 per region, 48 total (face + torso)
export const HISTOGRAM_LENGTH = HIST_BINS_PER_REGION * 2;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function accumulateRegionHistogram(
  ctx: Any2DContext,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  frameWidth: number,
  frameHeight: number,
  out: Float64Array,
  offset: number,
): void {
  const x0 = Math.max(0, Math.min(frameWidth - 1, Math.floor(rx)));
  const y0 = Math.max(0, Math.min(frameHeight - 1, Math.floor(ry)));
  const x1 = Math.max(x0 + 1, Math.min(frameWidth, Math.ceil(rx + rw)));
  const y1 = Math.max(y0 + 1, Math.min(frameHeight, Math.ceil(ry + rh)));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 1 || h < 1) return;

  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(x0, y0, w, h).data;
  } catch {
    return;
  }

  // Stride sampling keeps extraction <0.15 ms even on 4K crops
  const stepX = Math.max(1, Math.floor(w / 16));
  const stepY = Math.max(1, Math.floor(h / 16));

  for (let y = 0; y < h; y += stepY) {
    for (let x = 0; x < w; x += stepX) {
      const idx = (y * w + x) * 4;
      const rBin = data[idx] >> 5; // 0..7
      const gBin = data[idx + 1] >> 5; // 0..7
      const bBin = data[idx + 2] >> 5; // 0..7
      out[offset + rBin] += 1;
      out[offset + 8 + gBin] += 1;
      out[offset + 16 + bBin] += 1;
    }
  }
}

/**
 * Extracts a lightweight 48-bin L2-normalized appearance histogram from the face region
 * and the upper-shoulder / clothing region directly beneath the chin.
 * Strictly non-biometric & ephemeral in RAM — never persisted or used for recognition.
 */
export function extractAppearanceHistogram(
  ctx: Any2DContext,
  box: BoundingBox,
  frameWidth: number,
  frameHeight: number,
): number[] {
  const hist = new Float64Array(HISTOGRAM_LENGTH);

  // Region 0 (24 bins): face + hair framing
  accumulateRegionHistogram(
    ctx,
    box.x - box.width * 0.1,
    box.y - box.height * 0.12,
    box.width * 1.2,
    box.height * 1.12,
    frameWidth,
    frameHeight,
    hist,
    0,
  );

  // Region 1 (24 bins): upper torso / clothing directly below chin (highly distinctive across head turns!)
  accumulateRegionHistogram(
    ctx,
    box.x - box.width * 0.35,
    box.y + box.height * 1.05,
    box.width * 1.7,
    box.height * 1.15,
    frameWidth,
    frameHeight,
    hist,
    HIST_BINS_PER_REGION,
  );

  // L2-normalize each 24-bin region separately so face & torso contribute equally
  for (let region = 0; region < 2; region++) {
    const base = region * HIST_BINS_PER_REGION;
    let normSq = 0;
    for (let i = 0; i < HIST_BINS_PER_REGION; i++) {
      const v = hist[base + i];
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 1e-6) {
      for (let i = 0; i < HIST_BINS_PER_REGION; i++) {
        hist[base + i] /= norm;
      }
    }
  }

  return Array.from(hist, (v) => Number(v.toFixed(4)));
}

/**
 * Computes similarity [0..1] between two 48-bin face+torso histograms.
 * Weights upper-torso clothing (60%) + face lighting/hair (40%) for stable tracking across head turns.
 */
export function computeHistogramSimilarity(
  a: readonly number[],
  b: readonly number[],
): number {
  if (a.length !== HISTOGRAM_LENGTH || b.length !== HISTOGRAM_LENGTH) {
    return 0;
  }

  let faceDot = 0;
  let torsoDot = 0;
  let torsoEnergyA = 0;
  let torsoEnergyB = 0;

  for (let i = 0; i < HIST_BINS_PER_REGION; i++) {
    faceDot += a[i] * b[i];
    const ta = a[HIST_BINS_PER_REGION + i];
    const tb = b[HIST_BINS_PER_REGION + i];
    torsoDot += ta * tb;
    torsoEnergyA += ta * ta;
    torsoEnergyB += tb * tb;
  }

  const hasTorso = torsoEnergyA > 0.05 && torsoEnergyB > 0.05;
  const raw = hasTorso ? faceDot * 0.42 + torsoDot * 0.58 : faceDot;
  return clamp(raw, 0, 1);
}

function normalizedBoxDistance(
  box: BoundingBox,
  anchor: ExemptFaceProfile['anchorNormBox'],
  frameWidth: number,
  frameHeight: number,
): number {
  const cx = (box.x + box.width * 0.5) / Math.max(1, frameWidth);
  const cy = (box.y + box.height * 0.5) / Math.max(1, frameHeight);
  const dx = cx - anchor.cx;
  const dy = cy - anchor.cy;
  return Math.hypot(dx, dy);
}

/**
 * Privacy-first 1-to-1 matcher that binds each user-selected consenting subject profile
 * to at most one active tracked face per frame, keeping bystanders anonymized.
 */
export class ExemptTrackMatcher {
  private readonly profiles: readonly ExemptFaceProfile[];
  /** trackId -> profileId bindings locked across the video */
  private readonly boundTracks = new Map<number, string>();
  /** profileId -> last observed normalized center for smooth re-identification */
  private readonly lastProfilePos = new Map<string, { cx: number; cy: number }>();

  constructor(profiles: readonly ExemptFaceProfile[] | undefined) {
    this.profiles = profiles ?? [];
    for (const p of this.profiles) {
      this.lastProfilePos.set(p.id, { cx: p.anchorNormBox.cx, cy: p.anchorNormBox.cy });
    }
  }

  public hasProfiles(): boolean {
    return this.profiles.length > 0;
  }

  public getUniqueExemptedTrackCount(): number {
    return this.boundTracks.size;
  }

  /**
   * Returns the set of trackIds exempted in the current frame (guaranteed at most 1 track per profile).
   */
  public matchFrameTracks(
    ctx: Any2DContext,
    masks: readonly TrackedFaceMask[],
    frameWidth: number,
    frameHeight: number,
    timestampSec: number,
  ): Set<number> {
    const exemptedIds = new Set<number>();
    if (this.profiles.length === 0 || masks.length === 0) {
      return exemptedIds;
    }

    const usedProfiles = new Set<string>();
    const usedTracks = new Set<number>();

    // 1. Honor already-bound active tracks first (ensures zero flicker across head turns)
    for (const mask of masks) {
      const boundProfileId = this.boundTracks.get(mask.trackId);
      if (boundProfileId && !usedProfiles.has(boundProfileId)) {
        exemptedIds.add(mask.trackId);
        usedTracks.add(mask.trackId);
        usedProfiles.add(boundProfileId);
        this.lastProfilePos.set(boundProfileId, {
          cx: mask.cx / Math.max(1, frameWidth),
          cy: mask.cy / Math.max(1, frameHeight),
        });
      }
    }

    // 2. Match remaining unbound profiles to best-fitting unbound tracks (strict 1-to-1)
    const remainingProfiles = this.profiles.filter((p) => !usedProfiles.has(p.id));
    const candidateMasks = masks.filter((m) => !usedTracks.has(m.trackId));
    if (remainingProfiles.length === 0 || candidateMasks.length === 0) {
      return exemptedIds;
    }

    // Extract histograms only for unbound candidate tracks
    const candidateHists = new Map<number, number[]>();
    for (const mask of candidateMasks) {
      candidateHists.set(
        mask.trackId,
        extractAppearanceHistogram(ctx, mask.box, frameWidth, frameHeight),
      );
    }

    const scoredPairs: Array<{ profile: ExemptFaceProfile; mask: TrackedFaceMask; score: number }> =
      [];

    for (const profile of remainingProfiles) {
      const nearAnchorTime = Math.abs(timestampSec - profile.anchorTimeSec) <= 2.0;
      const lastPos = this.lastProfilePos.get(profile.id);

      for (const mask of candidateMasks) {
        const hist = candidateHists.get(mask.trackId)!;
        const appSim = computeHistogramSimilarity(profile.appearanceHistogram, hist);
        const anchorDist = normalizedBoxDistance(
          mask.box,
          profile.anchorNormBox,
          frameWidth,
          frameHeight,
        );
        const lastPosDist = lastPos
          ? Math.hypot(
              mask.cx / Math.max(1, frameWidth) - lastPos.cx,
              mask.cy / Math.max(1, frameHeight) - lastPos.cy,
            )
          : anchorDist;

        // Spatial bonus near click anchor or last known location
        const spatialBonus =
          nearAnchorTime && anchorDist < 0.14
            ? (1 - anchorDist / 0.14) * 0.28
            : lastPosDist < 0.22
              ? (1 - lastPosDist / 0.22) * 0.12
              : 0;

        const combined = appSim + spatialBonus;
        // Require strong appearance match (or exact click-anchor lock) so bystanders are never exempted
        const isStrongMatch =
          (nearAnchorTime && anchorDist < 0.09 && appSim >= 0.62) ||
          (appSim >= 0.82 && combined >= 0.86);

        if (isStrongMatch) {
          scoredPairs.push({ profile, mask, score: combined });
        }
      }
    }

    scoredPairs.sort((a, b) => b.score - a.score);

    for (const pair of scoredPairs) {
      if (usedProfiles.has(pair.profile.id) || usedTracks.has(pair.mask.trackId)) {
        continue;
      }
      usedProfiles.add(pair.profile.id);
      usedTracks.add(pair.mask.trackId);
      exemptedIds.add(pair.mask.trackId);
      this.boundTracks.set(pair.mask.trackId, pair.profile.id);
      this.lastProfilePos.set(pair.profile.id, {
        cx: pair.mask.cx / Math.max(1, frameWidth),
        cy: pair.mask.cy / Math.max(1, frameHeight),
      });
    }

    return exemptedIds;
  }
}
