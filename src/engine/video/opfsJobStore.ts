import { StreamTarget, type StreamTargetChunk } from 'mediabunny';
import type { FlaggedTimestamp, TrackedFaceMask } from '../types';
import type { OpfsExportSession } from './opfsStream';

const OPFS_JOBS_DIR = 'ycsm-jobs';
const OPFS_TEMP_DIR = 'ycsm-temp';
const MANIFEST_FILE = 'manifest.json';
const DEFAULT_MAX_JOB_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface CompletedSegmentMeta {
  index: number;
  fileName: string;
  startSec: number;
  endSec: number;
  actualDurationSec: number;
  framesProcessed: number;
  framesWithFaces: number;
  maxSimultaneousFaces: number;
  uniqueTracksCreated: number;
  coastedFrameCount: number;
  verificationSamplesChecked: number;
  verificationSamplesPassed: number;
  flaggedTimestamps: FlaggedTimestamp[];
  exemptedTracksCount: number;
  outputSizeBytes: number;
  /** Final active masks at the end of this segment for seamless handoff into the next segment */
  endMasks?: TrackedFaceMask[];
}

export interface ChunkedJobManifest {
  jobId: string;
  fileName: string;
  fileSizeBytes: number;
  durationSec: number;
  totalSegments: number;
  segmentDurationSec: number;
  updatedAtMs: number;
  completedSegments: CompletedSegmentMeta[];
}

type SyncCapableHandle = {
  createSyncAccessHandle?: () => Promise<FileSystemSyncAccessHandle>;
};

type WritableCapableHandle = {
  createWritable?: () => Promise<FileSystemWritableFileStream>;
};

type IterableDirHandle = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
};

export function segmentFileName(index: number): string {
  return `seg-${String(index).padStart(4, '0')}.mp4`;
}

async function getRootOpfs(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return null;
  }
  try {
    return await navigator.storage.getDirectory();
  } catch {
    return null;
  }
}

async function getJobsRoot(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  const root = await getRootOpfs();
  if (!root) return null;
  try {
    return await root.getDirectoryHandle(OPFS_JOBS_DIR, { create });
  } catch {
    return null;
  }
}

async function getJobDir(
  jobId: string,
  create: boolean,
): Promise<FileSystemDirectoryHandle | null> {
  const jobsRoot = await getJobsRoot(create);
  if (!jobsRoot) return null;
  try {
    return await jobsRoot.getDirectoryHandle(jobId, { create });
  } catch {
    return null;
  }
}

export async function isOpfsJobsAvailable(): Promise<boolean> {
  const dir = await getJobsRoot(true);
  return dir !== null;
}

/**
 * Loads an existing checkpoint manifest for `jobId` and validates that every listed
 * completed segment file still exists and is non-empty in OPFS.
 */
export async function loadJobManifest(jobId: string): Promise<ChunkedJobManifest | null> {
  const jobDir = await getJobDir(jobId, false);
  if (!jobDir) return null;

  try {
    const handle = await jobDir.getFileHandle(MANIFEST_FILE, { create: false });
    const file = await handle.getFile();
    const raw = await file.text();
    const parsed = JSON.parse(raw) as ChunkedJobManifest;

    if (!parsed || parsed.jobId !== jobId || !Array.isArray(parsed.completedSegments)) {
      return null;
    }

    // Verify each recorded segment file actually exists and has bytes on disk
    const validSegments: CompletedSegmentMeta[] = [];
    for (const seg of parsed.completedSegments) {
      try {
        const segHandle = await jobDir.getFileHandle(seg.fileName, { create: false });
        const segFile = await segHandle.getFile();
        if (segFile.size > 0) {
          validSegments.push(seg);
        }
      } catch {
        // Missing segment file — omit so it gets cleanly re-processed
      }
    }

    validSegments.sort((a, b) => a.index - b.index);
    return {
      ...parsed,
      completedSegments: validSegments,
    };
  } catch {
    return null;
  }
}

/**
 * Persists a job checkpoint manifest to OPFS (`ycsm-jobs/<jobId>/manifest.json`).
 * Uses `createSyncAccessHandle` in Workers when available, falling back to `createWritable`.
 */
