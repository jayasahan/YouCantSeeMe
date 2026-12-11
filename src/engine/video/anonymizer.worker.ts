import {
  BlobSource,
  BufferTarget,
  Conversion,
  ConversionCanceledError,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  Quality,
  VideoSampleSink,
  WEBM,
  type ConversionOptions,
  type VideoSample,
} from 'mediabunny';
import { PRIVACY_PRESETS } from '../constants';
import { computeIoU, YuNetDetector } from '../detection';
import { FaceMaskRenderer } from '../masking/faceMaskRenderer';
import { PrivacyMetricsCollector } from '../privacy/privacyVerifier';
import {
  ExemptTrackMatcher,
  FaceTracker,
  detectionToMask,
  smoothTrackTimeline,
} from '../tracking';
import type {
  AnonymizationConfig,
  FaceDetection,
  GuardrailIssue,
  InferenceBackend,
  ProcessingProgress,
  TrackedFaceMask,
  VideoMetadata,
} from '../types';
import {
  buildOutputFileName,
  validateVideoGuardrails,
} from './guardrails';
import {
  cleanupOpfsTempFiles,
  computeExportDimensions,
  createOpfsExportSession,
  type OpfsExportSession,
} from './opfsStream';
import {
  createSegmentStreamSession,
  purgeExpiredJobs,
  segmentFileName,
  type CompletedSegmentMeta,
} from './opfsJobStore';
import { computeExportBitrateBps } from './qualityConfig';
import { stitchSegmentsLosslessly } from './segmentStitcher';
import type { WorkerRequest, WorkerResponse } from './workerProtocol';

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

const detector = new YuNetDetector();
const renderer = new FaceMaskRenderer();

// Note: Do NOT sweep `ycsm-temp` on every worker boot because chunked processing
// recycles workers between segments and after stitching while Stage 04 holds an
// active OPFS-backed export File. Orphaned temp exports are swept once on page
// load in LocalWorkerEngine and explicitly via CLEANUP_TEMP on reset/reconfigure.
void purgeExpiredJobs();

let initPromise: Promise<InferenceBackend> | null = null;
let initializedBackend: InferenceBackend | null = null;

let activeConversion: Conversion | null = null;
let activeProcessRequestId: string | null = null;
let cancelRequested = false;

let previewSourceCanvas: OffscreenCanvas | null = null;
let previewSourceCtx: OffscreenCanvasRenderingContext2D | null = null;
let previewOutputCanvas: OffscreenCanvas | null = null;
let previewOutputCtx: OffscreenCanvasRenderingContext2D | null = null;

function postResponse(message: WorkerResponse, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    workerScope.postMessage(message, transfer);
  } else {
    workerScope.postMessage(message);
  }
}

async function ensureDetectorReady(): Promise<InferenceBackend> {
  if (initializedBackend) {
    return initializedBackend;
  }
  if (!initPromise) {
    initPromise = detector
      .init()
      .then((backend) => {
        initializedBackend = backend;
        return backend;
      })
      .catch((error) => {
        initPromise = null;
        throw error;
      });
  }
  return initPromise;
}

function ensurePreviewCanvases(width: number, height: number): {
  srcCanvas: OffscreenCanvas;
  srcCtx: OffscreenCanvasRenderingContext2D;
  outCanvas: OffscreenCanvas;
  outCtx: OffscreenCanvasRenderingContext2D;
} {
  if (!previewSourceCanvas || previewSourceCanvas.width !== width || previewSourceCanvas.height !== height) {
    previewSourceCanvas = new OffscreenCanvas(width, height);
    previewSourceCtx = previewSourceCanvas.getContext('2d');
  }
  if (!previewOutputCanvas || previewOutputCanvas.width !== width || previewOutputCanvas.height !== height) {
    previewOutputCanvas = new OffscreenCanvas(width, height);
    previewOutputCtx = previewOutputCanvas.getContext('2d');
  }
  if (!previewSourceCtx || !previewOutputCtx) {
    throw new Error('Failed to create 2D OffscreenCanvas contexts for frame preview.');
  }
  return {
    srcCanvas: previewSourceCanvas,
    srcCtx: previewSourceCtx,
    outCanvas: previewOutputCanvas,
    outCtx: previewOutputCtx,
  };
}

function normalizeRotation(rotation: number): 0 | 90 | 180 | 270 {
  if (rotation === 90 || rotation === 180 || rotation === 270) {
    return rotation;
  }
  return 0;
}

