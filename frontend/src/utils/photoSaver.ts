import type { Photo } from '../types';
import { analyticsService } from '../services/analytics.service';
import { galleryService } from '../services/gallery.service';
import {
  bytesOf,
  detectSaveEnvironment,
  downloadDirect,
  fetchAsFile,
  isVideo,
  openShareSheet,
  SHARE_FILE_MAX_BYTES,
} from './saveSelected';

/**
 * Saving one photo, from the grid or the viewer.
 *
 * iPhone: fetch it, then the share sheet, whose "Save Image" puts it in Photos.
 * A plain download lands in Files, or nowhere at all inside Instagram.
 * Everything else: the browser's own downloader, which starts at once and
 * shows its own progress.
 *
 * One save at a time, shown by PhotoSaveBar. The state lives outside React so
 * the grid and the viewer share it.
 */
export type SaveState =
  | { kind: 'idle' }
  | { kind: 'fetching'; photoId: number; progress: number }
  | { kind: 'ready'; photoId: number; file: File; slug: string }
  | { kind: 'started' }
  | { kind: 'too-big' }
  | { kind: 'error'; slug: string; photo: Photo };

let state: SaveState = { kind: 'idle' };
let controller: AbortController | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

const set = (next: SaveState, hideAfterMs?: number) => {
  state = next;
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = hideAfterMs ? setTimeout(() => set({ kind: 'idle' }), hideAfterMs) : null;
  listeners.forEach((notify) => notify());
};

export const getSaveState = (): SaveState => state;
export const subscribeSaveState = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};

export const dismissSave = () => {
  controller?.abort();
  controller = null;
  set({ kind: 'idle' });
};

const trackSaved = (slug: string, method: string) =>
  analyticsService.track('photo_saved', { gallery: slug, method });

export const savePhoto = async (slug: string, photo: Photo): Promise<void> => {
  // An impatient second tap on the same photo must not start it over
  if (state.kind === 'fetching' && state.photoId === photo.id) return;
  controller?.abort();
  controller = null;

  const env = detectSaveEnvironment();
  analyticsService.trackDownload(photo.id, slug, false);

  const tooBigToShare = bytesOf(photo) > SHARE_FILE_MAX_BYTES;
  if (!env.ios || (tooBigToShare && !env.inApp)) {
    downloadDirect(slug, photo);
    set({ kind: 'started' }, 3500);
    return;
  }
  if (tooBigToShare) {
    set({ kind: 'too-big' });
    return;
  }

  const mine = new AbortController();
  controller = mine;
  set({ kind: 'fetching', photoId: photo.id, progress: 0 });
  try {
    if (!env.shareFiles) {
      // An iPhone too old to share files keeps the page-made download
      await galleryService.downloadPhoto(slug, photo.id, photo.filename);
      if (!mine.signal.aborted) set({ kind: 'started' }, 3500);
      return;
    }
    let shown = 0;
    const file = await fetchAsFile(
      slug,
      photo,
      (fraction) => {
        const percent = Math.round(fraction * 100);
        if (mine.signal.aborted || percent < shown + 4) return;
        shown = percent;
        set({ kind: 'fetching', photoId: photo.id, progress: percent });
      },
      mine.signal
    );
    if (mine.signal.aborted) return;
    set({ kind: 'ready', photoId: photo.id, file, slug });
    await shareReady();
  } catch {
    if (!mine.signal.aborted) set({ kind: 'error', slug, photo });
  }
};

/** Open the share sheet for the fetched photo. Runs by itself, or from the bar's button. */
export const shareReady = async (): Promise<void> => {
  const current = state;
  if (current.kind !== 'ready') return;
  const outcome = await openShareSheet([current.file]);
  // The visitor may have moved on to another photo while the sheet was open
  if (state !== current) return;
  if (outcome === 'needs-tap') return;
  if (outcome === 'shared') trackSaved(current.slug, isVideoFile(current.file) ? 'share-video' : 'share');
  set({ kind: 'idle' });
};

const isVideoFile = (file: File) => isVideo({ mime_type: file.type } as Photo);