export async function saveJobManifest(manifest: ChunkedJobManifest): Promise<void> {
  const jobDir = await getJobDir(manifest.jobId, true);
  if (!jobDir) return;

  const bytes = new TextEncoder().encode(JSON.stringify(manifest));
  const handle = await jobDir.getFileHandle(MANIFEST_FILE, { create: true });

  const syncCapable = handle as unknown as SyncCapableHandle;
  if (typeof syncCapable.createSyncAccessHandle === 'function') {
    let syncHandle: FileSystemSyncAccessHandle | null = null;
    try {
      syncHandle = await syncCapable.createSyncAccessHandle();
      syncHandle.truncate(0);
      syncHandle.write(bytes, { at: 0 });
      syncHandle.flush();
      return;
    } catch {
      // Fall through to createWritable
    } finally {
      try {
        syncHandle?.close();
      } catch {
        // Ignore
      }
    }
  }

  const writableCapable = handle as unknown as WritableCapableHandle;
  if (typeof writableCapable.createWritable === 'function') {
    const writable = await writableCapable.createWritable();
    try {
      await writable.write(bytes);
      await writable.close();
    } catch (err) {
      try {
        await writable.abort();
      } catch {
        // Ignore
      }
      throw err;
    }
  }
}

/**
 * Creates a disk-backed Mediabunny `StreamTarget` writing a single segment MP4
 * into `ycsm-jobs/<jobId>/seg-XXXX.mp4`.
 */
export async function createSegmentStreamSession(
  jobId: string,
  segmentIndex: number,
): Promise<OpfsExportSession | null> {
  const jobDir = await getJobDir(jobId, true);
  if (!jobDir) return null;

  const fileName = segmentFileName(segmentIndex);
  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await jobDir.getFileHandle(fileName, { create: true });
  } catch {
    return null;
  }

  const syncCapable = fileHandle as unknown as SyncCapableHandle;
  if (typeof syncCapable.createSyncAccessHandle === 'function') {
    let syncHandle: FileSystemSyncAccessHandle | null = null;
    try {
      syncHandle = await syncCapable.createSyncAccessHandle();
      syncHandle.truncate(0);
    } catch {
      syncHandle = null;
    }

    if (syncHandle) {
      let activeHandle: FileSystemSyncAccessHandle | null = syncHandle;
      let closed = false;

      const closeSync = (): void => {
        if (closed || !activeHandle) return;
        closed = true;
        try {
          activeHandle.flush();
        } catch {
          // Ignore
        }
        try {
          activeHandle.close();
        } catch {
          // Ignore
        }
        activeHandle = null;
      };

      const writable = new WritableStream<StreamTargetChunk>({
        write(chunk) {
          if (!activeHandle) {
            throw new Error('Segment OPFS sync handle is already closed.');
          }
          activeHandle.write(chunk.data, { at: chunk.position });
        },
        close() {
          closeSync();
        },
        abort() {
          closeSync();
        },
      });

      const target = new StreamTarget(writable, {
        chunked: true,
        chunkSize: 2 * 1024 * 1024, // 2 MiB batching per segment keeps RAM ultra-low
      });

      return {
        fileName,
        target,
        async finalize(outName: string): Promise<File> {
          closeSync();
          const rawFile = await fileHandle.getFile();
          return new File([rawFile], outName, {
            type: 'video/mp4',
            lastModified: Date.now(),
          });
        },
        async abort(): Promise<void> {
          closeSync();
          try {
            await jobDir.removeEntry(fileName);
          } catch {
            // Ignore
          }
        },
      };
    }
  }

  const writableCapable = fileHandle as unknown as WritableCapableHandle;
  if (typeof writableCapable.createWritable === 'function') {
    let fsWritable: FileSystemWritableFileStream | null = null;
    try {
      fsWritable = await writableCapable.createWritable();
    } catch {
      fsWritable = null;
    }

    if (fsWritable) {
      let activeWritable: FileSystemWritableFileStream | null = fsWritable;
      let closed = false;

      const closeW = async (isAbort: boolean): Promise<void> => {
        if (closed || !activeWritable) return;
        closed = true;
        const w = activeWritable;
        activeWritable = null;
        try {
          if (isAbort) {
            await w.abort();
          } else {
            await w.close();
          }
        } catch {
          // Ignore
        }
      };

      const writable = new WritableStream<StreamTargetChunk>({
        async write(chunk) {
          if (!activeWritable) {
            throw new Error('Segment OPFS writable stream is already closed.');
          }
          await activeWritable.write({
            type: 'write',
            position: chunk.position,
            data: chunk.data,
          });
        },
        async close() {
          await closeW(false);
        },
        async abort() {
          await closeW(true);
        },
      });

      const target = new StreamTarget(writable, {
        chunked: true,
        chunkSize: 2 * 1024 * 1024,
      });

      return {
        fileName,
        target,
        async finalize(outName: string): Promise<File> {
          await closeW(false);
          const rawFile = await fileHandle.getFile();
          return new File([rawFile], outName, {
            type: 'video/mp4',
            lastModified: Date.now(),
          });
        },
        async abort(): Promise<void> {
          await closeW(true);
          try {
            await jobDir.removeEntry(fileName);
          } catch {
            // Ignore
          }
        },
      };
    }
  }

  return null;
}

