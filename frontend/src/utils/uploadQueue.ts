/**
 * Sending a folder of photos over a connection that may drop.
 *
 * Small batches, a few at a time. A batch that fails is cut in half and tried
 * again, down to single photos, so one drop costs a few photos' worth of
 * sending and one bad file cannot take its neighbours down. Sending a photo
 * twice is safe: the server skips what it already has.
 */
export type FileStatus = 'new' | 'present' | 'damaged' | 'different';
export type ConflictChoice = 'skip' | 'replace' | 'add';

// Batches used to be 80MB. Uploads for one gallery were cut off 29 times after
// about 16 seconds each, and every cut threw away the whole batch.
export const BATCH_MAX_BYTES = 20 * 1024 * 1024;
export const BATCH_MAX_FILES = 10;
const AT_ONCE = 3;
const MAX_ATTEMPTS = 6;

export interface UploadResult {
  /** Files the server refused, by name, with its reason */
  errors: { filename: string; error: string }[];
  /** Files the server already had */
  skipped: number;
}

export interface FailedFile {
  file: File;
  reason: string;
}

export type SendBatch = (files: File[], onBytes: (sent: number) => void) => Promise<UploadResult>;

export const makeBatches = (files: File[]): File[][] => {
  const batches: File[][] = [];
  let current: File[] = [];
  let bytes = 0;
  for (const file of files) {
    if (current.length > 0 && (current.length >= BATCH_MAX_FILES || bytes + file.size > BATCH_MAX_BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(file);
    bytes += file.size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const backOnline = () =>
  new Promise<void>((resolve) => {
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      resolve();
      return;
    }
    window.addEventListener('online', () => resolve(), { once: true });
  });

const statusOf = (error: unknown) => (error as { response?: { status?: number } })?.response?.status;

/** Signed out or not allowed: no retry can help, and nothing else will go through either. */
const isFatal = (error: unknown) => [401, 403].includes(statusOf(error) ?? 0);

export interface RunOptions {
  onProgress?: (sentBytes: number) => void;
  /** For tests */
  delay?: (attempt: number) => number;
}

export const runUploads = async (
  files: File[],
  send: SendBatch,
  { onProgress, delay = (attempt) => Math.min(1000 * 2 ** (attempt - 1), 20000) }: RunOptions = {}
): Promise<{ failed: FailedFile[]; skipped: number }> => {
  const queue = makeBatches(files).map((batch) => ({ files: batch, attempt: 1 }));
  const failed: FailedFile[] = [];
  let skipped = 0;
  let settledBytes = 0;
  let fatal: unknown = null;
  let active = 0;
  const inFlight = new Map<object, number>();

  const publish = () => {
    let sent = settledBytes;
    inFlight.forEach((bytes) => {
      sent += bytes;
    });
    onProgress?.(sent);
  };

  const worker = async () => {
    while (queue.length > 0 || active > 0) {
      const job = queue.shift();
      if (!job) {
        // Another worker may still cut its batch in half and hand some back
        await wait(20);
        continue;
      }
      const size = job.files.reduce((sum, f) => sum + f.size, 0);
      if (fatal) {
        failed.push(...job.files.map((file) => ({ file, reason: messageOf(fatal) })));
        continue;
      }
      active += 1;
      try {
        await backOnline();
        const result = await send(job.files, (sent) => {
          inFlight.set(job, Math.min(sent, size));
          publish();
        });
        skipped += result.skipped;
        const refused = [...result.errors];
        for (const file of job.files) {
          const at = refused.findIndex((e) => e.filename.normalize('NFC') === file.name.normalize('NFC'));
          if (at >= 0) failed.push({ file, reason: refused.splice(at, 1)[0].error });
        }
        settledBytes += size;
      } catch (error) {
        if (isFatal(error)) fatal = error;
        if (fatal || job.attempt >= MAX_ATTEMPTS) {
          failed.push(...job.files.map((file) => ({ file, reason: messageOf(error) })));
          settledBytes += size;
        } else {
          inFlight.delete(job);
          publish();
          await wait(delay(job.attempt));
          const half = Math.ceil(job.files.length / 2);
          [job.files.slice(0, half), job.files.slice(half)]
            .filter((part) => part.length > 0)
            .forEach((part) => queue.unshift({ files: part, attempt: job.attempt + 1 }));
        }
      } finally {
        inFlight.delete(job);
        active -= 1;
        publish();
      }
    }
  };

  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  return { failed, skipped };
};

export const messageOf = (error: unknown): string => {
  const e = error as { response?: { data?: { error?: string } }; message?: string };
  return e?.response?.data?.error || e?.message || 'Upload failed';
};
