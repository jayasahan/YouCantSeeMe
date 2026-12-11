import {
  AudioSampleSink,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  ConversionCanceledError,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  Quality,
  StreamTarget,
  WEBM,
  type AudioCodec,
  type StreamTargetChunk,
  type VideoCodec,
} from 'mediabunny';
import {
  cleanupOpfsTempFiles,
  createOpfsExportSession,
  type OpfsExportSession,
} from './opfsStream';
import {
  deleteJob,
  deleteSegmentFile,
  readSegmentFile,
  type CompletedSegmentMeta,
} from './opfsJobStore';

const MP4_COPYABLE_AUDIO_CODECS = new Set<string>(['aac', 'mp3', 'opus', 'flac']);

export interface StitchSegmentsParams {
  jobId: string;
  segments: readonly CompletedSegmentMeta[];
  originalFile: File;
  outputFileName: string;
  /** Optional user-picked FileSystemFileHandle (Chrome/Edge Direct-to-Disk save) */
  directSaveHandle?: FileSystemFileHandle | null;
  onProgress?: (ratio01: number) => void;
  isCancelled?: () => boolean;
}

export interface StitchSegmentsResult {
  outputBlob?: Blob;
  outputBuffer?: ArrayBuffer;
  outputSizeBytes: number;
  audioPreserved: boolean;
  storageMode: 'disk' | 'opfs' | 'memory';
  directSaved: boolean;
}

interface DirectHandleSession {
  target: StreamTarget;
  finalize(): Promise<File | null>;
  abort(): Promise<void>;
}

async function createDirectFileSession(
  fileHandle: FileSystemFileHandle,
): Promise<DirectHandleSession | null> {
  const writableCapable = fileHandle as FileSystemFileHandle & {
    createWritable?: () => Promise<FileSystemWritableFileStream>;
  };
  if (typeof writableCapable.createWritable !== 'function') {
    return null;
  }

  let fsWritable: FileSystemWritableFileStream | null = null;
  try {
    fsWritable = await writableCapable.createWritable();
  } catch {
    return null;
  }

  let activeWritable: FileSystemWritableFileStream | null = fsWritable;
  let closed = false;

  const closeStream = async (isAbort: boolean): Promise<void> => {
    if (closed || !activeWritable) return;
    closed = true;
    const handle = activeWritable;
    activeWritable = null;
    try {
      if (isAbort) {
        await handle.abort();
      } else {
        await handle.close();
      }
    } catch {
      // Ignore close/abort race
    }
  };

  const writable = new WritableStream<StreamTargetChunk>({
    async write(chunk) {
      if (!activeWritable) {
        throw new Error('Direct disk save stream is already closed.');
      }
      await activeWritable.write({
        type: 'write',
        position: chunk.position,
        data: chunk.data,
      });
    },
    async close() {
      await closeStream(false);
    },
    async abort() {
      await closeStream(true);
    },
  });

  const target = new StreamTarget(writable, {
    chunked: true,
    chunkSize: 4 * 1024 * 1024,
  });

  return {
    target,
    async finalize(): Promise<File | null> {
      await closeStream(false);
      try {
        return await fileHandle.getFile();
      } catch {
        return null;
      }
    },
    async abort(): Promise<void> {
      await closeStream(true);
    },
  };
}

/**
 * Losslessly concatenates video-only OPFS segment MP4s via Mediabunny's packet-level API
 * (`EncodedPacketSink` -> `EncodedVideoPacketSource`, ZERO re-encoding) while remuxing the
 * 100% uncut original audio track directly from the user's input file.
 */
