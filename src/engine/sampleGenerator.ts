import {
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
} from 'mediabunny';

const SAMPLE_WIDTH = 960;
const SAMPLE_HEIGHT = 540;
const SAMPLE_FPS = 24;
const SAMPLE_DURATION_SEC = 4;
const BASE_URL =
  typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL
    ? import.meta.env.BASE_URL
    : '/';
const SAMPLE_SCENE_URL = `${BASE_URL}sample-scene.jpg`;

type SampleCanvas = OffscreenCanvas | HTMLCanvasElement;
type SampleCtx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function createSampleCanvas(width: number, height: number): {
  canvas: SampleCanvas;
  ctx: SampleCtx;
} {
  let canvas: SampleCanvas;
  if (typeof OffscreenCanvas !== 'undefined') {
    canvas = new OffscreenCanvas(width, height);
  } else {
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d') as SampleCtx | null;
  if (!ctx) {
    throw new Error('Failed to create 2D context for sample video generation.');
  }
  return { canvas, ctx };
}

async function tryLoadSampleScene(): Promise<ImageBitmap | null> {
  try {
    const response = await fetch(SAMPLE_SCENE_URL, { cache: 'force-cache' });
    if (!response.ok) {
      return null;
    }
    const blob = await response.blob();
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

function easeInOutSine(t: number): number {
  return -(Math.cos(Math.PI * t) - 1) / 2;
}

function drawPhotoSceneFrame(
  ctx: SampleCtx,
  scene: ImageBitmap,
  progress: number,
  width: number,
  height: number,
): void {
  const eased = easeInOutSine(progress);

  // Subtle Ken Burns zoom (1.06 -> 1.15) with gentle horizontal pan so both faces stay prominent
  const zoom = 1.06 + eased * 0.09;
  const imgAspect = scene.width / scene.height;
  const canvasAspect = width / height;

  let baseDrawW: number;
  let baseDrawH: number;
  if (imgAspect > canvasAspect) {
    baseDrawH = height;
    baseDrawW = height * imgAspect;
  } else {
    baseDrawW = width;
    baseDrawH = width / imgAspect;
  }

  const drawW = baseDrawW * zoom;
  const drawH = baseDrawH * zoom;
  const maxPanX = Math.max(0, (drawW - width) * 0.5);
  const maxPanY = Math.max(0, (drawH - height) * 0.35);

  const panX = (eased - 0.5) * 2 * maxPanX * 0.72;
  const panY = Math.sin(progress * Math.PI) * maxPanY * 0.25;

  const dx = (width - drawW) / 2 - panX;
  const dy = (height - drawH) / 2 - panY;

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#121212';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(scene, dx, dy, drawW, drawH);

  // Subtle documentary vignette
  const vignette = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    width * 0.25,
    width * 0.5,
    height * 0.5,
    width * 0.7,
  );
  vignette.addColorStop(0, 'rgba(0, 0, 0, 0)');
  vignette.addColorStop(1, 'rgba(0, 0, 0, 0.22)');
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

function drawStylizedFace(
  ctx: SampleCtx,
  cx: number,
  cy: number,
  scale: number,
  skinBase: string,
  skinShadow: string,
  hairColor: string,
  tiltRad: number,
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(tiltRad);
  ctx.scale(scale, scale);

  // Shoulders & coat silhouette
  ctx.fillStyle = '#232528';
  ctx.beginPath();
  ctx.ellipse(0, 148, 94, 58, 0, Math.PI, Math.PI * 2);
  ctx.fill();

  // Neck
  ctx.fillStyle = skinShadow;
  ctx.fillRect(-18, 62, 36, 42);

  // Hair back volume
  ctx.fillStyle = hairColor;
  ctx.beginPath();
  ctx.ellipse(0, -14, 62, 74, 0, 0, Math.PI * 2);
  ctx.fill();

  // Ears
  ctx.fillStyle = skinShadow;
  ctx.beginPath();
  ctx.ellipse(-52, 4, 10, 18, -0.1, 0, Math.PI * 2);
  ctx.ellipse(52, 4, 10, 18, 0.1, 0, Math.PI * 2);
  ctx.fill();

  // Head oval with soft directional studio shading
  const faceGrad = ctx.createRadialGradient(-16, -20, 10, 0, 0, 78);
  faceGrad.addColorStop(0, skinBase);
  faceGrad.addColorStop(1, skinShadow);
  ctx.fillStyle = faceGrad;
  ctx.beginPath();
  ctx.ellipse(0, 0, 52, 68, 0, 0, Math.PI * 2);
  ctx.fill();

  // Hairline crown
  ctx.fillStyle = hairColor;
  ctx.beginPath();
  ctx.ellipse(0, -48, 54, 28, 0, Math.PI, Math.PI * 2);
  ctx.fill();

  // Eyebrows
  ctx.strokeStyle = hairColor;
  ctx.lineWidth = 4.2;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(-34, -18);
  ctx.quadraticCurveTo(-20, -24, -8, -19);
  ctx.moveTo(8, -19);
  ctx.quadraticCurveTo(20, -24, 34, -18);
  ctx.stroke();

  // Eyes (sclera + iris + pupil + catchlight)
  for (const eyeX of [-21, 21]) {
    ctx.fillStyle = '#F7F6F2';
    ctx.beginPath();
    ctx.ellipse(eyeX, -6, 11, 6.2, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#3B2C24';
    ctx.beginPath();
    ctx.arc(eyeX, -6, 4.8, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#111111';
    ctx.beginPath();
    ctx.arc(eyeX, -6, 2.4, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(eyeX - 1.4, -7.4, 1.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = '#2B221E';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.ellipse(eyeX, -6, 11, 6.2, 0, Math.PI, Math.PI * 2);
    ctx.stroke();
  }

  // Nose bridge & tip shadow
  ctx.strokeStyle = 'rgba(72, 42, 30, 0.35)';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(0, -10);
  ctx.lineTo(-3, 14);
  ctx.quadraticCurveTo(0, 19, 6, 15);
  ctx.stroke();

  // Lips
  ctx.fillStyle = '#B86A60';
  ctx.beginPath();
  ctx.moveTo(-18, 33);
  ctx.quadraticCurveTo(0, 26, 18, 33);
  ctx.quadraticCurveTo(0, 44, -18, 33);
  ctx.fill();

  ctx.strokeStyle = 'rgba(70, 32, 28, 0.45)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(-17, 33);
  ctx.quadraticCurveTo(0, 35, 17, 33);
  ctx.stroke();

  ctx.restore();
}

function drawFallbackStreetFrame(
  ctx: SampleCtx,
  progress: number,
  width: number,
  height: number,
): void {
  // Architectural daylight gradient background
  const bg = ctx.createLinearGradient(0, 0, 0, height);
  bg.addColorStop(0, '#DCD9D0');
  bg.addColorStop(0.55, '#C8C5BC');
  bg.addColorStop(1, '#8D8B84');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Subtle Swiss architectural facade grid panning in parallax
  const panOffset = (progress - 0.5) * 90;
  ctx.fillStyle = '#B5B2A8';
  for (let i = -1; i < 8; i++) {
    const x = i * 160 - panOffset * 0.45;
    ctx.fillRect(x, 42, 118, 250);
    ctx.fillStyle = '#9E9C94';
    ctx.fillRect(x + 14, 62, 90, 68);
    ctx.fillRect(x + 14, 146, 90, 68);
    ctx.fillStyle = '#B5B2A8';
  }

  // Two moving portrait subjects
  const p1X = width * 0.34 + (progress - 0.5) * 70;
  const p1Y = height * 0.48 + Math.sin(progress * Math.PI * 2) * 8;
  drawStylizedFace(ctx, p1X, p1Y, 1.18, '#E6B89C', '#C48D6D', '#231D1A', -0.04);

  const p2X = width * 0.67 - (progress - 0.5) * 52;
  const p2Y = height * 0.45 + Math.cos(progress * Math.PI * 2) * 6;
  drawStylizedFace(ctx, p2X, p2Y, 1.06, '#C88D68', '#9A6345', '#1B1817', 0.05);
}

/**
 * Draws a brief dark architectural foreground pillar sweeping past between
 * t = 2.10s and t = 2.38s (~0.28s) to demonstrate Kalman tracking & coasting.
 */
function drawForegroundPillarOcclusion(
  ctx: SampleCtx,
  timeSec: number,
  width: number,
  height: number,
): void {
  const startSec = 2.1;
  const endSec = 2.38;
  if (timeSec < startSec || timeSec > endSec) {
    return;
  }

  const u = (timeSec - startSec) / (endSec - startSec);
  const pillarWidth = Math.round(width * 0.22);
  const pillarX = -pillarWidth + u * (width + pillarWidth * 2);

  ctx.save();
  const pillarGrad = ctx.createLinearGradient(pillarX, 0, pillarX + pillarWidth, 0);
  pillarGrad.addColorStop(0, 'rgba(16, 17, 19, 0.94)');
  pillarGrad.addColorStop(0.5, 'rgba(26, 28, 31, 0.98)');
  pillarGrad.addColorStop(1, 'rgba(14, 15, 17, 0.92)');
  ctx.fillStyle = pillarGrad;
  ctx.fillRect(pillarX, 0, pillarWidth, height);
  ctx.restore();
}

function drawDocumentaryTimecode(
  ctx: SampleCtx,
  frameIndex: number,
  fps: number,
  width: number,
  height: number,
): void {
  const sec = Math.floor(frameIndex / fps);
  const frameInSec = frameIndex % fps;
  const label = `REC 00:00:${String(sec).padStart(2, '0')}:${String(frameInSec).padStart(2, '0')} · 24FPS`;

  ctx.save();
  ctx.font = '600 13px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
  const metrics = ctx.measureText(label);
  const padX = 10;
  const boxW = metrics.width + padX * 2;
  const boxH = 24;
  const x = width - boxW - 18;
  const y = height - boxH - 16;

  ctx.fillStyle = 'rgba(17, 17, 17, 0.68)';
  ctx.fillRect(x, y, boxW, boxH);
  ctx.fillStyle = '#F7F7F5';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + padX, y + boxH / 2 + 0.5);
  ctx.restore();
}

/**
 * Encodes a 4-second 960×540 24fps H.264 MP4 sample clip entirely inside the browser
 * using Mediabunny `CanvasSource` and WebCodecs.
 */
export async function generateSampleVideo(): Promise<File> {
  const { canvas, ctx } = createSampleCanvas(SAMPLE_WIDTH, SAMPLE_HEIGHT);
  const sceneBitmap = await tryLoadSampleScene();

  const target = new BufferTarget();
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target,
  });

  const videoSource = new CanvasSource(canvas, {
    codec: 'avc',
    quality: new Quality('high'),
    keyFrameInterval: 1,
  });

  output.addVideoTrack(videoSource, { frameRate: SAMPLE_FPS });

  try {
    await output.start();

    const totalFrames = SAMPLE_DURATION_SEC * SAMPLE_FPS;
    const frameDuration = 1 / SAMPLE_FPS;

    for (let i = 0; i < totalFrames; i++) {
      const timeSec = i * frameDuration;
      const progress = totalFrames > 1 ? i / (totalFrames - 1) : 0;

      if (sceneBitmap) {
        drawPhotoSceneFrame(ctx, sceneBitmap, progress, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      } else {
        drawFallbackStreetFrame(ctx, progress, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      }

      drawForegroundPillarOcclusion(ctx, timeSec, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      drawDocumentaryTimecode(ctx, i, SAMPLE_FPS, SAMPLE_WIDTH, SAMPLE_HEIGHT);

      await videoSource.add(timeSec, frameDuration);
    }

    videoSource.close();
    await output.finalize();

    const buffer = target.buffer;
    if (!buffer || buffer.byteLength === 0) {
      throw new Error('Sample MP4 generation produced an empty buffer.');
    }

    return new File([buffer], 'street_documentary_sample.mp4', {
      type: 'video/mp4',
      lastModified: Date.now(),
    });
  } catch (error) {
    await output.cancel().catch(() => {});
    throw error;
  } finally {
    sceneBitmap?.close();
  }
}
