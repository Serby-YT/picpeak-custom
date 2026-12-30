import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, X, Loader2 } from 'lucide-react';
import { useSelectionSave, type SelectionSaveOptions } from '../../hooks/useSelectionSave';

/**
 * Floating bar while a guest picks photos: how many are picked and one button
 * to take them. On a phone this is the only selection control in reach — the
 * tick circles and sidebar buttons were built for a mouse.
 */
export const SelectionBar: React.FC<SelectionSaveOptions> = ({ slug, selected, onExit, onZip }) => {
  const { t } = useTranslation();
  const { phase, save: handleDownload, share: handleShare } = useSelectionSave({ slug, selected, onExit, onZip });
  const count = selected.length;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onExit();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onExit]);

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
