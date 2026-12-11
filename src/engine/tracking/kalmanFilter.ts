import type { BoundingBox } from '../types';

export interface KalmanFilterOptions {
  /** Process noise variance for center position (px^2 per frame) */
  positionProcessNoise?: number;
  /** Process noise variance for center velocity ((px/frame)^2 per frame) */
  velocityProcessNoise?: number;
  /** Process noise variance for box width/height (px^2 per frame) */
  sizeProcessNoise?: number;
  /** Process noise variance for box width/height velocity */
  sizeVelocityProcessNoise?: number;
  /** Measurement noise variance for center position (px^2) */
  positionMeasurementNoise?: number;
  /** Measurement noise variance for box width/height (px^2) */
  sizeMeasurementNoise?: number;
  /** Minimum allowed box width and height in pixels */
  minSize?: number;
}

interface AxisState {
  p: number; // position (cx, cy, w, or h)
  v: number; // velocity (vx, vy, vw, or vh)
  p00: number; // Var(p)
  p01: number; // Cov(p, v)
  p11: number; // Var(v)
  qPos: number;
  qVel: number;
  r: number;
}

const DEFAULT_OPTIONS: Required<KalmanFilterOptions> = {
  positionProcessNoise: 1.0,
  velocityProcessNoise: 0.35,
  sizeProcessNoise: 0.6,
  sizeVelocityProcessNoise: 0.12,
  positionMeasurementNoise: 16.0,
  sizeMeasurementNoise: 25.0,
  minSize: 4.0,
};

function createAxis(
  initialValue: number,
  qPos: number,
  qVel: number,
  r: number,
): AxisState {
  return {
    p: initialValue,
    v: 0,
    p00: r,
    p01: 0,
    p11: r * 2,
    qPos,
    qVel,
    r,
  };
}

function predictAxis(axis: AxisState, dt: number): void {
  axis.p += axis.v * dt;

  const dt2 = dt * dt;
  const p00 = axis.p00;
  const p01 = axis.p01;
  const p11 = axis.p11;

  // P' = F P F^T + Q for constant-velocity transition F = [[1, dt], [0, 1]]
  axis.p00 = p00 + 2 * dt * p01 + dt2 * p11 + axis.qPos * dt;
  axis.p01 = p01 + dt * p11;
  axis.p11 = p11 + axis.qVel * dt;
}

function updateAxis(axis: AxisState, measurement: number): void {
  const innovation = measurement - axis.p;
  const s = axis.p00 + axis.r;
  if (!(s > 0)) {
    return;
  }

  const k0 = axis.p00 / s;
  const k1 = axis.p01 / s;

  axis.p += k0 * innovation;
  axis.v += k1 * innovation;

  // Joseph-form covariance update: P = (I - K H) P (I - K H)^T + K R K^T
  // Guarantees symmetry and positive-definiteness under floating-point arithmetic.
  const oneMinusK0 = 1 - k0;
  const p00 = axis.p00;
  const p01 = axis.p01;
  const p11 = axis.p11;
  const r = axis.r;

  const nextP00 = oneMinusK0 * oneMinusK0 * p00 + k0 * k0 * r;
  const nextP01 = oneMinusK0 * (p01 - k1 * p00) + k0 * k1 * r;
  const nextP11 = k1 * k1 * (p00 + r) - 2 * k1 * p01 + p11;

  axis.p00 = Math.max(1e-6, nextP00);
  axis.p01 = nextP01;
  axis.p11 = Math.max(1e-6, nextP11);
}

/**
 * Numerically stable 8-state constant-velocity Kalman filter for axis-aligned bounding boxes.
 * State vector: [cx, cy, w, h, vx, vy, vw, vh]
 * Measurement vector: [cx, cy, w, h]
 *
 * Uses decoupled exact 2×2 Joseph-form updates across the 4 independent axes,
 * mathematically equivalent to the full block-diagonal 8×8 Kalman formulation with zero matrix inversion.
 */