async function handleInspectVideo(
  id: string,
  file: File,
): Promise<void> {
  const input = new Input({
    formats: [MP4, QTFF, WEBM],
    source: new BlobSource(file),
  });

  try {
    const readable = await input.canRead();
    if (!readable) {
      const emptyMeta: VideoMetadata = {
        fileName: file.name,
        fileSizeBytes: file.size,
        mimeType: file.type || 'application/octet-stream',
        durationSec: 0,
        width: 0,
        height: 0,
        displayWidth: 0,
        displayHeight: 0,
        rotation: 0,
        fps: 0,
        estimatedFrameCount: 0,
        hasAudio: false,
        videoCodec: null,
        audioCodec: null,
      };
      const issues: GuardrailIssue[] = [
        {
          code: 'UNSUPPORTED_FORMAT',
          severity: 'error',
          message: 'Unsupported or unreadable video container. Please use MP4, MOV, or WebM.',
        },
      ];
      postResponse({
        id,
        type: 'RESULT',
        operation: 'INSPECT_VIDEO',
        metadata: emptyMeta,
        issues,
      });
      return;
    }

    const [videoTrack, audioTrack] = await Promise.all([
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack(),
    ]);

    if (!videoTrack) {
      const emptyMeta: VideoMetadata = {
        fileName: file.name,
        fileSizeBytes: file.size,
        mimeType: file.type || (await input.getMimeType().catch(() => 'video/mp4')),
        durationSec: 0,
        width: 0,
        height: 0,
        displayWidth: 0,
        displayHeight: 0,
        rotation: 0,
        fps: 0,
        estimatedFrameCount: 0,
        hasAudio: audioTrack !== null,
        videoCodec: null,
        audioCodec: audioTrack ? await audioTrack.getCodec() : null,
      };
      const issues: GuardrailIssue[] = [
        {
          code: 'NO_VIDEO_TRACK',
          severity: 'error',
          message: 'No video track was found in this media file.',
        },
      ];
      postResponse({
        id,
        type: 'RESULT',
        operation: 'INSPECT_VIDEO',
        metadata: emptyMeta,
        issues,
      });
      return;
    }

    const [
      codedWidth,
      codedHeight,
      displayWidth,
      displayHeight,
      rotationRaw,
      videoCodec,
      canDecodeVideoTrack,
      durationSec,
      packetStats,
      audioCodec,
      detectedMime,
    ] = await Promise.all([
      videoTrack.getCodedWidth(),
      videoTrack.getCodedHeight(),
      videoTrack.getDisplayWidth(),
      videoTrack.getDisplayHeight(),
      videoTrack.getRotation(),
      videoTrack.getCodec(),
      videoTrack.canDecode(),
      input
        .computeDuration()
        .catch(() => videoTrack.computeDuration().catch(() => 0)),
      videoTrack
        .computePacketStats(180)
        .catch(() => ({ packetCount: 0, averagePacketRate: 30, averageBitrate: 0 })),
      audioTrack ? audioTrack.getCodec() : Promise.resolve(null),
      file.type
        ? Promise.resolve(file.type)
        : input.getMimeType().catch(() => 'video/mp4'),
    ]);

    const fps =
      Number.isFinite(packetStats.averagePacketRate) &&
      packetStats.averagePacketRate > 0 &&
      packetStats.averagePacketRate <= 240
        ? Number(packetStats.averagePacketRate.toFixed(2))
        : 30;

    const estimatedFrameCount = Math.max(
      packetStats.packetCount,
      Math.max(1, Math.round(durationSec * fps)),
    );

    const metadata: VideoMetadata = {
      fileName: file.name,
      fileSizeBytes: file.size,
      mimeType: detectedMime,
      durationSec: Number(durationSec.toFixed(3)),
      width: codedWidth,
      height: codedHeight,
      displayWidth,
      displayHeight,
      rotation: normalizeRotation(rotationRaw),
      fps,
      estimatedFrameCount,
      hasAudio: audioTrack !== null,
      videoCodec,
      audioCodec,
      averageBitrateBps:
        Number.isFinite(packetStats.averageBitrate) && packetStats.averageBitrate > 0
          ? Math.round(packetStats.averageBitrate)
          : undefined,
    };

    const issues = validateVideoGuardrails(metadata);
    if (!canDecodeVideoTrack) {
      issues.push({
        code: 'UNSUPPORTED_FORMAT',
        severity: 'error',
        message: `Your browser cannot decode this video codec (${videoCodec ?? 'unknown'}) locally via WebCodecs.`,
      });
    }

    postResponse({
      id,
      type: 'RESULT',
      operation: 'INSPECT_VIDEO',
      metadata,
      issues,
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'Failed to inspect video metadata.';
    postResponse({
      id,
      type: 'ERROR',
      code: 'UNSUPPORTED_FORMAT',
      message,
    });
  } finally {
    input.dispose();
  }
}

async function handlePreviewFrame(
  id: string,
  frameBitmap: ImageBitmap,
  config: AnonymizationConfig,
): Promise<void> {
  try {
    const backendUsed = await ensureDetectorReady();
    const width = frameBitmap.width;
    const height = frameBitmap.height;
    const { srcCanvas, srcCtx, outCanvas, outCtx } = ensurePreviewCanvases(width, height);

    srcCtx.clearRect(0, 0, width, height);
    srcCtx.drawImage(frameBitmap, 0, 0, width, height);

    const preset = PRIVACY_PRESETS[config.privacyStrength];
    const startMs = performance.now();
    const detections = await detector.detectFromCanvas(
      srcCanvas,
      width,
      height,
      preset.scoreThreshold,
      { tiled: Boolean(config.crowdRecallMode) },
    );
    const inferenceTimeMs = performance.now() - startMs;

    const masks = detections.map((det, index) =>
      detectionToMask(det, preset, index + 1),
    );

    const exemptMatcher = new ExemptTrackMatcher(config.exemptProfiles);
    const previewAnchorTime = config.exemptProfiles?.[0]?.anchorTimeSec ?? 0;
    const exemptedTrackIds = exemptMatcher.hasProfiles()
      ? exemptMatcher.matchFrameTracks(srcCtx, masks, width, height, previewAnchorTime)
      : new Set<number>();

    const masksToBlur = masks.filter((m) => !exemptedTrackIds.has(m.trackId));
    const exemptedDetectionIndices = masks
      .map((m, idx) => (exemptedTrackIds.has(m.trackId) ? idx : -1))
      .filter((idx) => idx >= 0);

    outCtx.clearRect(0, 0, width, height);
    outCtx.drawImage(srcCanvas, 0, 0);
    renderer.applyMasks(outCtx, srcCanvas, masksToBlur, config, width, height);

    const outBitmap = outCanvas.transferToImageBitmap();
    postResponse(
      {
        id,
        type: 'RESULT',
        operation: 'PREVIEW_FRAME',
        result: {
          bitmap: outBitmap,
          detections,
          masks: masksToBlur,
          exemptedDetectionIndices,
          inferenceTimeMs: Number(inferenceTimeMs.toFixed(2)),
          backendUsed,
        },
      },
      [outBitmap],
    );
  } finally {
    frameBitmap.close();
  }
}

async function initializeConversionWithFallbacks(
  input: Input,
  hasAudio: boolean,
  videoConfig: ConversionOptions['video'],
): Promise<{
  conversion: Conversion;
  opfsSession: OpfsExportSession | null;
  bufferTarget: BufferTarget | null;
  audioPreserved: boolean;
}> {
  const attempts: Array<{
    audio: ConversionOptions['audio'];
    video: ConversionOptions['video'];
  }> = [
    { audio: hasAudio ? {} : { discard: true }, video: videoConfig },
  ];

  if (hasAudio) {
    attempts.push({
      audio: { codec: 'aac', forceTranscode: true },
      video: videoConfig,
    });
    attempts.push({
      audio: { discard: true },
      video: videoConfig,
    });
  }

  // Fallback without pinning 'avc' if hardware/browser only supports another MP4 video codec
  if (videoConfig && !Array.isArray(videoConfig) && typeof videoConfig === 'object') {
    const { codec: _omittedCodec, ...relaxedVideo } = videoConfig;
    attempts.push({
      audio: hasAudio ? {} : { discard: true },
      video: relaxedVideo,
    });
    if (hasAudio) {
      attempts.push({
        audio: { discard: true },
        video: relaxedVideo,
      });
    }
  }

  let lastReason = 'Unable to configure a valid WebCodecs MP4 conversion pipeline.';

  for (const attempt of attempts) {
    // Prefer OPFS disk-backed StreamTarget for flat memory on 5-min / 4K / 250 MB videos;
    // fall back to in-memory BufferTarget when OPFS is unavailable (e.g. private windows).
    const opfsSession = await createOpfsExportSession();
    const bufferTarget = opfsSession ? null : new BufferTarget();
    const output = new Output({
      format: new Mp4OutputFormat({
        fastStart: opfsSession ? false : 'in-memory',
      }),
      target: opfsSession ? opfsSession.target : (bufferTarget as BufferTarget),
    });

    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      showWarnings: false,
      video: attempt.video,
      audio: attempt.audio,
    });

    if (conversion.isValid) {
      const hasOutputVideo = conversion.utilizedTracks.some((t) => t.isVideoTrack());
      if (hasOutputVideo) {
        const audioPreserved = conversion.utilizedTracks.some((t) => t.isAudioTrack());
        return { conversion, opfsSession, bufferTarget, audioPreserved };
      }
    }

    if (opfsSession) {
      await opfsSession.abort();
    }

    if (conversion.discardedTracks.length > 0) {
      lastReason = conversion.discardedTracks
        .map((d) => `${d.track.type}: ${d.reason}`)
        .join(', ');
    }
  }

  throw new Error(`Could not initialize local MP4 encoder (${lastReason}).`);
}

