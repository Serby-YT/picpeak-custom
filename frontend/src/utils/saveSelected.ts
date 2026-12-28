import { api } from '../config/api';
import { buildResourceUrl } from './url';
import type { Photo } from '../types';

/**
 * How a guest's handful of picked photos reaches their device.
 *
 * 'share' iPhone/iPad: the share sheet, whose "Save N Images" puts them
 *         straight into Photos. A ZIP lands in Files, where most people
 *         never find it.
 * 'files' Android: each photo as its own download, which the gallery app and
 *         Google Photos pick up from Downloads. The share sheet there lists
 *         apps, not "save".
 * 'zip'   computers, big selections, videos, and anything without the above.
 */
export type SaveMethod = 'share' | 'files' | 'zip';

// The share path holds every file in memory until the sheet closes; at ~10MB
// a photo, ten is about as much as a phone tab carries comfortably.
export const SHARE_LIMIT = 10;
// Android asks once to allow several downloads; past this a ZIP is kinder.
export const FILES_LIMIT = 20;

// A file held for the share sheet sits in memory; a long film does not fit.
export const SHARE_FILE_MAX_BYTES = 200 * 1024 * 1024;
export const SHARE_BATCH_MAX_BYTES = 120 * 1024 * 1024;
// Up to here a phone gets one ZIP; the server cuts bigger galleries into parts of
// this size (PART_TARGET_BYTES), a little below it to allow for the ZIP's own bytes.
export const SINGLE_ZIP_MAX_BYTES = 1000 * 1024 * 1024;
// Photos fetched side by side. More does not help: three already fill a phone's connection.
const FETCH_AT_ONCE = 3;

export interface SaveEnvironment {
  touch: boolean;
  ios: boolean;
  shareFiles: boolean;
  /** Inside another app's own browser (Instagram, Facebook...), which cannot save a ZIP */
  inApp: boolean;
}

/**
 * Four out of five visitors open their gallery by tapping a link in Instagram,
 * and stay in Instagram's own browser. On an iPhone that browser ignores file
 * downloads without a word, so it must be told apart from Safari.
 */
export const isInAppBrowser = (ua: string): boolean => {
  if (/Instagram|FBAN|FBAV|FB_IAB|Messenger|TikTok|musical_ly|Bytedance|Snapchat|Pinterest|LinkedInApp|\bLine\//i.test(ua)) {
    return true;
  }
  // Android marks every embedded browser
  if (/Android/.test(ua) && /; wv\)/.test(ua)) return true;
  // On an iPhone, Safari says Version/ and the other real browsers name themselves
  return /iPhone|iPad|iPod/.test(ua) && !/Version\/|CriOS|FxiOS|EdgiOS|OPiOS|OPT\/|OPX\/|GSA\/|DuckDuckGo|Brave|YaBrowser/.test(ua);
};

export const detectSaveEnvironment = (): SaveEnvironment => {
  if (typeof window === 'undefined') return { touch: false, ios: false, shareFiles: false, inApp: false };
  const touch = window.matchMedia?.('(hover: none) and (pointer: coarse)').matches ?? false;
  const ua = navigator.userAgent || '';
  // iPadOS reports itself as a Mac; the touch points give it away.
  const ios = /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  let shareFiles = false;
  try {
    const probe = new File([new Uint8Array(1)], 'probe.jpg', { type: 'image/jpeg' });
    shareFiles = typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [probe] });
  } catch {
    shareFiles = false;
  }
  return { touch, ios, shareFiles, inApp: isInAppBrowser(ua) };
};

export const isVideo = (photo: Photo) =>
  photo.media_type === 'video' || (photo.mime_type || '').startsWith('video/');

export const pickSaveMethod = (photos: Photo[], env: SaveEnvironment): SaveMethod => {
  const count = photos.length;
  if (count === 0 || !env.touch) return 'zip';
  if (env.ios) {
    return env.shareFiles && count <= SHARE_LIMIT && !photos.some(isVideo) ? 'share' : 'zip';
  }
  return count <= FILES_LIMIT ? 'files' : 'zip';
};

/** The API may send big numbers as text. */
export const bytesOf = (photo: Pick<Photo, 'size'>): number => Number(photo.size) || 0;

/** Fetch one original as a File for the share sheet. onProgress gets 0..1. */
export const fetchAsFile = async (
  slug: string,
  photo: Photo,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal
): Promise<File> => {
  const response = await api.get<Blob>(`/gallery/${slug}/download/${photo.id}`, {
    responseType: 'blob',
    signal,
    onDownloadProgress: (e) => {
      const total = e.total || bytesOf(photo);
      if (total) onProgress?.(Math.min(e.loaded / total, 1));
    },
  });
  const blob = response.data;
  return new File([blob], photo.filename, { type: blob.type || photo.mime_type || 'image/jpeg' });
};

/** Fetch several originals, a few at a time, keeping their order. */
export const fetchAsFiles = async (
  slug: string,
  photos: Photo[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<File[]> => {
  const files: File[] = new Array(photos.length);
  // One failure stops the others too, rather than leaving them running unseen
  const group = new AbortController();
  const stop = () => group.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < photos.length) {
      const i = next++;
      files[i] = await fetchAsFile(slug, photos[i], undefined, group.signal);
      onProgress?.(++done, photos.length);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(FETCH_AT_ONCE, photos.length) }, worker));
  } catch (err) {
    stop();
    throw err;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  return files;
};

export type ShareOutcome = 'shared' | 'cancelled' | 'needs-tap';

/**
 * Open the share sheet. Browsers only allow it shortly after a tap; when the
 * fetch outlasted that, the answer is 'needs-tap' and the caller shows a button.
 */
export const openShareSheet = async (files: File[]): Promise<ShareOutcome> => {
  const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
  if (activation && !activation.isActive) return 'needs-tap';
  try {
    await navigator.share({ files });
    return 'shared';
  } catch (err) {
    const name = (err as DOMException)?.name;
    if (name === 'AbortError') return 'cancelled';
    // NotAllowedError: the tap expired. InvalidStateError: a sheet is still closing.
    if (name === 'NotAllowedError' || name === 'InvalidStateError') return 'needs-tap';
    throw err;
  }
};

/** Groups for the share sheet: at most SHARE_LIMIT photos and a sane weight each. */
export const planShareBatches = (photos: Photo[]): Photo[][] => {
  const batches: Photo[][] = [];
  let current: Photo[] = [];
  let bytes = 0;
  for (const photo of photos) {
    const size = bytesOf(photo);
    if (size > SHARE_FILE_MAX_BYTES) continue;
    if (current.length > 0 && (current.length >= SHARE_LIMIT || bytes + size > SHARE_BATCH_MAX_BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(photo);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
};

/** Hand one original to the browser's own downloader, which shows its own progress. */
export const downloadDirect = (slug: string, photo: Pick<Photo, 'id' | 'filename'>): void => {
  const link = document.createElement('a');
  link.href = buildResourceUrl(`/api/gallery/${encodeURIComponent(slug)}/download/${photo.id}`);
  link.setAttribute('download', photo.filename);
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One download per photo, straight from the server (the gallery cookie
 * authenticates it, like the download-all link), so nothing is held in page
 * memory. Spaced out because browsers drop downloads fired in the same tick.
 */
export const downloadEach = async (
  slug: string,
  photos: Photo[],
  onProgress?: (done: number, total: number) => void
): Promise<void> => {
  let done = 0;
  for (const photo of photos) {
    downloadDirect(slug, photo);
    onProgress?.(++done, photos.length);
    if (done < photos.length) await pause(700);
  }
};
