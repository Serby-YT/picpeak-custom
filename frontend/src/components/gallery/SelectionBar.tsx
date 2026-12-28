import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, X, Loader2 } from 'lucide-react';
import type { Photo } from '../../types';
import { analyticsService } from '../../services/analytics.service';
import {
  detectSaveEnvironment,
  downloadEach,
  fetchAsFiles,
  openShareSheet,
  pickSaveMethod,
} from '../../utils/saveSelected';

interface SelectionBarProps {
  slug: string;
  /** Picked photos, in gallery order */
  selected: Photo[];
  /** Leave selection mode (and clear the picks) */
  onExit: () => void;
  /** The existing one-ZIP download, for computers and big selections */
  onZip: () => Promise<void>;
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'working'; done: number; total: number }
  | { kind: 'ready'; files: File[] }
  | { kind: 'error' };

/**
 * Floating bar while a guest picks photos: how many are picked and one button
 * to take them. On a phone this is the only selection control in reach — the
 * tick circles and sidebar buttons were built for a mouse.
 */
export const SelectionBar: React.FC<SelectionBarProps> = ({ slug, selected, onExit, onZip }) => {
  const { t } = useTranslation();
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onExit();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onExit]);

  const track = (how: string) =>
    analyticsService.trackGalleryEvent('bulk_download', { gallery: slug, photo_count: count, method: how });

  const handleDownload = async () => {
    if (count === 0 || phase.kind === 'working') return;
    if (method === 'zip') {
      await onZip();
      return;
    }
    setPhase({ kind: 'working', done: 0, total: count });
    const progress = (done: number, total: number) => setPhase({ kind: 'working', done, total });
    try {
      if (method === 'share') {
        const asked = picks.current;
        const controller = new AbortController();
        fetching.current = controller;
        const files = await fetchAsFiles(slug, selected, progress, controller.signal);
        if (controller.signal.aborted) return;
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
        await downloadEach(slug, selected, progress);
        track('files');
        onExit();
      }
    } catch {
      setPhase({ kind: 'error' });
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

  let message: string;
  if (phase.kind === 'working') {
    message = t('gallery.selectionPreparing', { done: phase.done, total: phase.total });
  } else if (phase.kind === 'ready') {
    message = t('gallery.selectionReady', { count: phase.files.length });
  } else if (phase.kind === 'error') {
    message = t('gallery.downloadError');
  } else if (count === 0) {
    message = t('gallery.selectionTapToPick');
  } else {
    message = t('gallery.photosSelected', { count });
  }

  return (
    <div className="gallery-selection-bar" role="region" aria-label={t('gallery.selectPhotos')}>
      <div className="gallery-selection-bar__inner">
        <span className="gallery-selection-bar__count" aria-live="polite">
          {phase.kind === 'working' && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
          {message}
        </span>

        {phase.kind === 'ready' ? (
          <button
            type="button"
            className="gallery-selection-bar__primary"
            onClick={() => handleShare(phase.files)}
          >
            <Download className="w-4 h-4" aria-hidden="true" />
            <span>{t('gallery.selectionSave')}</span>
          </button>
        ) : (
          count > 0 && (
            <button
              type="button"
              className="gallery-selection-bar__primary"
              onClick={handleDownload}
              disabled={phase.kind === 'working'}
            >
              <Download className="w-4 h-4" aria-hidden="true" />
              <span>{t('gallery.selectionDownload', { count })}</span>
            </button>
          )
        )}

        <button
          type="button"
          className="gallery-selection-bar__close"
          onClick={onExit}
          aria-label={t('gallery.cancelSelection')}
        >
          <X className="w-5 h-5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