async function handleProcessVideo(
  id: string,
  file: File,
  config: AnonymizationConfig,
): Promise<void> {
  const overallStartMs = performance.now();
  activeProcessRequestId = id;
  cancelRequested = false;

  const emitProgress = (progress: ProcessingProgress): void => {
    const transfer: Transferable[] = progress.previewBitmap
      ? [progress.previewBitmap]
      : [];
    postResponse(
      {
        id,
        type: 'PROGRESS',
        progress,
      },
      transfer,
    );
  };

  let input: Input | null = null;
  let activeOpfsSession: OpfsExportSession | null = null;
  let exportFinalized = false;

  try {
    if (!initializedBackend) {
      emitProgress({
        phase: 'loading-model',
        progress: 0.02,
        processedFrames: 0,
        estimatedTotalFrames: 0,
        currentFacesDetected: 0,
        activeMaskedTracks: 0,
        fps: 0,
        elapsedMs: 0,
        etaMs: null,
      });
    }

    const backendUsed = await ensureDetectorReady();

    if (cancelRequested) {
      postResponse({
        id,
        type: 'ERROR',
        code: 'CANCELLED',
        message: 'Processing canceled before start.',
      });
      return;
    }

    emitProgress({
      phase: 'demuxing',
      progress: 0.05,
      processedFrames: 0,
      estimatedTotalFrames: 0,
      currentFacesDetected: 0,
      activeMaskedTracks: 0,
      fps: 0,
      elapsedMs: Math.round(performance.now() - overallStartMs),
      etaMs: null,
    });

    input = new Input({
      formats: [MP4, QTFF, WEBM],
      source: new BlobSource(file),
    });

    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      throw new Error('No decodable video track found in input file.');
    }

    const [displayW, displayH, durationSec, packetStats, audioTrack] = await Promise.all([
      videoTrack.getDisplayWidth(),
      videoTrack.getDisplayHeight(),
      input.computeDuration().catch(() => videoTrack.computeDuration().catch(() => 0)),
      videoTrack
        .computePacketStats(180)
        .catch(() => ({ packetCount: 0, averagePacketRate: 30, averageBitrate: 0 })),
      input.getPrimaryAudioTrack(),
    ]);

    const { width: evenDisplayW, height: evenDisplayH } = computeExportDimensions(
      displayW,
      displayH,
      Boolean(config.downscaleTo1080p),
    );
    const estimatedFps =
      Number.isFinite(packetStats.averagePacketRate) &&
      packetStats.averagePacketRate > 0 &&
      packetStats.averagePacketRate <= 240
        ? packetStats.averagePacketRate
        : 30;
    const estimatedTotalFrames = Math.max(
      1,
      Math.max(packetStats.packetCount, Math.round(durationSec * estimatedFps)),
    );

    const sourceCanvas = new OffscreenCanvas(evenDisplayW, evenDisplayH);
    const sourceCtx = sourceCanvas.getContext('2d');
    const outputCanvas = new OffscreenCanvas(evenDisplayW, evenDisplayH);
    const outputCtx = outputCanvas.getContext('2d');

    if (!sourceCtx || !outputCtx) {
      throw new Error('Failed to initialize OffscreenCanvas 2D contexts for video processing.');
    }

    const previewWidth = Math.min(320, evenDisplayW);
    const previewHeight = Math.max(
      2,
      Math.round((previewWidth / evenDisplayW) * evenDisplayH),
    );
    const livePreviewCanvas = new OffscreenCanvas(previewWidth, previewHeight);
    const livePreviewCtx = livePreviewCanvas.getContext('2d');

    const preset = PRIVACY_PRESETS[config.privacyStrength];
    const tracker = new FaceTracker(preset, config.temporalSmoothing);
    const exemptMatcher = new ExemptTrackMatcher(config.exemptProfiles);
    const metrics = new PrivacyMetricsCollector();
    const useTiled = Boolean(config.crowdRecallMode);
    const useTwoPass = Boolean(config.twoPassSmoothing);

    let smoothedTimeline: TrackedFaceMask[][] | null = null;
    const processingStartMs = performance.now();

    // Optional Pass 1: Scan video tracks first, then smooth bidirectionally (zero lag & gap bridge)
    if (useTwoPass) {
      const rawTimeline: TrackedFaceMask[][] = [];
      const sink = new VideoSampleSink(videoTrack);
      let scanFrames = 0;
      let scanPrevTs: number | null = null;
      let lastScanProgressMs = 0;

      for await (const sample of sink.samples()) {
        try {
          if (cancelRequested) {
            throw new ConversionCanceledError('Processing canceled by user.');
          }

          sourceCtx.clearRect(0, 0, evenDisplayW, evenDisplayH);
          sample.draw(sourceCtx, 0, 0, evenDisplayW, evenDisplayH);

          const sampleTs = Number.isFinite(sample.timestamp) ? sample.timestamp : 0;
          const nominalFrameSec = 1 / estimatedFps;
          const deltaSec =
            scanPrevTs !== null
              ? sampleTs - scanPrevTs
              : sample.duration > 0 && Number.isFinite(sample.duration)
                ? sample.duration
                : nominalFrameSec;
          const dtFrames =
            Number.isFinite(deltaSec) && deltaSec > 0
              ? Math.max(0.25, Math.min(4, deltaSec / nominalFrameSec))
              : 1;
          scanPrevTs = sampleTs;

          const shouldDetect =
            scanFrames === 0 ||
            config.detectEveryNFrames === 1 ||
            scanFrames % config.detectEveryNFrames === 0;

          let detections: FaceDetection[] = [];
          if (shouldDetect) {
            detections = await detector.detectFromCanvas(
              sourceCanvas,
              evenDisplayW,
              evenDisplayH,
              preset.scoreThreshold,
              { tiled: useTiled },
            );
          }

          const tracked = tracker.update(detections, evenDisplayW, evenDisplayH, dtFrames);
          rawTimeline.push(tracked.masks);
          scanFrames += 1;

          const nowMs = performance.now();
          if (scanFrames === 1 || nowMs - lastScanProgressMs >= 140) {
            lastScanProgressMs = nowMs;
            const elapsedMs = Math.max(1, nowMs - processingStartMs);
            const scanFps = scanFrames / (elapsedMs / 1000);
            const scanRatio = Math.min(1, scanFrames / estimatedTotalFrames);
            const overallProgress = 0.06 + scanRatio * 0.44;
            const remainingScan = Math.max(0, estimatedTotalFrames - scanFrames);
            const etaMs =
              scanFps > 0.1
                ? Math.round(((remainingScan + estimatedTotalFrames * 0.35) / scanFps) * 1000)
                : null;

            emitProgress({
              phase: 'scanning',
              progress: overallProgress,
              processedFrames: scanFrames,
              estimatedTotalFrames,
              currentFacesDetected: shouldDetect ? detections.length : tracked.masks.length,
              activeMaskedTracks: tracked.masks.length,
              fps: Number(scanFps.toFixed(1)),
              elapsedMs: Math.round(nowMs - overallStartMs),
              etaMs,
            });
          }
        } finally {
          sample.close();
        }
      }

      smoothedTimeline = smoothTrackTimeline(rawTimeline, {
        leadInFrames: 3,
        maxBridgeGap: preset.coastFrames * 2,
        smoothWindow: 2,
        frameWidth: evenDisplayW,
        frameHeight: evenDisplayH,
      });
    }

    let processedFrames = 0;
    let framesWithFacesCounter = 0;
    let prevTimestampSec: number | null = null;
    let lastProgressSentMs = 0;
    let lastPreviewSentMs = 0;
    let mediabunnyProgress = 0;
    const renderStartMs = performance.now();

    const processSample = async (sample: VideoSample): Promise<OffscreenCanvas> => {
      if (cancelRequested) {
        throw new ConversionCanceledError('Processing canceled by user.');
      }

      // Draw upright, properly scaled frame onto reusable sourceCanvas
      sourceCtx.clearRect(0, 0, evenDisplayW, evenDisplayH);
      sample.draw(sourceCtx, 0, 0, evenDisplayW, evenDisplayH);

      const sampleTimestamp = Number.isFinite(sample.timestamp) ? sample.timestamp : 0;

      let activeMasks: TrackedFaceMask[];
      let currentDetectedCount = 0;
      let coastedCount = 0;
      let lowConfidenceCount = 0;

      if (smoothedTimeline) {
        // Pass 2: reuse bidirectional smoothed timeline with zero redundant YuNet runs
        const idx = Math.min(processedFrames, Math.max(0, smoothedTimeline.length - 1));
        activeMasks = smoothedTimeline.length > 0 ? smoothedTimeline[idx] : [];
        currentDetectedCount = activeMasks.length;
        coastedCount = activeMasks.filter((m) => m.isCoasted).length;
        lowConfidenceCount = activeMasks.filter((m) => m.score < preset.scoreThreshold + 0.08).length;
      } else {
        const nominalFrameSec = 1 / estimatedFps;
        const deltaSec =
          prevTimestampSec !== null
            ? sampleTimestamp - prevTimestampSec
            : sample.duration > 0 && Number.isFinite(sample.duration)
              ? sample.duration
              : nominalFrameSec;
        const dtFrames =
          Number.isFinite(deltaSec) && deltaSec > 0
            ? Math.max(0.25, Math.min(4, deltaSec / nominalFrameSec))
            : 1;
        prevTimestampSec = sampleTimestamp;

        const shouldDetect =
          processedFrames === 0 ||
          config.detectEveryNFrames === 1 ||
          processedFrames % config.detectEveryNFrames === 0;

        let detections: FaceDetection[] = [];
        if (shouldDetect) {
          detections = await detector.detectFromCanvas(
            sourceCanvas,
            evenDisplayW,
            evenDisplayH,
            preset.scoreThreshold,
            { tiled: useTiled },
          );
        }

        const tracked = tracker.update(detections, evenDisplayW, evenDisplayH, dtFrames);
        activeMasks = tracked.masks;
        currentDetectedCount = shouldDetect ? detections.length : tracked.masks.length;
        coastedCount = shouldDetect ? tracked.coastedCount : 0;
        lowConfidenceCount = shouldDetect ? tracked.lowConfidenceCount : 0;
      }

      // Exempt consenting subjects (1-to-1 track binding) while keeping bystanders anonymized
      const exemptedIds = exemptMatcher.hasProfiles()
        ? exemptMatcher.matchFrameTracks(
            sourceCtx,
            activeMasks,
            evenDisplayW,
            evenDisplayH,
            sampleTimestamp,
          )
        : new Set<number>();

      const masksToBlur =
        exemptedIds.size > 0
          ? activeMasks.filter((m) => !exemptedIds.has(m.trackId))
          : activeMasks;
      const exemptedMasks =
        exemptedIds.size > 0
          ? activeMasks.filter((m) => exemptedIds.has(m.trackId))
          : [];

      // Copy original frame to outputCanvas and composite masks for bystanders only
      outputCtx.clearRect(0, 0, evenDisplayW, evenDisplayH);
      outputCtx.drawImage(sourceCanvas, 0, 0);
      renderer.applyMasks(
        outputCtx,
        sourceCanvas,
        masksToBlur,
        config,
        evenDisplayW,
        evenDisplayH,
      );

      // Sampled post-mask privacy verification pass (~every 15th frame containing blurred faces)
      if (config.privacyVerification && masksToBlur.length > 0) {
        framesWithFacesCounter += 1;
        if (framesWithFacesCounter === 1 || framesWithFacesCounter % 15 === 0) {
          const verifyThreshold = Math.max(0.7, preset.scoreThreshold + 0.15);
          const residualAll = await detector.detectFromCanvas(
            outputCanvas,
            evenDisplayW,
            evenDisplayH,
            verifyThreshold,
          );
          // Exclude intentionally unblurred consenting subjects from residual verification alerts
          const residualBystanders =
            exemptedMasks.length > 0
              ? residualAll.filter(
                  (det) =>
                    !exemptedMasks.some((ex) => computeIoU(det.box, ex.box) > 0.18),
                )
              : residualAll;
          metrics.recordVerificationCheck(sampleTimestamp, residualBystanders.length);
        }
      }

      metrics.recordFrame(
        sampleTimestamp,
        currentDetectedCount,
        masksToBlur,
        coastedCount,
        lowConfidenceCount,
      );

      processedFrames += 1;

      const nowMs = performance.now();
      const shouldEmitProgress =
        processedFrames === 1 || nowMs - lastProgressSentMs >= 120;

      if (shouldEmitProgress) {
        lastProgressSentMs = nowMs;
        const elapsedMs = Math.max(1, nowMs - renderStartMs);
        const currentFps = processedFrames / (elapsedMs / 1000);
        const frameRatio = Math.min(1, processedFrames / estimatedTotalFrames);
        const normalizedProgress = smoothedTimeline
          ? Math.max(0.5, Math.min(0.96, 0.5 + frameRatio * 0.46))
          : Math.max(
              0.06,
              Math.min(0.96, Math.max(frameRatio * 0.96, mediabunnyProgress * 0.94 + 0.05)),
            );
        const remainingFrames = Math.max(0, estimatedTotalFrames - processedFrames);
        const etaMs =
          currentFps > 0.1
            ? Math.round((remainingFrames / currentFps) * 1000)
            : null;

        let previewBitmap: ImageBitmap | undefined;
        if (
          livePreviewCtx &&
          (processedFrames === 1 || nowMs - lastPreviewSentMs >= 350)
        ) {
          lastPreviewSentMs = nowMs;
          livePreviewCtx.drawImage(
            outputCanvas,
            0,
            0,
            evenDisplayW,
            evenDisplayH,
            0,
            0,
            previewWidth,
            previewHeight,
          );
          previewBitmap = livePreviewCanvas.transferToImageBitmap();
        }

        emitProgress({
          phase: 'processing',
          progress: normalizedProgress,
          processedFrames,
          estimatedTotalFrames,
          currentFacesDetected: currentDetectedCount,
          activeMaskedTracks: activeMasks.length,
          fps: Number(currentFps.toFixed(1)),
          elapsedMs: Math.round(nowMs - overallStartMs),
          etaMs,
          previewBitmap,
        });
      }

      return outputCanvas;
    };

    const targetBitrateBps = computeExportBitrateBps({
      quality: config.exportQuality ?? 'match-source',
      sourceBitrateBps:
        Number.isFinite(packetStats.averageBitrate) && packetStats.averageBitrate > 0
          ? packetStats.averageBitrate
          : undefined,
      sourceWidth: displayW,
      sourceHeight: displayH,
      outputWidth: evenDisplayW,
      outputHeight: evenDisplayH,
      fps: estimatedFps,
    });

    const { conversion, opfsSession, bufferTarget, audioPreserved } =
      await initializeConversionWithFallbacks(input, audioTrack !== null, {
        allowTransformationMetadata: false,
        width: evenDisplayW,
        height: evenDisplayH,
        fit: 'fill',
        codec: 'avc',
        quality: new Quality({
          bitrate: targetBitrateBps,
          bitrateMode: 'variable',
        }),
        forceTranscode: true,
        process: processSample,
      });

    activeOpfsSession = opfsSession;
    activeConversion = conversion;
    conversion.onProgress = (progressValue) => {
      mediabunnyProgress = progressValue;
    };

    await conversion.execute();

    emitProgress({
      phase: 'finalizing',
      progress: 0.98,
      processedFrames,
      estimatedTotalFrames: Math.max(estimatedTotalFrames, processedFrames),
      currentFacesDetected: 0,
      activeMaskedTracks: 0,
      fps: Number(
        (processedFrames / Math.max(0.001, (performance.now() - processingStartMs) / 1000)).toFixed(1),
      ),
      elapsedMs: Math.round(performance.now() - overallStartMs),
      etaMs: 0,
    });

    const outputFileName = buildOutputFileName(file.name);
    const totalProcessingMs = performance.now() - overallStartMs;

    if (opfsSession) {
      const outputFile = await opfsSession.finalize(outputFileName);
      exportFinalized = true;
      if (outputFile.size === 0) {
        await opfsSession.abort();
        throw new Error('MP4 streaming finished with an empty output file.');
      }

      // Sweep any older temp files while keeping the newly finalized OPFS export intact
      void cleanupOpfsTempFiles(opfsSession.fileName);

      const measuredBitrateBps =
        durationSec > 0 ? Math.round((outputFile.size * 8) / durationSec) : undefined;

      const report = metrics.buildReport({
        uniqueTracksCreated: tracker.getTotalUniqueTracks(),
        processingTimeMs: totalProcessingMs,
        videoDurationSec: durationSec,
        backendUsed,
        outputSizeBytes: outputFile.size,
        audioPreserved,
        storageMode: 'opfs',
        blurEngine: renderer.getBlurEngine(),
        outputBitrateBps: measuredBitrateBps,
        exemptedTracksCount: exemptMatcher.getUniqueExemptedTrackCount(),
      });

      postResponse({
        id,
        type: 'RESULT',
        operation: 'PROCESS_VIDEO',
        outputBlob: outputFile,
        outputFileName,
        report,
      });
    } else {
      const outputBuffer = bufferTarget?.buffer ?? null;
      if (!outputBuffer || outputBuffer.byteLength === 0) {
        throw new Error('MP4 muxing finished with an empty output buffer.');
      }

      const measuredBitrateBps =
        durationSec > 0
          ? Math.round((outputBuffer.byteLength * 8) / durationSec)
          : undefined;

      const report = metrics.buildReport({
        uniqueTracksCreated: tracker.getTotalUniqueTracks(),
        processingTimeMs: totalProcessingMs,
        videoDurationSec: durationSec,
        backendUsed,
        outputSizeBytes: outputBuffer.byteLength,
        audioPreserved,
        storageMode: 'memory',
        blurEngine: renderer.getBlurEngine(),
        outputBitrateBps: measuredBitrateBps,
        exemptedTracksCount: exemptMatcher.getUniqueExemptedTrackCount(),
      });

      postResponse(
        {
          id,
          type: 'RESULT',
          operation: 'PROCESS_VIDEO',
          outputBuffer,
          outputFileName,
          report,
        },
        [outputBuffer],
      );
    }
  } catch (error) {
    if (error instanceof ConversionCanceledError || cancelRequested) {
      postResponse({
        id,
        type: 'ERROR',
        code: 'CANCELLED',
        message: 'Video anonymization was canceled.',
      });
    } else {
      const message =
        error instanceof Error ? error.message : 'Video anonymization failed.';
      postResponse({
        id,
        type: 'ERROR',
        code: 'PROCESSING_ERROR',
        message,
      });
    }
  } finally {
    if (activeOpfsSession && !exportFinalized) {
      await activeOpfsSession.abort();
    }
    activeConversion = null;
    activeProcessRequestId = null;
    cancelRequested = false;
    input?.dispose();
  }
}

