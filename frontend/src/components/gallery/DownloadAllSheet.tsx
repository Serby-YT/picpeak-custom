import React, { useEffect, useMemo, useState } from 'react';
import { Check, Copy, Download, ExternalLink, Images, Loader2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '../common';
import { galleryService, type DownloadPart } from '../../services/gallery.service';
import { analyticsService } from '../../services/analytics.service';
import { useSaveToPhotos } from '../../hooks/useSaveToPhotos';
import { bytesOf, detectSaveEnvironment } from '../../utils/saveSelected';
import { copyText, externalBrowserHref, galleryDownloadLink } from '../../utils/openInBrowser';
import type { Photo } from '../../types';

interface DownloadAllSheetProps {
  slug: string;
  photos: Photo[];
  onClose: () => void;
}

// Decimal units, the way phones and browsers' download lists count, so the total
// here matches the size the browser shows while downloading
const formatSize = (bytes: number): string => {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
};

/**
 * Taking the whole gallery home, on a phone. What a phone can do differs:
 *
 * - iPhone: "Save to Photos", in groups (see useSaveToPhotos). Works everywhere,
 *   Instagram's browser included.
 * - Inside another app: ZIP files are silently dropped there, so the way out to
 *   the real browser is offered instead. The link reopens this same sheet.
 * - Any real browser: ~1GB ZIP parts. A phone drops a long download easily (the
 *   screen locks, the network switches); a part that breaks costs at most one
 *   part, and the server answers Range requests, so a retry carries on.
 */
export const DownloadAllSheet: React.FC<DownloadAllSheetProps> = ({ slug, photos, onClose }) => {
  const { t } = useTranslation();
  const env = useMemo(() => detectSaveEnvironment(), []);
  const total = useMemo(() => photos.reduce((sum, p) => sum + bytesOf(p), 0), [photos]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div className="fixed inset-0 bg-black/50" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="download-all-title"
        className="relative bg-surface w-full sm:max-w-md rounded-t-2xl sm:rounded-lg shadow-xl max-h-[85vh] flex flex-col"
      >
        <div className="p-5 pb-3">
          <button
            onClick={onClose}
            className="absolute top-2 right-2 w-11 h-11 inline-flex items-center justify-center hover:bg-black/10 rounded-lg transition-colors"
            aria-label={t('common.close', 'Close')}
          >
            <X className="w-5 h-5 text-muted-theme" />
          </button>
          <h2 id="download-all-title" className="text-lg font-semibold text-theme pr-10">
            {t('gallery.downloadAll')}
          </h2>
          <p className="text-sm text-muted-theme">
            {t('gallery.downloadAllSummary', { count: photos.length, size: formatSize(total) })}
          </p>
        </div>

        <div
          className="overflow-y-auto px-5 space-y-4"
          style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))' }}
        >
          {env.ios && env.shareFiles && <SaveToPhotos slug={slug} photos={photos} />}
          {env.inApp && <OpenInBrowser slug={slug} ios={env.ios} />}
          {!(env.inApp && env.ios) && <ZipParts slug={slug} inApp={env.inApp} />}
        </div>
      </div>
    </div>
  );
};

const Section: React.FC<{ title: string; hint: string; children: React.ReactNode }> = ({ title, hint, children }) => (
  <section className="rounded-lg border border-surface p-4">
    <h3 className="text-base font-medium text-theme">{title}</h3>
    <p className="text-sm text-muted-theme mt-1 mb-3">{hint}</p>
    {children}
  </section>
);

const SaveToPhotos: React.FC<{ slug: string; photos: Photo[] }> = ({ slug, photos }) => {
  const { t } = useTranslation();
  const job = useSaveToPhotos(slug, photos);
  if (job.total === 0) return null;

  const percent = Math.round((job.savedCount / job.total) * 100);
  return (
    <Section title={t('gallery.saveToPhotos')} hint={t('gallery.saveToPhotosHint')}>
      {(job.savedCount > 0 || job.phase !== 'idle') && (
        <div className="mb-3">
          <div className="h-1.5 rounded-full overflow-hidden"
            style={{ backgroundColor: 'var(--color-surface-border)' }}
          >
            <div
              className="h-full rounded-full transition-[width] duration-300"
              style={{ width: `${percent}%`, backgroundColor: 'var(--color-text)' }}
            />
          </div>
          <p className="text-xs text-muted-theme mt-1.5 tabular-nums" aria-live="polite">
            {t('gallery.saveToPhotosProgress', { done: job.savedCount, total: job.total })}
          </p>
        </div>
      )}

      {job.phase === 'idle' && (
        <Button variant="primary" className="gallery-sheet-primary w-full min-h-[44px]" onClick={job.start} leftIcon={<Images className="w-4 h-4" />}>
          {job.savedCount > 0 ? t('gallery.saveToPhotosContinue') : t('gallery.saveToPhotosStart')}
        </Button>
      )}
      {job.phase === 'fetching' && (
        <Button variant="primary" className="gallery-sheet-primary w-full min-h-[44px]" disabled leftIcon={<Loader2 className="w-4 h-4 animate-spin" />}>
          {t('gallery.selectionPreparing', { done: job.fetched, total: job.batchSize })}
        </Button>
      )}
      {job.phase === 'ready' && (
        <Button variant="primary" className="gallery-sheet-primary w-full min-h-[44px]" onClick={job.share} leftIcon={<Download className="w-4 h-4" />}>
          {t('gallery.saveToPhotosBatch', { count: job.batchSize })}
        </Button>
      )}
      {job.phase === 'error' && (
        <Button variant="primary" className="gallery-sheet-primary w-full min-h-[44px]" onClick={job.retry}>
          {t('gallery.saveToPhotosRetry')}
        </Button>
      )}
      {job.phase === 'done' && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-theme flex items-center gap-1.5">
            <Check className="w-4 h-4 text-green-600 shrink-0" aria-hidden="true" />
            {t('gallery.saveToPhotosDone')}
          </span>
          <Button variant="ghost" size="sm" className="min-h-[44px]" onClick={job.startOver}>
            {t('gallery.downloadPartAgain')}
          </Button>
        </div>
      )}
      {job.skipped > 0 && (
        <p className="text-xs text-muted-theme mt-2">{t('gallery.saveToPhotosSkipped', { count: job.skipped })}</p>
      )}
    </Section>
  );
};

