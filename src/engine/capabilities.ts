import type { EngineCapabilities, InferenceBackend } from './types';

/**
 * Probes browser runtime capabilities required for local WebCodecs + ONNX execution.
 */
export function detectEngineCapabilities(): EngineCapabilities {
  const webCodecsSupported =
    typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined';

  const offscreenCanvasSupported = typeof OffscreenCanvas !== 'undefined';

  const webGpuSupported =
    typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu);

  const crossOriginIsolated =
    typeof globalThis !== 'undefined' &&
    Boolean((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated);

  const recommendedBackend: InferenceBackend = webGpuSupported
    ? 'webgpu'
    : crossOriginIsolated
      ? 'wasm-threaded'
      : 'wasm-single';

  let unsupportedReason: string | null = null;
  if (!webCodecsSupported) {
    unsupportedReason =
      'Your browser does not support the WebCodecs API (VideoEncoder & VideoDecoder) required for local video anonymization. Try Chromium/Chrome, Edge, Safari 17+, or Firefox 130+.';
  } else if (!offscreenCanvasSupported) {
    unsupportedReason =
      'Your browser does not support OffscreenCanvas for worker-thread video compositing. Please upgrade to a modern browser.';
  }

  return {
    webCodecsSupported,
    webGpuSupported,
    crossOriginIsolated,
    offscreenCanvasSupported,
    recommendedBackend,
    unsupportedReason,
  };
}