async function handleProcessSegment(
  id: string,
  jobId: string,
  segmentIndex: number,
  startSec: number,
  endSec: number,
  file: File,
  config: AnonymizationConfig,
): Promise<void> {
  const overallStartMs = performance.now();
  activeProcessRequestId = id;
  cancelRequested = false;

  const emitProgress = (progress: ProcessingProgress): void => {
    const transfer: Transferable[] = progress.previewBitmap
      ? [progress.previewBitmap]
      : [];
    postResponse(
      {
        id,
        type: 'PROGRESS',
        progress,
      },
      transfer,
    );
  };

  let input: Input | null = null;
  let segSession: OpfsExportSession | null = null;
  let finalized = false;

  try {
    const backendUsed = await ensureDetectorReady();
    if (cancelRequested) {
      throw new ConversionCanceledError('Segment canceled before start.');
    }

    input = new Input({
      formats: [MP4, QTFF, WEBM],
      source: new BlobSource(file),
    });

    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) {
      throw new Error('No decodable video track found in input file.');
    }

    const [displayW, displayH, packetStats] = await Promise.all([
      videoTrack.getDisplayWidth(),
      videoTrack.getDisplayHeight(),
      videoTrack
        .computePacketStats(180)
        .catch(() => ({ packetCount: 0, averagePacketRate: 30, averageBitrate: 0 })),
    ]);

    const { width: evenDisplayW, height: evenDisplayH } = computeExportDimensions(
      displayW,
      displayH,
      Boolean(config.downscaleTo1080p),
    );
    const estimatedFps =
      Number.isFinite(packetStats.averagePacketRate) &&
      packetStats.averagePacketRate > 0 &&
      packetStats.averagePacketRate <= 240
        ? packetStats.averagePacketRate
        : 30;
    const segDurationSec = Math.max(0.1, endSec - startSec);
    const estimatedSegFrames = Math.max(1, Math.round(segDurationSec * estimatedFps));

    const sourceCanvas = new OffscreenCanvas(evenDisplayW, evenDisplayH);
    const sourceCtx = sourceCanvas.getContext('2d');
    const outputCanvas = new OffscreenCanvas(evenDisplayW, evenDisplayH);
    const outputCtx = outputCanvas.getContext('2d');
    if (!sourceCtx || !outputCtx) {
      throw new Error('Failed to initialize OffscreenCanvas 2D contexts for segment.');
    }

    const previewWidth = Math.min(320, evenDisplayW);
    const previewHeight = Math.max(2, Math.round((previewWidth / evenDisplayW) * evenDisplayH));
    const livePreviewCanvas = new OffscreenCanvas(previewWidth, previewHeight);
    const livePreviewCtx = livePreviewCanvas.getContext('2d');

    const preset = PRIVACY_PRESETS[config.privacyStrength];
    const tracker = new FaceTracker(preset, config.temporalSmoothing);
    const exemptMatcher = new ExemptTrackMatcher(config.exemptProfiles);
    const metrics = new PrivacyMetricsCollector();
    const useTiled = Boolean(config.crowdRecallMode);
    const useTwoPass = Boolean(config.twoPassSmoothing);

    let smoothedTimeline: TrackedFaceMask[][] | null = null;
    const processingStartMs = performance.now();

    if (useTwoPass) {
      const rawTimeline: TrackedFaceMask[][] = [];
      const sink = new VideoSampleSink(videoTrack);
      let scanFrames = 0;
      let scanPrevTs: number | null = null;
      let lastScanProgressMs = 0;

      for await (const sample of sink.samples(startSec, endSec)) {
        try {
          if (cancelRequested) {
            throw new ConversionCanceledError('Segment scan canceled by user.');
          }
          sourceCtx.clearRect(0, 0, evenDisplayW, evenDisplayH);
          sample.draw(sourceCtx, 0, 0, evenDisplayW, evenDisplayH);

          const sampleTs = Number.isFinite(sample.timestamp) ? sample.timestamp : startSec;
          const nominalFrameSec = 1 / estimatedFps;
          const deltaSec =
            scanPrevTs !== null
              ? sampleTs - scanPrevTs
              : sample.duration > 0 && Number.isFinite(sample.duration)
                ? sample.duration
                : nominalFrameSec;
          const dtFrames =
            Number.isFinite(deltaSec) && deltaSec > 0
              ? Math.max(0.25, Math.min(4, deltaSec / nominalFrameSec))
              : 1;
          scanPrevTs = sampleTs;

          const shouldDetect =
            scanFrames === 0 ||
            config.detectEveryNFrames === 1 ||
            scanFrames % config.detectEveryNFrames === 0;

          let detections: FaceDetection[] = [];
          if (shouldDetect) {
            detections = await detector.detectFromCanvas(
              sourceCanvas,
              evenDisplayW,
              evenDisplayH,
              preset.scoreThreshold,
              { tiled: useTiled },
            );
          }

          const tracked = tracker.update(detections, evenDisplayW, evenDisplayH, dtFrames);
          rawTimeline.push(tracked.masks);
          scanFrames += 1;

          const nowMs = performance.now();
          if (scanFrames === 1 || nowMs - lastScanProgressMs >= 160) {
            lastScanProgressMs = nowMs;
            const elapsedMs = Math.max(1, nowMs - processingStartMs);
            const scanFps = scanFrames / (elapsedMs / 1000);
            emitProgress({
              phase: 'scanning',
              progress: Math.min(0.48, (scanFrames / estimatedSegFrames) * 0.48),
              processedFrames: scanFrames,
              estimatedTotalFrames: estimatedSegFrames,
              currentFacesDetected: shouldDetect ? detections.length : tracked.masks.length,
              activeMaskedTracks: tracked.masks.length,
              fps: Number(scanFps.toFixed(1)),
              elapsedMs: Math.round(nowMs - overallStartMs),
              etaMs: null,
            });
          }
        } finally {
          sample.close();
        }
      }

      smoothedTimeline = smoothTrackTimeline(rawTimeline, {
        leadInFrames: 3,
        maxBridgeGap: preset.coastFrames * 2,
        smoothWindow: 2,
        frameWidth: evenDisplayW,
        frameHeight: evenDisplayH,
      });
    }

    segSession = await createSegmentStreamSession(jobId, segmentIndex);
    if (!segSession) {
      throw new Error(
        'OPFS disk storage is required for chunked long-video processing in this browser.',
      );
    }

    let processedFrames = 0;
    let framesWithFacesCounter = 0;
    let prevTimestampSec: number | null = null;
    let lastProgressSentMs = 0;
    let lastPreviewSentMs = 0;
    let lastActiveMasks: TrackedFaceMask[] = [];
    let actualSegDuration = segDurationSec;
    const renderStartMs = performance.now();

    const processSample = async (sample: VideoSample): Promise<OffscreenCanvas> => {
      if (cancelRequested) {
        throw new ConversionCanceledError('Segment processing canceled by user.');
      }

      sourceCtx.clearRect(0, 0, evenDisplayW, evenDisplayH);
      sample.draw(sourceCtx, 0, 0, evenDisplayW, evenDisplayH);

      const localTs = Number.isFinite(sample.timestamp) ? sample.timestamp : 0;
      const globalTs = startSec + localTs;
      const sampleEnd = localTs + (sample.duration > 0 && Number.isFinite(sample.duration) ? sample.duration : 1 / estimatedFps);
      if (sampleEnd > actualSegDuration || processedFrames === 0) {
        actualSegDuration = Math.max(0.05, sampleEnd);
      }

      let activeMasks: TrackedFaceMask[];
      let currentDetectedCount = 0;
      let coastedCount = 0;
      let lowConfidenceCount = 0;

      if (smoothedTimeline) {
        const idx = Math.min(processedFrames, Math.max(0, smoothedTimeline.length - 1));
        activeMasks = smoothedTimeline.length > 0 ? smoothedTimeline[idx] : [];
        currentDetectedCount = activeMasks.length;
        coastedCount = activeMasks.filter((m) => m.isCoasted).length;
        lowConfidenceCount = activeMasks.filter(
          (m) => m.score < preset.scoreThreshold + 0.08,
        ).length;
      } else {
        const nominalFrameSec = 1 / estimatedFps;
        const deltaSec =
          prevTimestampSec !== null
            ? localTs - prevTimestampSec
            : sample.duration > 0 && Number.isFinite(sample.duration)
              ? sample.duration
              : nominalFrameSec;
        const dtFrames =
          Number.isFinite(deltaSec) && deltaSec > 0
            ? Math.max(0.25, Math.min(4, deltaSec / nominalFrameSec))
            : 1;
        prevTimestampSec = localTs;

        const shouldDetect =
          processedFrames === 0 ||
          config.detectEveryNFrames === 1 ||
          processedFrames % config.detectEveryNFrames === 0;

        let detections: FaceDetection[] = [];
        if (shouldDetect) {
          detections = await detector.detectFromCanvas(
            sourceCanvas,
            evenDisplayW,
            evenDisplayH,
            preset.scoreThreshold,
            { tiled: useTiled },
          );
        }

        const tracked = tracker.update(detections, evenDisplayW, evenDisplayH, dtFrames);
        activeMasks = tracked.masks;
        currentDetectedCount = shouldDetect ? detections.length : tracked.masks.length;
        coastedCount = shouldDetect ? tracked.coastedCount : 0;
        lowConfidenceCount = shouldDetect ? tracked.lowConfidenceCount : 0;
      }

      lastActiveMasks = activeMasks;

      const exemptedIds = exemptMatcher.hasProfiles()
        ? exemptMatcher.matchFrameTracks(
            sourceCtx,
            activeMasks,
            evenDisplayW,
            evenDisplayH,
            globalTs,
          )
        : new Set<number>();

      const masksToBlur =
        exemptedIds.size > 0
          ? activeMasks.filter((m) => !exemptedIds.has(m.trackId))
          : activeMasks;
      const exemptedMasks =
        exemptedIds.size > 0
          ? activeMasks.filter((m) => exemptedIds.has(m.trackId))
          : [];

      outputCtx.clearRect(0, 0, evenDisplayW, evenDisplayH);
      outputCtx.drawImage(sourceCanvas, 0, 0);
      renderer.applyMasks(
        outputCtx,
        sourceCanvas,
        masksToBlur,
        config,
        evenDisplayW,
        evenDisplayH,
      );

      if (config.privacyVerification && masksToBlur.length > 0) {
        framesWithFacesCounter += 1;
        if (framesWithFacesCounter === 1 || framesWithFacesCounter % 15 === 0) {
          const verifyThreshold = Math.max(0.7, preset.scoreThreshold + 0.15);
          const residualAll = await detector.detectFromCanvas(
            outputCanvas,
            evenDisplayW,
            evenDisplayH,
            verifyThreshold,
          );
          const residualBystanders =
            exemptedMasks.length > 0
              ? residualAll.filter(
                  (det) => !exemptedMasks.some((ex) => computeIoU(det.box, ex.box) > 0.18),
                )
              : residualAll;
          metrics.recordVerificationCheck(globalTs, residualBystanders.length);
        }
      }

      metrics.recordFrame(
        globalTs,
        currentDetectedCount,
        masksToBlur,
        coastedCount,
        lowConfidenceCount,
      );

      processedFrames += 1;

      const nowMs = performance.now();
      if (processedFrames === 1 || nowMs - lastProgressSentMs >= 140) {
        lastProgressSentMs = nowMs;
        const elapsedMs = Math.max(1, nowMs - renderStartMs);
        const currentFps = processedFrames / (elapsedMs / 1000);
        const frameRatio = Math.min(0.99, processedFrames / estimatedSegFrames);
        const segProgress = smoothedTimeline ? 0.5 + frameRatio * 0.49 : frameRatio;

        let previewBitmap: ImageBitmap | undefined;
        if (livePreviewCtx && (processedFrames === 1 || nowMs - lastPreviewSentMs >= 400)) {
          lastPreviewSentMs = nowMs;
          livePreviewCtx.drawImage(
            outputCanvas,
            0,
            0,
            evenDisplayW,
            evenDisplayH,
            0,
            0,
            previewWidth,
            previewHeight,
          );
          previewBitmap = livePreviewCanvas.transferToImageBitmap();
        }

        emitProgress({
          phase: 'processing',
          progress: segProgress,
          processedFrames,
          estimatedTotalFrames: estimatedSegFrames,
          currentFacesDetected: currentDetectedCount,
          activeMaskedTracks: masksToBlur.length,
          fps: Number(currentFps.toFixed(1)),
          elapsedMs: Math.round(nowMs - overallStartMs),
          etaMs: null,
          previewBitmap,
        });
      }

      return outputCanvas;
    };

    const targetBitrateBps = computeExportBitrateBps({
      quality: config.exportQuality ?? 'match-source',
      sourceBitrateBps:
        Number.isFinite(packetStats.averageBitrate) && packetStats.averageBitrate > 0
          ? packetStats.averageBitrate
          : undefined,
      sourceWidth: displayW,
      sourceHeight: displayH,
      outputWidth: evenDisplayW,
      outputHeight: evenDisplayH,
      fps: estimatedFps,
    });

    const segOutput = new Output({
      format: new Mp4OutputFormat({ fastStart: false }),
      target: segSession.target,
    });

    // Video-only segment conversion (original audio is remuxed uncut during the final stitch pass!)
    const conversion = await Conversion.init({
      input,
      output: segOutput,
      tracks: 'primary',
      showWarnings: false,
      trim: { start: startSec, end: endSec },
      audio: { discard: true },
      video: {
        allowTransformationMetadata: false,
        width: evenDisplayW,
        height: evenDisplayH,
        fit: 'fill',
        codec: 'avc',
        quality: new Quality({
          bitrate: targetBitrateBps,
          bitrateMode: 'variable',
        }),
        forceTranscode: true,
        process: processSample,
      },
    });

    if (!conversion.isValid) {
      const reason = conversion.discardedTracks
        .map((d) => `${d.track.type}: ${d.reason}`)
        .join(', ');
      throw new Error(`Could not initialize video segment encoder (${reason}).`);
    }

    activeConversion = conversion;
    await conversion.execute();

    const segFile = await segSession.finalize(segmentFileName(segmentIndex));
    finalized = true;
    if (segFile.size === 0) {
      await segSession.abort();
      throw new Error(`Segment ${segmentIndex + 1} finished empty.`);
    }

    const partialReport = metrics.buildReport({
      uniqueTracksCreated: tracker.getTotalUniqueTracks(),
      processingTimeMs: performance.now() - overallStartMs,
      videoDurationSec: actualSegDuration,
      backendUsed,
      outputSizeBytes: segFile.size,
      audioPreserved: false,
      storageMode: 'opfs',
      blurEngine: renderer.getBlurEngine(),
      exemptedTracksCount: exemptMatcher.getUniqueExemptedTrackCount(),
    });

    const verificationPassed = Math.round(
      partialReport.verificationPassRate * partialReport.verificationSamplesChecked,
    );

    const segmentMeta: CompletedSegmentMeta = {
      index: segmentIndex,
      fileName: segmentFileName(segmentIndex),
      startSec,
      endSec,
      actualDurationSec: Number(actualSegDuration.toFixed(4)),
      framesProcessed: partialReport.totalFramesProcessed,
      framesWithFaces: partialReport.framesWithFaces,
      maxSimultaneousFaces: partialReport.maxSimultaneousFaces,
      uniqueTracksCreated: partialReport.uniqueTracksCreated,
      coastedFrameCount: partialReport.coastedFrameCount,
      verificationSamplesChecked: partialReport.verificationSamplesChecked,
      verificationSamplesPassed: verificationPassed,
      flaggedTimestamps: partialReport.flaggedTimestamps,
      exemptedTracksCount: partialReport.exemptedTracksCount ?? 0,
      outputSizeBytes: segFile.size,
      endMasks: lastActiveMasks,
    };

    postResponse({
      id,
      type: 'RESULT',
      operation: 'PROCESS_SEGMENT',
      segmentMeta,
      backendUsed,
      blurEngine: renderer.getBlurEngine(),
    });
  } catch (error) {
    if (error instanceof ConversionCanceledError || cancelRequested) {
      postResponse({
        id,
        type: 'ERROR',
        code: 'CANCELLED',
        message: 'Segment processing was canceled.',
      });
    } else {
      postResponse({
        id,
        type: 'ERROR',
        code: 'PROCESSING_ERROR',
        message: error instanceof Error ? error.message : 'Segment anonymization failed.',
      });
    }
  } finally {
    if (segSession && !finalized) {
      await segSession.abort();
    }
    activeConversion = null;
    activeProcessRequestId = null;
    cancelRequested = false;
    input?.dispose();
  }
}

