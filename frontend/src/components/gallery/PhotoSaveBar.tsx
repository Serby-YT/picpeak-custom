import React, { useEffect, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Download, ExternalLink, Loader2, RotateCw, X } from 'lucide-react';
import { dismissSave, getSaveState, savePhoto, shareReady, subscribeSaveState } from '../../utils/photoSaver';
import { externalBrowserHref } from '../../utils/openInBrowser';

/**
 * What is happening to the photo being saved. Sits above the viewer, so a tap
 * on the download button is answered at once instead of after the whole file.
 */
export const PhotoSaveBar: React.FC = () => {
  const { t } = useTranslation();
  const state = useSyncExternalStore(subscribeSaveState, getSaveState);

  // Leaving the gallery drops whatever was being fetched
  useEffect(() => dismissSave, []);

  if (state.kind === 'idle') return null;

  const onShare = () => {
    shareReady().catch(() => dismissSave());
  };

  return (
    <div className="gallery-selection-bar gallery-save-bar" role="status">
      <div className="gallery-selection-bar__inner">
        <span className="gallery-selection-bar__count">
          {state.kind === 'fetching' && (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              {t('gallery.saveFetching')}
              {state.progress > 0 && <span className="tabular-nums">{state.progress}%</span>}
            </>
          )}
          {state.kind === 'ready' && t('gallery.saveReady')}
          {state.kind === 'started' && (
            <>
              <Check className="w-4 h-4" aria-hidden="true" />
              {t('gallery.saveStarted')}
            </>
          )}
          {state.kind === 'too-big' && t('gallery.saveTooBig')}
          {state.kind === 'error' && t('gallery.saveFailed')}
        </span>

        {state.kind === 'ready' && (
          <button type="button" className="gallery-selection-bar__primary" onClick={onShare}>
            <Download className="w-4 h-4" aria-hidden="true" />
            <span>{t('gallery.selectionSave')}</span>
          </button>
        )}
        {state.kind === 'too-big' && (
          <a
            className="gallery-selection-bar__primary"
            href={externalBrowserHref(window.location.origin + window.location.pathname, true)}
          >
            <ExternalLink className="w-4 h-4" aria-hidden="true" />
            <span>{t('gallery.openInSafari')}</span>
          </a>
        )}
        {state.kind === 'error' && (
          <button
            type="button"
            className="gallery-selection-bar__primary"
            onClick={() => savePhoto(state.slug, state.photo)}
          >
            <RotateCw className="w-4 h-4" aria-hidden="true" />
            <span>{t('gallery.tryAgain')}</span>
          </button>
        )}

        <button
          type="button"
          className="gallery-selection-bar__close"
          onClick={dismissSave}
          aria-label={t('common.close', 'Close')}
        >
          <X className="w-5 h-5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