export async function stitchSegmentsLosslessly(
  params: StitchSegmentsParams,
): Promise<StitchSegmentsResult> {
  const {
    jobId,
    segments,
    originalFile,
    outputFileName,
    directSaveHandle,
    onProgress,
    isCancelled,
  } = params;

  if (segments.length === 0) {
    throw new Error('No completed video segments available to stitch.');
  }

  const orderedSegments = [...segments].sort((a, b) => a.index - b.index);

  // 1. Inspect first segment to determine encoded video codec + decoderConfig
  const firstSegFile = await readSegmentFile(jobId, orderedSegments[0].index);
  if (!firstSegFile || firstSegFile.size === 0) {
    throw new Error(`Missing segment ${orderedSegments[0].index} in local OPFS storage.`);
  }

  let videoCodec: VideoCodec = 'avc';
  const probeFirst = new Input({
    formats: [MP4],
    source: new BlobSource(firstSegFile),
  });
  try {
    const firstVideoTrack = await probeFirst.getPrimaryVideoTrack();
    if (!firstVideoTrack) {
      throw new Error('First rendered segment contains no video track.');
    }
    const detectedCodec = firstVideoTrack.codec;
    if (detectedCodec) {
      videoCodec = detectedCodec;
    }
  } finally {
    probeFirst.dispose();
  }

  // 2. Open original input file to copy uncut audio track
  const origInput = new Input({
    formats: [MP4, QTFF, WEBM],
    source: new BlobSource(originalFile),
  });

  let directSession: DirectHandleSession | null = null;
  let opfsSession: OpfsExportSession | null = null;
  let bufferTarget: BufferTarget | null = null;
  let output: Output | null = null;
  let finalized = false;

  try {
    const origAudioTrack = await origInput.getPrimaryAudioTrack();
    const origAudioCodec = origAudioTrack ? await origAudioTrack.getCodec() : null;
    const origAudioDecoderConfig = origAudioTrack
      ? await origAudioTrack.getDecoderConfig().catch(() => null)
      : null;

    const canCopyAudio =
      Boolean(origAudioTrack) &&
      Boolean(origAudioCodec) &&
      MP4_COPYABLE_AUDIO_CODECS.has(origAudioCodec!);

    const canTranscodeAudio =
      Boolean(origAudioTrack) && !canCopyAudio && (await origAudioTrack!.canDecode().catch(() => false));

    // 3. Choose lowest-memory output target: Direct-to-Disk -> OPFS -> RAM BufferTarget
    if (directSaveHandle) {
      directSession = await createDirectFileSession(directSaveHandle);
    }
    if (!directSession) {
      opfsSession = await createOpfsExportSession();
    }
    if (!directSession && !opfsSession) {
      bufferTarget = new BufferTarget();
    }

    const storageMode: 'disk' | 'opfs' | 'memory' = directSession
      ? 'disk'
      : opfsSession
        ? 'opfs'
        : 'memory';

    const target = directSession
      ? directSession.target
      : opfsSession
        ? opfsSession.target
        : bufferTarget!;

    output = new Output({
      format: new Mp4OutputFormat({
        fastStart: storageMode === 'memory' ? 'in-memory' : false,
      }),
      target,
    });

    const videoSource = new EncodedVideoPacketSource(videoCodec);
    output.addVideoTrack(videoSource);

    let encodedAudioSource: EncodedAudioPacketSource | null = null;
    let decodedAudioSource: AudioSampleSource | null = null;
    let audioPreserved = false;

    if (canCopyAudio && origAudioCodec) {
      encodedAudioSource = new EncodedAudioPacketSource(origAudioCodec as AudioCodec);
      output.addAudioTrack(encodedAudioSource);
      audioPreserved = true;
    } else if (canTranscodeAudio) {
      decodedAudioSource = new AudioSampleSource({
        codec: 'aac',
        quality: new Quality('high'),
      });
      output.addAudioTrack(decodedAudioSource);
      audioPreserved = true;
    }

    await output.start();

    // 4. Prepare original audio iterator so audio & video packets are interleaved
    //    chronologically inside `mdat` (essential for smooth seeking & playback on 30–60 min MP4s)
    const audioPacketIter =
      origAudioTrack && encodedAudioSource
        ? new EncodedPacketSink(origAudioTrack).packets()[Symbol.asyncIterator]()
        : null;
    const audioSampleIter =
      origAudioTrack && decodedAudioSource
        ? new AudioSampleSink(origAudioTrack).samples()[Symbol.asyncIterator]()
        : null;

    let sentAudioConfig = false;
    let audioDone = !audioPacketIter && !audioSampleIter;
    let nextAudioPkt: Awaited<ReturnType<NonNullable<typeof audioPacketIter>['next']>> | null = null;
    let nextAudioSample: Awaited<ReturnType<NonNullable<typeof audioSampleIter>['next']>> | null =
      null;

    const closeBufferedAudioSample = (): void => {
      if (nextAudioSample && !nextAudioSample.done) {
        nextAudioSample.value.close();
        nextAudioSample = null;
      }
    };

    const flushAudioUpTo = async (targetSec: number): Promise<void> => {
      if (audioDone) return;

      if (audioPacketIter && encodedAudioSource) {
        while (!audioDone) {
          if (!nextAudioPkt) {
            nextAudioPkt = await audioPacketIter.next();
          }
          if (nextAudioPkt.done) {
            audioDone = true;
            nextAudioPkt = null;
            break;
          }
          const pkt = nextAudioPkt.value;
          if (pkt.timestamp > targetSec) {
            break;
          }
          nextAudioPkt = null;
          if (isCancelled?.()) {
            throw new ConversionCanceledError('Audio remux canceled by user.');
          }
          if (!sentAudioConfig && origAudioDecoderConfig) {
            await encodedAudioSource.add(pkt, { decoderConfig: origAudioDecoderConfig });
            sentAudioConfig = true;
          } else {
            await encodedAudioSource.add(pkt);
          }
        }
      } else if (audioSampleIter && decodedAudioSource) {
        while (!audioDone) {
          if (!nextAudioSample) {
            nextAudioSample = await audioSampleIter.next();
          }
          if (nextAudioSample.done) {
            audioDone = true;
            nextAudioSample = null;
            break;
          }
          const sample = nextAudioSample.value;
          if (sample.timestamp > targetSec) {
            break;
          }
          nextAudioSample = null;
          try {
            if (isCancelled?.()) {
              throw new ConversionCanceledError('Audio transcode canceled by user.');
            }
            await decodedAudioSource.add(sample);
          } finally {
            sample.close();
          }
        }
      }
    };

    // 5. Stream raw encoded video packets from every segment with monotonic timestamps,
    //    interleaving original audio packets every ~0.5s of timeline
    let runningVideoEndSec = 0;
    let sentVideoConfig = false;
    let lastAudioFlushSec = -1;
    const totalSteps = orderedSegments.length + (audioPreserved ? 1 : 0);

    try {
      for (let sIdx = 0; sIdx < orderedSegments.length; sIdx++) {
        if (isCancelled?.()) {
          throw new ConversionCanceledError('Stitching canceled by user.');
        }

        const segMeta = orderedSegments[sIdx];
        const segFile = await readSegmentFile(jobId, segMeta.index);
        if (!segFile || segFile.size === 0) {
          throw new Error(`Segment ${segMeta.index + 1} is missing from local storage.`);
        }

        const segInput = new Input({
          formats: [MP4],
          source: new BlobSource(segFile),
        });

        const segOffsetSec = runningVideoEndSec;
        let segFirstTs: number | null = null;
        let segMaxEndSec = segOffsetSec;

        try {
          const segVideoTrack = await segInput.getPrimaryVideoTrack();
          if (!segVideoTrack) {
            throw new Error(`Segment ${segMeta.index + 1} has no decodable video track.`);
          }
          const segDecoderConfig = await segVideoTrack.getDecoderConfig().catch(() => null);
          const packetSink = new EncodedPacketSink(segVideoTrack);

          for await (const pkt of packetSink.packets()) {
            if (isCancelled?.()) {
              throw new ConversionCanceledError('Stitching canceled by user.');
            }
            if (segFirstTs === null) {
              segFirstTs = pkt.timestamp;
            }
            const relTs = Math.max(0, pkt.timestamp - segFirstTs);
            const shiftedTs = segOffsetSec + relTs;
            const pktDuration =
              pkt.duration > 0 && Number.isFinite(pkt.duration) ? pkt.duration : 0.033;
            const shifted = pkt.clone({ timestamp: shiftedTs });

            if (!sentVideoConfig && segDecoderConfig) {
              await videoSource.add(shifted, { decoderConfig: segDecoderConfig });
              sentVideoConfig = true;
            } else {
              await videoSource.add(shifted);
            }

            if (shiftedTs - lastAudioFlushSec >= 0.5) {
              await flushAudioUpTo(shiftedTs);
              lastAudioFlushSec = shiftedTs;
            }

            const endTs = shiftedTs + pktDuration;
            if (endTs > segMaxEndSec) {
              segMaxEndSec = endTs;
            }
          }
        } finally {
          segInput.dispose();
        }

        runningVideoEndSec = segMaxEndSec;

        // Delete each temp segment immediately after copying its packets to shrink peak disk usage
        await deleteSegmentFile(jobId, segMeta.index);
        onProgress?.((sIdx + 1) / totalSteps);
      }

      // Drain remaining uncut original audio packets up to the end of the clip
      if (audioPreserved) {
        await flushAudioUpTo(Number.POSITIVE_INFINITY);
        onProgress?.(1);
      }
    } finally {
      closeBufferedAudioSample();
      await audioPacketIter?.return?.();
      await audioSampleIter?.return?.();
    }

    videoSource.close();
    encodedAudioSource?.close();
    decodedAudioSource?.close();

    // 6. Finalize MP4 container and clean up OPFS job folder
    await output.finalize();
    finalized = true;
    await deleteJob(jobId);

    if (directSession) {
      const diskFile = await directSession.finalize();
      const outputSizeBytes = diskFile?.size ?? 0;
      return {
        outputBlob: diskFile ?? undefined,
        outputSizeBytes,
        audioPreserved,
        storageMode: 'disk',
        directSaved: true,
      };
    }

    if (opfsSession) {
      const opfsFile = await opfsSession.finalize(outputFileName);
      if (opfsFile.size === 0) {
        await opfsSession.abort();
        throw new Error('Stitched MP4 finished with an empty file.');
      }
      void cleanupOpfsTempFiles(opfsSession.fileName);
      return {
        outputBlob: opfsFile,
        outputSizeBytes: opfsFile.size,
        audioPreserved,
        storageMode: 'opfs',
        directSaved: false,
      };
    }

    const outputBuffer = bufferTarget?.buffer ?? null;
    if (!outputBuffer || outputBuffer.byteLength === 0) {
      throw new Error('Stitched MP4 finished with an empty buffer.');
    }
    return {
      outputBuffer,
      outputSizeBytes: outputBuffer.byteLength,
      audioPreserved,
      storageMode: 'memory',
      directSaved: false,
    };
  } catch (err) {
    if (output && !finalized) {
      try {
        await output.cancel();
      } catch {
        // Ignore cancel error
      }
    }
    if (directSession && !finalized) {
      await directSession.abort();
    }
    if (opfsSession && !finalized) {
      await opfsSession.abort();
    }
    throw err;
  } finally {
    origInput.dispose();
  }
}
