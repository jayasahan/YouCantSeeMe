import { StreamTarget, type StreamTargetChunk } from 'mediabunny';
import { normalizeEvenDimension } from './guardrails';

const OPFS_TEMP_DIR = 'ycsm-temp';
const OPFS_FILE_PREFIX = 'ycsm-export-';

type SyncCapableHandle = {
  createSyncAccessHandle?: () => Promise<FileSystemSyncAccessHandle>;
};

type WritableCapableHandle = {
  createWritable?: () => Promise<FileSystemWritableFileStream>;
};

export interface OpfsExportSession {
  readonly fileName: string;
  readonly target: StreamTarget;
  /** Finalizes the OPFS handle and returns a disk-backed File without loading bytes into RAM. */
  finalize(outputFileName: string): Promise<File>;
  /** Aborts the stream and removes the temporary OPFS file. */
  abort(): Promise<void>;
}

async function getTempDirectory(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return null;
  }
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_TEMP_DIR, { create: true });
  } catch {
    return null;
  }
}

/**
 * Deletes stale temporary YCSM export files from OPFS.
 * Safe to invoke on worker boot, cancel, or user reset.
 */
export async function cleanupOpfsTempFiles(keepFileName?: string): Promise<void> {
  const dir = await getTempDirectory();
  if (!dir) return;

  try {
    const dirIterable = dir as FileSystemDirectoryHandle & {
      entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
    };
    if (!dirIterable.entries) return;

    const toDelete: string[] = [];
    for await (const [name, handle] of dirIterable.entries()) {
      if (
        handle.kind === 'file' &&
        name.startsWith(OPFS_FILE_PREFIX) &&
        name !== keepFileName
      ) {
        toDelete.push(name);
      }
    }

    for (const name of toDelete) {
      try {
        await dir.removeEntry(name);
      } catch {
        // File may still be held briefly by an active blob URL; ignore and clean next cycle
      }
    }
  } catch {
    // OPFS enumeration unavailable in restricted context
  }
}

/**
 * Creates a disk-backed Mediabunny StreamTarget writing into the browser's
 * Origin Private File System (OPFS). Returns null if OPFS is unavailable
 * (e.g. private browsing without OPFS), allowing automatic fallback to BufferTarget.
 */
export async function createOpfsExportSession(): Promise<OpfsExportSession | null> {
  const dir = await getTempDirectory();
  if (!dir) return null;

  const fileName = `${OPFS_FILE_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`;

  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await dir.getFileHandle(fileName, { create: true });
  } catch {
    return null;
  }

  // Prefer FileSystemSyncAccessHandle inside Web Workers (zero-overhead random-access writes)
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

      const closeSyncHandle = (): void => {
        if (closed || !activeHandle) return;
        closed = true;
        try {
          activeHandle.flush();
        } catch {
          // Ignore flush error on abort
        }
        try {
          activeHandle.close();
        } catch {
          // Ignore double-close
        }
        activeHandle = null;
      };

      const writable = new WritableStream<StreamTargetChunk>({
        write(chunk) {
          if (!activeHandle) {
            throw new Error('OPFS sync access handle is already closed.');
          }
          activeHandle.write(chunk.data, { at: chunk.position });
        },
        close() {
          closeSyncHandle();
        },
        abort() {
          closeSyncHandle();
        },
      });

      const target = new StreamTarget(writable, {
        chunked: true,
        chunkSize: 4 * 1024 * 1024, // 4 MiB chunk batching keeps RAM flat & disk I/O fast
      });

      return {
        fileName,
        target,
        async finalize(outputFileName: string): Promise<File> {
          closeSyncHandle();
          const rawFile = await fileHandle.getFile();
          // Re-wrap with canonical video/mp4 MIME type without copying bytes into RAM
          return new File([rawFile], outputFileName, {
            type: 'video/mp4',
            lastModified: Date.now(),
          });
        },
        async abort(): Promise<void> {
          closeSyncHandle();
          try {
            await dir.removeEntry(fileName);
          } catch {
            // Ignore cleanup failure
          }
        },
      };
    }
  }

  // Fallback for browsers where createWritable() works in Workers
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

      const closeWritable = async (isAbort: boolean): Promise<void> => {
        if (closed || !activeWritable) return;
        closed = true;
        const handle = activeWritable;
        activeWritable = null;
        try {
          if (isAbort && handle.abort) {
            await handle.abort();
          } else {
            await handle.close();
          }
        } catch {
          // Ignore close error
        }
      };

      const writable = new WritableStream<StreamTargetChunk>({
        async write(chunk) {
          if (!activeWritable) {
            throw new Error('OPFS writable stream is already closed.');
          }
          await activeWritable.write({
            type: 'write',
            position: chunk.position,
            data: chunk.data,
          });
        },
        async close() {
          await closeWritable(false);
        },
        async abort() {
          await closeWritable(true);
        },
      });

      const target = new StreamTarget(writable, {
        chunked: true,
        chunkSize: 4 * 1024 * 1024,
      });

      return {
        fileName,
        target,
        async finalize(outputFileName: string): Promise<File> {
          await closeWritable(false);
          const rawFile = await fileHandle.getFile();
          return new File([rawFile], outputFileName, {
            type: 'video/mp4',
            lastModified: Date.now(),
          });
        },
        async abort(): Promise<void> {
          await closeWritable(true);
          try {
            await dir.removeEntry(fileName);
          } catch {
            // Ignore cleanup failure
          }
        },
      };
    }
  }

  // Neither sync handle nor writable supported — clean up empty file and fall back to BufferTarget
  try {
    await dir.removeEntry(fileName);
  } catch {
    // Ignore
  }
  return null;
}

/**
 * Computes even H.264-compliant output dimensions, optionally downscaling >1080p
 * sources to 1080p (preserving portrait or landscape aspect ratio).
 */
export function computeExportDimensions(
  displayWidth: number,
  displayHeight: number,
  downscaleTo1080p = false,
): { width: number; height: number } {
  let targetW = displayWidth;
  let targetH = displayHeight;

  if (downscaleTo1080p && displayWidth > 0 && displayHeight > 0) {
    const shortSide = Math.min(displayWidth, displayHeight);
    const longSide = Math.max(displayWidth, displayHeight);
    if (shortSide > 1080 || longSide > 1920) {
      const scale = Math.min(1080 / shortSide, 1920 / longSide);
      targetW = displayWidth * scale;
      targetH = displayHeight * scale;
    }
  }

  return {
    width: normalizeEvenDimension(targetW),
    height: normalizeEvenDimension(targetH),
  };
}
