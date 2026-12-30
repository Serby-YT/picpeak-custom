import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Photo } from '../types';
import { analyticsService } from '../services/analytics.service';
import {
  detectSaveEnvironment,
  downloadEach,
  fetchAsFiles,
  openShareSheet,
  pickSaveMethod,
} from '../utils/saveSelected';

export interface SelectionSaveOptions {
  slug: string;
  /** Picked photos, in gallery order. Keep the same array while the picks are the same. */
  selected: Photo[];
  /** Leave selection mode (and clear the picks) */
  onExit: () => void;
  /** The one-ZIP download, for computers and big selections */
  onZip: () => Promise<void>;
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'working'; done: number; total: number }
  | { kind: 'ready'; files: File[] }
  | { kind: 'error' };

/** Taking the picked photos home: share sheet, one file after another, or one ZIP. */
export const useSelectionSave = ({ slug, selected, onExit, onZip }: SelectionSaveOptions) => {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const env = useMemo(() => detectSaveEnvironment(), []);
  const count = selected.length;
  const method = pickSaveMethod(selected, env);

  // Leaving selection while photos are on their way must not open a share sheet later
  const fetching = useRef<AbortController | null>(null);
  const picks = useRef('');
  picks.current = selected.map((p) => p.id).join(',');
  useEffect(() => () => fetching.current?.abort(), []);

  // A prepared batch belongs to the picks it was made from.
  useEffect(() => {
    setPhase((p) => (p.kind === 'ready' || p.kind === 'error' ? { kind: 'idle' } : p));
  }, [selected]);

  const track = (how: string) =>
    analyticsService.trackGalleryEvent('bulk_download', { gallery: slug, photo_count: count, method: how });

  const handleDownload = async () => {
    if (count === 0 || phase.kind === 'working') return;
    if (method === 'zip') {
      await onZip();
      return;
    }
    let controller: AbortController | null = null;
    setPhase({ kind: 'working', done: 0, total: count });
    const progress = (done: number, total: number) => setPhase({ kind: 'working', done, total });
    try {
      if (method === 'share') {
        const asked = picks.current;
        const mine = new AbortController();
        controller = mine;
        fetching.current = mine;
        const files = await fetchAsFiles(slug, selected, (done, total) => {
          if (!mine.signal.aborted) progress(done, total);
        }, mine.signal);
        if (mine.signal.aborted) return;
        if (picks.current !== asked) {
          // Another photo was picked meanwhile; this batch would leave it out
          setPhase({ kind: 'idle' });
          return;
        }
        // On a fast connection the first tap still counts and the sheet opens by
        // itself; otherwise the guest taps "Save" once the files are in.
        setPhase({ kind: 'ready', files });
        await handleShare(files);
      } else {
        const mine = new AbortController();
        controller = mine;
        fetching.current = mine;
        // The browser already has these downloads; after Cancel only the counting stops
        await downloadEach(slug, selected, (done, total) => {
          if (!mine.signal.aborted) progress(done, total);
        });
        track('files');
        if (!mine.signal.aborted) onExit();
      }
    } catch {
      if (!controller?.signal.aborted) setPhase({ kind: 'error' });
    }
  };

  const handleShare = async (files: File[]) => {
    try {
      // Closing the sheet without saving is a choice, not a failure: the files
      // stay ready so a second tap works without fetching again.
      if ((await openShareSheet(files)) !== 'shared') return;
      track('share');
      onExit();
    } catch {
      setPhase({ kind: 'error' });
    }
  };

  /** Drops whatever is being fetched or waiting to be saved. */
  const stop = useCallback(() => {
    fetching.current?.abort();
    fetching.current = null;
    setPhase({ kind: 'idle' });
  }, []);

  return { phase, save: handleDownload, share: handleShare, stop };
};
