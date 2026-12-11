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

const INIT_TIMEOUT_MS = 25_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s.`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function chooseAdaptiveInputDim(srcWidth: number, srcHeight: number): number {
  const maxDim = Math.max(srcWidth, srcHeight);
  if (maxDim <= 640) return 384;
  if (maxDim <= 1280) return 512;
  return YUNET_CONFIG.inputWidth;
}

export class YuNetDetector {
  private ort: OrtModule = ortWasm;
  private session: InferenceSession | null = null;
  private initPromise: Promise<InferenceBackend> | null = null;
  private backend: InferenceBackend = 'wasm-single';
  private inputName: string = 'input';
  private fixedInputWidth: number | null = null;
  private fixedInputHeight: number | null = null;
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
    // Always run single-threaded WASM SIMD inside our dedicated Web Worker.
    // Nested Emscripten pthread workers inside a Vite-bundled ES module worker
    // spawn recursive copies of the bundled worker via `new Worker(import.meta.url)`
    // and deadlock in production builds. Single-threaded SIMD WASM avoids nested
    // pthreads completely, uses less RAM, and runs reliably across all browsers.
    ortWasm.env.wasm.numThreads = 1;
    ortWasm.env.wasm.simd = true;

    const session = await withTimeout(
      ortWasm.InferenceSession.create(YUNET_CONFIG.modelUrl, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      }),
      INIT_TIMEOUT_MS,
      'YuNet ONNX session initialization',
    );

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

    let fixedW: number | null = null;
    let fixedH: number | null = null;

    const meta = session.inputMetadata?.[0];
    if (meta && meta.isTensor && meta.shape.length === 4) {
      const hDim = meta.shape[2];
      const wDim = meta.shape[3];
      if (typeof hDim === 'number' && hDim > 0 && hDim % 32 === 0) {
        fixedH = hDim;
      }
      if (typeof wDim === 'number' && wDim > 0 && wDim % 32 === 0) {
        fixedW = wDim;
      }
    }

    this.fixedInputWidth = fixedW;
    this.fixedInputHeight = fixedH;
    this.inputWidth = fixedW ?? YUNET_CONFIG.inputWidth;
    this.inputHeight = fixedH ?? YUNET_CONFIG.inputHeight;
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

    const adaptiveDim = chooseAdaptiveInputDim(srcWidth, srcHeight);
    const nextWidth = this.fixedInputWidth ?? adaptiveDim;
    const nextHeight = this.fixedInputHeight ?? adaptiveDim;
    if (nextWidth !== this.inputWidth || nextHeight !== this.inputHeight) {
      this.inputWidth = nextWidth;
      this.inputHeight = nextHeight;
      this.inputBuffer = new Float32Array(3 * this.inputWidth * this.inputHeight);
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