async function handleStitchSegments(
  id: string,
  jobId: string,
  segments: CompletedSegmentMeta[],
  originalFile: File,
  outputFileName: string,
  directSaveHandle?: FileSystemFileHandle | null,
): Promise<void> {
  const startMs = performance.now();
  activeProcessRequestId = id;
  cancelRequested = false;

  try {
    const result = await stitchSegmentsLosslessly({
      jobId,
      segments,
      originalFile,
      outputFileName,
      directSaveHandle,
      isCancelled: () => cancelRequested,
      onProgress: (ratio) => {
        postResponse({
          id,
          type: 'PROGRESS',
          progress: {
            phase: 'stitching',
            progress: Math.min(0.99, ratio),
            processedFrames: 0,
            estimatedTotalFrames: 0,
            currentFacesDetected: 0,
            activeMaskedTracks: 0,
            fps: 0,
            elapsedMs: Math.round(performance.now() - startMs),
            etaMs: null,
          },
        });
      },
    });

    const transfer: Transferable[] = result.outputBuffer ? [result.outputBuffer] : [];
    postResponse(
      {
        id,
        type: 'RESULT',
        operation: 'STITCH_SEGMENTS',
        outputBlob: result.outputBlob,
        outputBuffer: result.outputBuffer,
        outputSizeBytes: result.outputSizeBytes,
        audioPreserved: result.audioPreserved,
        storageMode: result.storageMode,
        directSaved: result.directSaved,
      },
      transfer,
    );
  } catch (error) {
    if (error instanceof ConversionCanceledError || cancelRequested) {
      postResponse({
        id,
        type: 'ERROR',
        code: 'CANCELLED',
        message: 'Segment stitching was canceled.',
      });
    } else {
      postResponse({
        id,
        type: 'ERROR',
        code: 'PROCESSING_ERROR',
        message: error instanceof Error ? error.message : 'Failed to stitch video segments.',
      });
    }
  } finally {
    activeProcessRequestId = null;
    cancelRequested = false;
  }
}

