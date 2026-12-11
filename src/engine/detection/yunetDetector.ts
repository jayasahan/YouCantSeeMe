import * as ortWasm from 'onnxruntime-web/wasm';
import type { InferenceSession } from 'onnxruntime-web/wasm';
import { YUNET_CONFIG } from '../constants';
import type { FaceDetection, InferenceBackend } from '../types';
import {
  computeLetterbox,
  decodeYuNetOutputs,
  rgbaToYunetBgrNchw,
  type YuNetTensorLike,
} from './yunetDecoder';

type OrtModule = typeof ortWasm;
type CanvasLike = OffscreenCanvas | HTMLCanvasElement;
type Canvas2DContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function isCrossOriginIsolated(): boolean {
  return typeof self !== 'undefined' && Boolean(self.crossOriginIsolated);
}

function getDesiredWasmThreads(): number {
  if (!isCrossOriginIsolated()) {
    return 1;
  }
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
  return Math.max(1, Math.min(4, cores));
}

export class YuNetDetector {
  private ort: OrtModule = ortWasm;
  private session: InferenceSession | null = null;
  private initPromise: Promise<InferenceBackend> | null = null;
  private backend: InferenceBackend = 'wasm-single';
  private inputName: string = 'input';
  private inputWidth: number = YUNET_CONFIG.inputWidth;
  private inputHeight: number = YUNET_CONFIG.inputHeight;

  private workCanvas: CanvasLike | null = null;
  private workCtx: Canvas2DContext | null = null;
  private inputBuffer: Float32Array | null = null;

  /**
   * Initializes the ONNX Runtime Web session for YuNet.
   * Idempotent: repeated or concurrent calls reuse the cached session/promise.
   */
  async init(): Promise<InferenceBackend> {
    if (this.session) {
      return this.backend;
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this.initializeSession().catch((error) => {
      this.initPromise = null;
      throw error;
    });

    return this.initPromise;
  }

  getBackend(): InferenceBackend {
    return this.backend;
  }

  private async initializeSession(): Promise<InferenceBackend> {
    const desiredThreads = getDesiredWasmThreads();

    // 1. Prefer multi-threaded SIMD WASM when cross-origin isolated.
    // For the ultra-lightweight 227 KB YuNet CNN, multi-threaded WASM SIMD avoids
    // WebGPU/JSPI worker readback stalls while running reliably across all browsers.
    if (desiredThreads > 1) {
      try {
        ortWasm.env.wasm.numThreads = desiredThreads;
        const session = await ortWasm.InferenceSession.create(YUNET_CONFIG.modelUrl, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        });

        this.configureSession(ortWasm, session, 'wasm-threaded');
        return this.backend;
      } catch (err) {
        console.warn(
          '[YCSM] Multi-threaded WASM initialization failed, falling back to single-threaded WASM:',
          err,
        );
      }
    }

    // 2. Guaranteed single-threaded WASM fallback
    ortWasm.env.wasm.numThreads = 1;
    const session = await ortWasm.InferenceSession.create(YUNET_CONFIG.modelUrl, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });

    this.configureSession(ortWasm, session, 'wasm-single');
    return this.backend;
  }

  private configureSession(
    ortModule: OrtModule,
    session: InferenceSession,
    backend: InferenceBackend,
  ): void {
    this.ort = ortModule;
    this.session = session;
    this.backend = backend;
    this.inputName = session.inputNames[0] ?? 'input';

    let targetWidth: number = YUNET_CONFIG.inputWidth;
    let targetHeight: number = YUNET_CONFIG.inputHeight;

    const meta = session.inputMetadata?.[0];
    if (meta && meta.isTensor && meta.shape.length === 4) {
      const hDim = meta.shape[2];
      const wDim = meta.shape[3];
      if (typeof hDim === 'number' && hDim > 0 && hDim % 32 === 0) {
        targetHeight = hDim;
      }
      if (typeof wDim === 'number' && wDim > 0 && wDim % 32 === 0) {
        targetWidth = wDim;
      }
    }

    this.inputWidth = targetWidth;
    this.inputHeight = targetHeight;
    this.inputBuffer = new Float32Array(3 * this.inputWidth * this.inputHeight);
  }

  private ensureWorkCanvas(): Canvas2DContext {
    if (
      this.workCanvas &&
      this.workCtx &&
      this.workCanvas.width === this.inputWidth &&
      this.workCanvas.height === this.inputHeight
    ) {
      return this.workCtx;
    }

    let canvas: CanvasLike;
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(this.inputWidth, this.inputHeight);
    } else if (typeof document !== 'undefined') {
      const el = document.createElement('canvas');
      el.width = this.inputWidth;
      el.height = this.inputHeight;
      canvas = el;
    } else {
      throw new Error('Neither OffscreenCanvas nor HTMLCanvasElement is available in this environment.');
    }

    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as Canvas2DContext | null;
    if (!ctx) {
      throw new Error('Failed to acquire 2D rendering context for YuNet preprocessing canvas.');
    }

    this.workCanvas = canvas;
    this.workCtx = ctx;
    return ctx;
  }

  /**
   * Runs YuNet face detection on a canvas or ImageBitmap source.
   * Letterboxes into the reusable 640×640 input surface, converts to raw [0, 255] BGR NCHW,
   * runs ONNX inference, disposes all tensors, and decodes bounding boxes + 5 landmarks.
   */
  async detectFromCanvas(
    source: OffscreenCanvas | HTMLCanvasElement | ImageBitmap,
    srcWidth: number,
    srcHeight: number,
    scoreThreshold: number,
  ): Promise<FaceDetection[]> {
    if (srcWidth <= 0 || srcHeight <= 0) {
      return [];
    }

    if (!this.session) {
      await this.init();
    }

    const session = this.session;
    if (!session) {
      throw new Error('YuNetDetector session is not available.');
    }

    const ctx = this.ensureWorkCanvas();
    const transform = computeLetterbox(srcWidth, srcHeight, this.inputWidth, this.inputHeight);

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, this.inputWidth, this.inputHeight);
    ctx.drawImage(
      source,
      0,
      0,
      srcWidth,
      srcHeight,
      transform.padX,
      transform.padY,
      srcWidth * transform.scale,
      srcHeight * transform.scale,
    );

    const imageData = ctx.getImageData(0, 0, this.inputWidth, this.inputHeight);
    const nchw = rgbaToYunetBgrNchw(
      imageData.data,
      this.inputWidth,
      this.inputHeight,
      this.inputBuffer ?? undefined,
    );
    this.inputBuffer = nchw;

    const inputTensor = new this.ort.Tensor('float32', nchw, [
      1,
      3,
      this.inputHeight,
      this.inputWidth,
    ]);

    let outputs: InferenceSession.ReturnType | null = null;
    try {
      outputs = await session.run({ [this.inputName]: inputTensor });
      const decodedMap: Record<string, YuNetTensorLike> = {};

      for (const [name, tensor] of Object.entries(outputs)) {
        const data =
          tensor.location === 'cpu'
            ? (tensor.data as Float32Array | ArrayLike<number>)
            : ((await tensor.getData()) as Float32Array | ArrayLike<number>);
        decodedMap[name] = { data, dims: tensor.dims };
      }

      return decodeYuNetOutputs(decodedMap, transform, scoreThreshold);
    } finally {
      inputTensor.dispose?.();
      if (outputs) {
        for (const tensor of Object.values(outputs)) {
          tensor.dispose?.();
        }
      }
    }
  }

  dispose(): void {
    const session = this.session;
    this.session = null;
    this.initPromise = null;
    this.workCanvas = null;
    this.workCtx = null;
    this.inputBuffer = null;

    if (session) {
      void session.release();
    }
  }
}