export class BoxKalmanFilter {
  private readonly cx: AxisState;
  private readonly cy: AxisState;
  private readonly w: AxisState;
  private readonly h: AxisState;
  private readonly minSize: number;

  constructor(initialBox: BoundingBox, options?: KalmanFilterOptions) {
    const cfg = { ...DEFAULT_OPTIONS, ...options };
    this.minSize = cfg.minSize;

    const safeW = Math.max(this.minSize, initialBox.width);
    const safeH = Math.max(this.minSize, initialBox.height);
    const initCx = initialBox.x + safeW * 0.5;
    const initCy = initialBox.y + safeH * 0.5;

    this.cx = createAxis(
      initCx,
      cfg.positionProcessNoise,
      cfg.velocityProcessNoise,
      cfg.positionMeasurementNoise,
    );
    this.cy = createAxis(
      initCy,
      cfg.positionProcessNoise,
      cfg.velocityProcessNoise,
      cfg.positionMeasurementNoise,
    );
    this.w = createAxis(
      safeW,
      cfg.sizeProcessNoise,
      cfg.sizeVelocityProcessNoise,
      cfg.sizeMeasurementNoise,
    );
    this.h = createAxis(
      safeH,
      cfg.sizeProcessNoise,
      cfg.sizeVelocityProcessNoise,
      cfg.sizeMeasurementNoise,
    );
  }

  /**
   * Advances the 8-state constant-velocity model by dt frames (default 1.0).
   */
  predict(dt: number = 1): BoundingBox {
    const safeDt = Number.isFinite(dt) && dt > 0 ? Math.min(dt, 4) : 1;

    predictAxis(this.cx, safeDt);
    predictAxis(this.cy, safeDt);
    predictAxis(this.w, safeDt);
    predictAxis(this.h, safeDt);

    if (this.w.p < this.minSize) {
      this.w.p = this.minSize;
      if (this.w.v < 0) this.w.v = 0;
    }
    if (this.h.p < this.minSize) {
      this.h.p = this.minSize;
      if (this.h.v < 0) this.h.v = 0;
    }

    return this.getBox();
  }

  /**
   * Incorporates a new bounding-box detection measurement into the Kalman state.
   */
  update(box: BoundingBox): BoundingBox {
    const safeW = Math.max(this.minSize, box.width);
    const safeH = Math.max(this.minSize, box.height);
    const measCx = box.x + safeW * 0.5;
    const measCy = box.y + safeH * 0.5;

    updateAxis(this.cx, measCx);
    updateAxis(this.cy, measCy);
    updateAxis(this.w, safeW);
    updateAxis(this.h, safeH);

    if (this.w.p < this.minSize) {
      this.w.p = this.minSize;
    }
    if (this.h.p < this.minSize) {
      this.h.p = this.minSize;
    }

    return this.getBox();
  }

  /**
   * Gently damps estimated velocities (used during multi-frame coasting to prevent overshoot).
   */
  dampVelocity(factor: number): void {
    const f = Math.max(0, Math.min(1, factor));
    this.cx.v *= f;
    this.cy.v *= f;
    this.w.v *= f;
    this.h.v *= f;
  }

  /**
   * Returns the current filtered axis-aligned bounding box with guaranteed positive width/height.
   */
  getBox(): BoundingBox {
    const width = Math.max(this.minSize, this.w.p);
    const height = Math.max(this.minSize, this.h.p);
    return {
      x: this.cx.p - width * 0.5,
      y: this.cy.p - height * 0.5,
      width,
      height,
    };
  }

  /**
   * Returns the raw 8-element state vector [cx, cy, w, h, vx, vy, vw, vh].
   */
  getState(): [number, number, number, number, number, number, number, number] {
    return [
      this.cx.p,
      this.cy.p,
      Math.max(this.minSize, this.w.p),
      Math.max(this.minSize, this.h.p),
      this.cx.v,
      this.cy.v,
      this.w.v,
      this.h.v,
    ];
  }
}