async function handleCancel(id: string): Promise<void> {
  cancelRequested = true;
  if (activeConversion) {
    try {
      await activeConversion.cancel();
    } catch {
      // Ignore cancellation race if already finished
    }
  }
  postResponse({
    id,
    type: 'RESULT',
    operation: 'CANCEL',
  });
}

workerScope.onmessage = (event: MessageEvent<WorkerRequest>): void => {
  const req = event.data;

  switch (req.type) {
    case 'INIT': {
      void ensureDetectorReady()
        .then((backend) => {
          postResponse({
            id: req.id,
            type: 'RESULT',
            operation: 'INIT',
            backend,
          });
        })
        .catch((error: unknown) => {
          postResponse({
            id: req.id,
            type: 'ERROR',
            code: 'PROCESSING_ERROR',
            message:
              error instanceof Error
                ? error.message
                : 'Failed to initialize YuNet ONNX detector.',
          });
        });
      break;
    }

    case 'INSPECT_VIDEO': {
      void handleInspectVideo(req.id, req.file);
      break;
    }

    case 'PREVIEW_FRAME': {
      void handlePreviewFrame(req.id, req.frameBitmap, req.config).catch(
        (error: unknown) => {
          postResponse({
            id: req.id,
            type: 'ERROR',
            code: 'PROCESSING_ERROR',
            message:
              error instanceof Error
                ? error.message
                : 'Failed to generate anonymized frame preview.',
          });
        },
      );
      break;
    }

    case 'PROCESS_VIDEO': {
      if (activeProcessRequestId !== null) {
        postResponse({
          id: req.id,
          type: 'ERROR',
          code: 'PROCESSING_ERROR',
          message: 'Another video processing job is already running.',
        });
        break;
      }
      void handleProcessVideo(req.id, req.file, req.config);
      break;
    }

    case 'PROCESS_SEGMENT': {
      if (activeProcessRequestId !== null) {
        postResponse({
          id: req.id,
          type: 'ERROR',
          code: 'PROCESSING_ERROR',
          message: 'Another video processing job is already running.',
        });
        break;
      }
      void handleProcessSegment(
        req.id,
        req.jobId,
        req.segmentIndex,
        req.startSec,
        req.endSec,
        req.file,
        req.config,
      );
      break;
    }

    case 'STITCH_SEGMENTS': {
      if (activeProcessRequestId !== null) {
        postResponse({
          id: req.id,
          type: 'ERROR',
          code: 'PROCESSING_ERROR',
          message: 'Another video processing job is already running.',
        });
        break;
      }
      void handleStitchSegments(
        req.id,
        req.jobId,
        req.segments,
        req.originalFile,
        req.outputFileName,
        req.directSaveHandle,
      );
      break;
    }

    case 'CANCEL': {
      void handleCancel(req.id);
      break;
    }

    case 'CLEANUP_TEMP': {
      void cleanupOpfsTempFiles().finally(() => {
        postResponse({
          id: req.id,
          type: 'RESULT',
          operation: 'CLEANUP_TEMP',
        });
      });
      break;
    }
  }
};