const OpenInBrowser: React.FC<{ slug: string; ios: boolean }> = ({ slug, ios }) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const link = galleryDownloadLink();

  const copy = async () => {
    if (await copyText(link)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  };

  return (
    <Section title={t('gallery.zipTitle')} hint={t('gallery.openInBrowserHint')}>
      <div className="flex flex-col gap-2">
        <a
          href={externalBrowserHref(link, ios)}
          onClick={() => analyticsService.track('open_in_browser', { gallery: slug, ios })}
          className="btn btn-primary btn-md gallery-sheet-primary w-full min-h-[44px] inline-flex items-center justify-center"
        >
          <ExternalLink className="w-4 h-4 mr-2" aria-hidden="true" />
          {ios ? t('gallery.openInSafari') : t('gallery.openInBrowser')}
        </a>
        <Button
          variant="outline"
          className="w-full min-h-[44px]"
          onClick={copy}
          leftIcon={copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
        >
          {copied ? t('gallery.linkCopied') : t('gallery.copyLink')}
        </Button>
      </div>
      <p className="text-xs text-muted-theme mt-2">{t('gallery.openInBrowserByHand')}</p>
    </Section>
  );
};

const ZipParts: React.FC<{ slug: string; inApp: boolean }> = ({ slug, inApp }) => {
  const { t } = useTranslation();
  // null while loading; [] when the gallery only comes as one plain ZIP
  const [parts, setParts] = useState<DownloadPart[] | null>(null);
  const [started, setStarted] = useState<Set<number>>(new Set());
  const storageKey = parts
    ? `gallery-download-parts:${slug}:${parts.length}:${parts.reduce((sum, p) => sum + p.size, 0)}`
    : '';

  useEffect(() => {
    let current = true;
    galleryService
      .getDownloadParts(slug)
      .catch(() => [])
      .then((list) => current && setParts(list));
    return () => {
      current = false;
    };
  }, [slug]);

  useEffect(() => {
    if (!storageKey) return;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
      setStarted(new Set(Array.isArray(saved) ? saved : []));
    } catch {
      setStarted(new Set());
    }
  }, [storageKey]);

  const startPart = (index: number) => {
    if (parts && parts.length > 1) {
      galleryService.downloadPart(slug, index, parts.length);
    } else {
      galleryService.downloadAllPhotos(slug);
    }
    const next = new Set(started).add(index);
    setStarted(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      // Private mode: the ticks just won't survive a reload
    }
  };

  const rows = parts && parts.length > 0 ? parts : parts ? [{ index: 1, photoCount: 0, size: 0 }] : null;
  const hint = inApp
    ? t('gallery.zipHintInApp')
    : rows && rows.length > 1
      ? t('gallery.zipHintParts', { count: rows.length })
      : t('gallery.zipHintOne');

  return (
    <Section title={inApp ? t('gallery.zipTitleHere') : t('gallery.zipTitle')} hint={hint}>
      {!rows && <Loader2 className="w-5 h-5 animate-spin text-muted-theme" aria-label={t('gallery.preparingDownload')} />}
      <ul className="space-y-2">
        {rows?.map((part) => {
          const isStarted = started.has(part.index);
          return (
            <li key={part.index} className="flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-theme flex items-center gap-1.5">
                  {isStarted && <Check className="w-4 h-4 text-green-600 shrink-0" aria-hidden="true" />}
                  {rows.length > 1
                    ? t('gallery.downloadPartLabel', { index: part.index, count: rows.length })
                    : t('gallery.zipWhole')}
                </div>
                {part.size > 0 && (
                  <div className="text-xs text-muted-theme">
                    {t('gallery.downloadPartDetails', { photos: part.photoCount, size: formatSize(part.size) })}
                  </div>
                )}
              </div>
              <Button
                variant={isStarted ? 'ghost' : 'primary'}
                size="sm"
                className={`min-h-[44px] ${isStarted ? '' : 'gallery-sheet-primary'}`}
                onClick={() => startPart(part.index)}
                leftIcon={<Download className="w-4 h-4" />}
              >
                {isStarted ? t('gallery.downloadPartAgain') : t('gallery.downloadPart')}
              </Button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
};