export async function readSegmentFile(jobId: string, segmentIndex: number): Promise<File | null> {
  const jobDir = await getJobDir(jobId, false);
  if (!jobDir) return null;
  try {
    const handle = await jobDir.getFileHandle(segmentFileName(segmentIndex), { create: false });
    return await handle.getFile();
  } catch {
    return null;
  }
}

export async function deleteSegmentFile(jobId: string, segmentIndex: number): Promise<void> {
  const jobDir = await getJobDir(jobId, false);
  if (!jobDir) return;
  try {
    await jobDir.removeEntry(segmentFileName(segmentIndex));
  } catch {
    // Ignore missing entry
  }
}

export async function deleteJob(jobId: string): Promise<void> {
  const jobsRoot = await getJobsRoot(false);
  if (!jobsRoot) return;
  try {
    await jobsRoot.removeEntry(jobId, { recursive: true });
  } catch {
    // Ignore if already removed
  }
}

/**
 * Purges abandoned OPFS chunked jobs older than `maxAgeMs` (default 24 hours).
 */
export async function purgeExpiredJobs(
  maxAgeMs: number = DEFAULT_MAX_JOB_AGE_MS,
): Promise<number> {
  const jobsRoot = (await getJobsRoot(false)) as IterableDirHandle | null;
  if (!jobsRoot?.entries) return 0;

  const now = Date.now();
  const expired: string[] = [];

  try {
    for await (const [name, handle] of jobsRoot.entries()) {
      if (handle.kind !== 'directory') continue;
      const manifest = await loadJobManifest(name);
      if (!manifest || now - manifest.updatedAtMs > maxAgeMs) {
        expired.push(name);
      }
    }

    for (const jobId of expired) {
      await deleteJob(jobId);
    }
  } catch {
    // Ignore OPFS iteration errors
  }

  return expired.length;
}

async function measureDirBytes(dir: FileSystemDirectoryHandle): Promise<number> {
  const iterable = dir as IterableDirHandle;
  if (!iterable.entries) return 0;

  let total = 0;
  try {
    for await (const [, handle] of iterable.entries()) {
      if (handle.kind === 'file') {
        const f = await (handle as FileSystemFileHandle).getFile();
        total += f.size;
      } else if (handle.kind === 'directory') {
        total += await measureDirBytes(handle as FileSystemDirectoryHandle);
      }
    }
  } catch {
    // Ignore
  }
  return total;
}

/**
 * Computes exact bytes currently stored by YCSM in OPFS (`ycsm-temp` + `ycsm-jobs`).
 */
export async function getYcsmStorageUsageBytes(): Promise<number> {
  const root = await getRootOpfs();
  if (!root) return 0;

  let total = 0;
  for (const dirName of [OPFS_TEMP_DIR, OPFS_JOBS_DIR]) {
    try {
      const sub = await root.getDirectoryHandle(dirName, { create: false });
      total += await measureDirBytes(sub);
    } catch {
      // Directory doesn't exist yet
    }
  }
  return total;
}

/**
 * Clears all YCSM temporary OPFS directories (`ycsm-temp` and `ycsm-jobs`).
 */
export async function clearAllYcsmStorage(): Promise<{ clearedBytes: number }> {
  const clearedBytes = await getYcsmStorageUsageBytes();
  const root = await getRootOpfs();
  if (!root) return { clearedBytes: 0 };

  for (const dirName of [OPFS_TEMP_DIR, OPFS_JOBS_DIR]) {
    try {
      await root.removeEntry(dirName, { recursive: true });
    } catch {
      // Directory doesn't exist or file briefly busy
    }
  }
  return { clearedBytes };
}
