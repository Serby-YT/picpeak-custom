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

export interface SaveEnvironment {
  touch: boolean;
  ios: boolean;
  shareFiles: boolean;
}

export const detectSaveEnvironment = (): SaveEnvironment => {
  if (typeof window === 'undefined') return { touch: false, ios: false, shareFiles: false };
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
  return { touch, ios, shareFiles };
};

const isVideo = (photo: Photo) =>
  photo.media_type === 'video' || (photo.mime_type || '').startsWith('video/');

export const pickSaveMethod = (photos: Photo[], env: SaveEnvironment): SaveMethod => {
  const count = photos.length;
  if (count === 0 || !env.touch) return 'zip';
  if (env.ios) {
    return env.shareFiles && count <= SHARE_LIMIT && !photos.some(isVideo) ? 'share' : 'zip';
  }
  return count <= FILES_LIMIT ? 'files' : 'zip';
};

/** Fetch the originals as File objects for the share sheet. */
export const fetchAsFiles = async (
  slug: string,
  photos: Photo[],
  onProgress?: (done: number, total: number) => void
): Promise<File[]> => {
  const files: File[] = [];
  for (const photo of photos) {
    const response = await api.get<Blob>(`/gallery/${slug}/download/${photo.id}`, {
      responseType: 'blob',
    });
    const blob = response.data;
    files.push(new File([blob], photo.filename, { type: blob.type || photo.mime_type || 'image/jpeg' }));
    onProgress?.(files.length, photos.length);
  }
  return files;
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
    const link = document.createElement('a');
    link.href = buildResourceUrl(`/api/gallery/${encodeURIComponent(slug)}/download/${photo.id}`);
    link.setAttribute('download', photo.filename);
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    onProgress?.(++done, photos.length);
    if (done < photos.length) await pause(700);
  }
};
