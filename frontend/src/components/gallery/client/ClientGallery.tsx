import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { differenceInCalendarDays, parseISO } from 'date-fns';
import { toast } from 'react-toastify';
import { Link } from 'react-router-dom';
import type { GalleryData, Photo, PhotoCategory } from '../../../types';
import { analyticsService } from '../../../services/analytics.service';
import { feedbackService } from '../../../services/feedback.service';
import { galleryService } from '../../../services/gallery.service';
import { useLocalizedDate } from '../../../hooks/useLocalizedDate';
import { useSelectionSave } from '../../../hooks/useSelectionSave';
import { savePhoto } from '../../../utils/photoSaver';
import { bytesOf } from '../../../utils/saveSelected';
import { formatSize } from '../../../utils/formatSize';
import { safeHref } from '../../../utils/safeHref';
import { buildResourceUrl } from '../../../utils/url';
import { isVideoPhoto } from '../VideoTileIndicator';
import { VideoTileOverlay } from '../VideoTileOverlay';
import { ratioOf, Wall } from './wall';
import { Viewer, type VideoState } from './viewer';
import './client.css';

export interface ClientBranding {
  company_name?: string;
  contact_url?: string | null;
  support_email?: string;
}

interface ClientGalleryProps {
  slug: string;
  event: GalleryData['event'];
  /** Every photo, in the order the gallery shows them */
  photos: Photo[];
  categories: PhotoCategory[];
  hero: Photo | null;
  branding: ClientBranding | null;
  allowDownloads: boolean;
  allowLikes: boolean;
  /** True where Download All opens a sheet with choices, so nothing has to be asked first */
  downloadAsks: boolean;
  onDownloadAll: () => void;
  isDownloading: boolean;
  /** A dialog of the page around is open: keys belong to it */
  busy: boolean;
  onLogout?: () => void;
}

const Icon: React.FC<{ name: 'down' | 'back' | 'heart' | 'heart-full'; className?: string }> = ({ name, className }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
    {name === 'down' && <path d="M12 3.5v12M7.2 11 12 15.8 16.800 11M4.500 19.700h15" />}
    {name === 'back' && <path d="M14.800 5 7.800 12l7 7" />}
    {name.startsWith('heart') && (
      <path
        fill={name === 'heart-full' ? 'currentColor' : undefined}
        d="M12 20S3.700 15.100 3.700 9.200A4.500 4.500 0 0 1 12 6.800a4.500 4.500 0 0 1 8.300 2.400C20.300 15.100 12 20 12 20Z"
      />
    )}
  </svg>
);

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const withWidth = (url: string, w: number) => `${url}${url.includes('?') ? '&' : '?'}w=${w}`;

/**
 * The cover file is a 16:9 crop, right for a wide screen. On a tall one that crop would be
 * cropped again, so the whole photo is used there instead.
 */
const coverSrc = (p: Photo): string => {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  // there is no cover file made from a film, only its still
  if (isVideoPhoto(p)) return p.thumbnail_url ? withWidth(p.thumbnail_url, 1200) : '';
  if (W >= H && p.hero_url) {
    const tier = [1280, 1920, 2560].find((w) => w >= Math.max(W, H * 16 / 9) * dpr * 0.85);
    return tier ? withWidth(p.hero_url, tier) : p.hero_url;
  }
  const r = ratioOf(p);
  const needed = Math.max(W / r, H) * Math.max(r, 1) * dpr;
  const tier = p.url.includes('/photo/') ? [1080, 1600, 2048].find((w) => w >= needed * 0.85) : undefined;
  return tier ? withWidth(p.url, tier) : p.url;
};

/** This visitor's hearts, remembered here too: the server knows visitors by their network, which changes. */
const heartsKey = (slug: string) => `gallery_hearts_${slug}`;
const readHearts = (slug: string): number[] => {
  try {
    const list = JSON.parse(localStorage.getItem(heartsKey(slug)) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};
const writeHearts = (slug: string, hearts: Set<number>) => {
  try {
    localStorage.setItem(heartsKey(slug), JSON.stringify([...hearts]));
  } catch { /* private browsing */ }
};

export const ClientGallery: React.FC<ClientGalleryProps> = ({
  slug, event, photos, categories, hero, branding, allowDownloads, allowLikes, downloadAsks,
  onDownloadAll, isDownloading, busy, onLogout,
}) => {
  const { t } = useTranslation();
  const { format } = useLocalizedDate();

  // The wall is built once per set of photos; a refetch that brings the same ones changes nothing
  const key = photos.map((p) => p.id).join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const list = useMemo(() => photos, [key]);

  const rootRef = useRef<HTMLDivElement>(null);
  const coverRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const wallRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const askRef = useRef<HTMLDialogElement>(null);
  const wall = useRef<Wall | null>(null);
  const viewer = useRef<Viewer | null>(null);

  const [tiles, setTiles] = useState<HTMLElement[]>([]);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<number[]>([]);
  const [allPicked, setAllPicked] = useState(false);
  const [filter, setFilter] = useState('all');
  const [shownCount, setShownCount] = useState(list.length);
  const [at, setAt] = useState<number | null>(null);
  const [video, setVideo] = useState<VideoState | null>(null);
  const [hearts, setHearts] = useState<Set<number>>(() => new Set(allowLikes ? readHearts(slug) : []));

  // What the wall and the viewer read when something happens, always the latest
  const live = useRef({ filter, hearts, busy, t });
  live.current = { filter, hearts, busy, t };

  /* ---------- categories ---------- */

  const tabs = useMemo(() => {
    const own = categories
      .map((c) => ({ key: `c${c.id}`, name: c.name, count: list.filter((p) => p.category_id === c.id).length }))
      .filter((c) => c.count > 0);
    const videos = list.filter(isVideoPhoto).length;
    if (videos && videos < list.length) own.push({ key: 'video', name: t('client.videos'), count: videos });
    const mine = list.filter((p) => hearts.has(p.id)).length;
    if (mine || filter === 'hearts') own.push({ key: 'hearts', name: t('client.favourites'), count: mine });
    return own.length ? [{ key: 'all', name: t('gallery.all'), count: list.length }, ...own] : [];
  }, [categories, list, hearts, filter, t]);

  const indexesOf = useCallback((name: string, mine: Set<number>) => {
    const fits = (p: Photo) =>
      name === 'all' || (name === 'hearts' ? mine.has(p.id) : name === 'video' ? isVideoPhoto(p) : `c${p.category_id}` === name);
    return list.flatMap((p, i) => (fits(p) ? [i] : []));
  }, [list]);

  const wallTop = () => (mainRef.current?.offsetTop ?? 0) - 52;
  const glide = (top: number) => {
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top, behavior: calm ? 'auto' : 'smooth' });
  };

  const choose = (name: string) => {
    setFilter(name);
    wall.current?.show(indexesOf(name, hearts), true);
    if (window.scrollY > wallTop()) glide(wallTop());               // from its first photo, but never back to the cover
  };

  useEffect(() => {
    const row = tabsRef.current;
    const on = row?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (row && on) row.scrollTo({ left: on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2, behavior: 'smooth' });
  }, [filter]);

  /* ---------- the wall and the viewer ---------- */

  useEffect(() => {
    if (!wallRef.current || !viewerRef.current) return;
    const stop = new AbortController();
    const label = (i: number) => live.current.t(isVideoPhoto(list[i]) ? 'client.videoN' : 'client.photoN', { n: i + 1 });
    const w = new Wall({
      wall: wallRef.current, photos: list, signal: stop.signal, canPick: allowDownloads, label,
      free: () => !viewer.current?.open && !live.current.busy,
      onOpen: (i) => viewer.current?.show(i),
      onPicks: (on, set) => {
        setPicking(on);
        const next = list.flatMap((_, i) => (set.has(i) ? [i] : []));
        // the same picks stay the same array, or photos already fetched for them would be dropped
        setPicked((had) => (had.length === next.length && had.every((n, i) => n === next[i]) ? had : next));
        setAllPicked(wall.current?.allPicked ?? false);
        setShownCount(wall.current?.shown.length ?? list.length);
      },
    });
    const v = new Viewer({
      viewer: viewerRef.current, photos: list, wall: w, signal: stop.signal, label, playLabel: live.current.t('client.play'),
      onAt: setAt,
      onVideo: setVideo,
      beforeClose: () => {
        const { filter: name, hearts: mine } = live.current;
        if (name !== 'hearts') return;
        const left = indexesOf('hearts', mine);                    // a heart was taken away in here
        if (left.length === w.shown.length) return;
        if (!left.length) setFilter('all');
        w.show(left.length ? left : indexesOf('all', mine), false);
      },
    });
    wall.current = w;
    viewer.current = v;
    setTiles(w.tiles);
    setFilter('all');
    setPicking(false);
    setPicked([]);
    setShownCount(list.length);
    let width = wallRef.current.clientWidth;
    const size = new ResizeObserver(([e]) => {
      if (Math.abs(e.contentRect.width - width) < 1) return;
      width = e.contentRect.width;
      w.layout(false);
    });
    size.observe(wallRef.current);
    return () => {
      size.disconnect();
      stop.abort();
      wall.current = null;
      viewer.current = null;
    };
  }, [list, allowDownloads, indexesOf]);

  useEffect(() => {
    tiles.forEach((tile, i) => tile.classList.toggle('liked', !!list[i] && hearts.has(list[i].id)));
  }, [tiles, list, hearts]);

  /* ---------- the page around: background, safe areas, the bar on top ---------- */

  useEffect(() => {
    const { body } = document;
    const meta = document.querySelector<HTMLMetaElement>('meta[name=viewport]');
    const kept = meta?.content;
    body.classList.add('cg-page');
    if (meta && kept && !kept.includes('viewport-fit')) meta.content = `${kept}, viewport-fit=cover`;
    const seen = new IntersectionObserver(([e]) => body.classList.toggle('cg-past', !e.isIntersecting), { rootMargin: '-72px 0px 0px' });
    if (coverRef.current) seen.observe(coverRef.current);
    return () => {
      seen.disconnect();
      body.classList.remove('cg-page', 'cg-past');
      if (meta && kept) meta.content = kept;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const v = viewer.current;
      const w = wall.current;
      if (!v || !w || live.current.busy || askRef.current?.open) return;
      if (v.open) {
        const onRange = (e.target as Element).matches?.('input');
        if (e.key === 'Escape') v.back();
        else if (onRange) return;
        else if (e.key === 'ArrowLeft') v.step(-1);
        else if (e.key === 'ArrowRight') v.step(1);
        else if (e.key === ' ' && isVideoPhoto(list[v.at]) && !(e.target as Element).closest?.('button:not([data-close])')) v.togglePlay();
        else return;
        e.preventDefault();
      } else if (e.key === 'Escape') {
        w.escape();
      } else if (allowDownloads && e.key.toLowerCase() === 'a' && (e.metaKey || e.ctrlKey) && window.scrollY > wallTop() * 0.5) {
        e.preventDefault();
        w.pickShown(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [list, allowDownloads]);

  /* ---------- hearts ---------- */

  useEffect(() => {
    if (!allowLikes) return;
    let gone = false;
    feedbackService.getMyLikes(slug).then((ids) => {
      if (!gone && ids.length) setHearts((had) => new Set([...had, ...ids]));
    }).catch(() => { /* the ones remembered here still show */ });
    return () => { gone = true; };
  }, [slug, allowLikes]);

  const queue = useRef(new Map<number, Promise<void>>());
  const setHeart = (id: number, on: boolean) => {
    const next = new Set(live.current.hearts);
    if (on) next.add(id); else next.delete(id);
    live.current.hearts = next;
    setHearts(next);
    writeHearts(slug, next);
  };
  const toggleHeart = (id: number) => {
    const on = !live.current.hearts.has(id);
    setHeart(id, on);
    // one after the other for the same photo, or two quick taps could cross
    const before = queue.current.get(id) ?? Promise.resolve();
    queue.current.set(id, before.then(async () => {
      try {
        // the server only knows "turn around": if it ended up the wrong way, once more
        const send = () => feedbackService.submitFeedback(slug, String(id), { feedback_type: 'like' });
        const answer = await send();
        if (Boolean(answer?.removed) === on) await send();
      } catch (error) {
        setHeart(id, !on);
        const slow = (error as { response?: { status?: number } }).response?.status === 429;
        toast.error(slow ? t('feedback.rateLimited', 'Please wait before liking again') : t('feedback.likeError', 'Failed to update like'));
      }
    }));
  };

  /* ---------- taking photos home ---------- */

  const selected = useMemo(() => picked.map((i) => list[i]).filter(Boolean), [picked, list]);
  const stopPicking = useCallback(() => wall.current?.setPicking(false), []);
  const { phase, save, share, stop } = useSelectionSave({
    slug, selected, onExit: stopPicking,
    onZip: async () => {
      analyticsService.trackGalleryEvent('bulk_download', { gallery: slug, photo_count: selected.length });
      await galleryService.downloadSelectedPhotos(slug, selected.map((p) => p.id));
      stopPicking();
    },
  });
  useEffect(() => { if (!picking) stop(); }, [picking, stop]);

  const toggleSelect = () => {
    const on = !picking;
    wall.current?.setPicking(on);
    if (on && window.scrollY < wallTop() * 0.7) glide(wallTop());
  };
  const askDownload = () => { if (downloadAsks) onDownloadAll(); else askRef.current?.showModal(); };

  /* ---------- words ---------- */

  const videoCount = list.filter(isVideoPhoto).length;
  const photoCount = list.length - videoCount;
  const counts = [
    photoCount || !videoCount ? t('client.photos', { count: photoCount }) : '',
    videoCount ? t('client.videosCount', { count: videoCount }) : '',
  ].filter(Boolean).join(', ');
  const until = event.expires_at ? parseISO(event.expires_at) : null;
  const daysLeft = until ? differenceInCalendarDays(until, new Date()) : null;
  const people = [
    ...(branding?.company_name ? [{ name: branding.company_name, url: branding.contact_url, role: null, own: true }] : []),
    ...(event.credits || []).filter((c) => c?.name).map((c) => ({ ...c, own: false })),
  ];
  const credit = people.map((p, i) => {
    const href = safeHref(p.url);
    const name = p.role ? `${p.name} (${p.role})` : p.name;
    return (
      <React.Fragment key={`${p.name}-${i}`}>
        {i > 0 && <span className="dot">·</span>}
        {href ? <a href={href} target="_blank" rel={p.own ? 'noopener' : 'noopener noreferrer nofollow'}>{name}</a> : name}
      </React.Fragment>
    );
  });
  const cover = useMemo(() => {
    const src = hero && coverSrc(hero);
    return src ? buildResourceUrl(src) : null;
  }, [hero]);
  // Should the big file fail, the small copy is still better than a black page
  const coverFailed = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const spare = hero?.thumbnail_url && buildResourceUrl(hero.thumbnail_url);
    if (spare && e.currentTarget.src !== new URL(spare, window.location.href).href) e.currentTarget.src = spare;
  };
  const current = at === null ? null : list[at];
  const position = at === null ? 0 : (wall.current?.shown.indexOf(at) ?? 0) + 1;
  const pickText =
    phase.kind === 'working' ? t('gallery.selectionPreparing', { done: phase.done, total: phase.total })
      : phase.kind === 'ready' ? t('gallery.selectionReady', { count: phase.files.length })
        : phase.kind === 'error' ? t('gallery.saveFailed')
          : picked.length ? t('gallery.photosSelected', { count: picked.length }) : t('client.pick');

  return (
    <div ref={rootRef} className={`cg${picking ? ' picking' : ''}${allowDownloads ? '' : ' no-pick'}`}>
      <header className="cover" ref={coverRef}>
        {cover && (
          <img
            src={cover}
            alt=""
            ref={(img) => { if (img?.complete && img.naturalWidth) img.classList.add('in'); }}
            onLoad={(e) => e.currentTarget.classList.add('in')}
            onError={coverFailed}
            style={{ objectPosition: event.hero_image_anchor || 'center' }}
            {...{ fetchpriority: 'high' }}
          />
        )}
        <div className="cover-text">
          <h1 className={event.event_name.length > 22 ? 'long' : undefined}>{event.event_name}</h1>
          <p>
            {event.event_date && <>{format(parseISO(event.event_date), 'd MMMM yyyy')}<span className="dot">·</span></>}
            {counts}
          </p>
          {daysLeft !== null && daysLeft >= 0 && daysLeft <= 7 && (
            <p className="soon">{daysLeft === 0 ? t('client.lastDay') : t('client.daysLeft', { count: daysLeft })}</p>
          )}
          {allowDownloads && (
            <div className="cover-actions">
              <button type="button" className="btn primary" onClick={askDownload} disabled={isDownloading}>
                <Icon name="down" />{t('gallery.downloadAll')}
              </button>
              <button type="button" className="btn glass" onClick={toggleSelect}>{picking ? t('client.done') : t('client.select')}</button>
            </div>
          )}
        </div>
        {credit.length > 0 && <div className="by">{t('client.by')} {credit}</div>}
      </header>

      <div className="bar">
        <span className="bar-title">{event.event_name}</span>
        {allowDownloads && (
          <div className="bar-side">
            {picking && (
              <button type="button" className="btn plain" onClick={() => wall.current?.pickShown(!allPicked)}>
                {allPicked ? t('gallery.deselectAll') : t('gallery.selectAll')}
              </button>
            )}
            <button type="button" className="btn plain" onClick={toggleSelect}>{picking ? t('client.done') : t('client.select')}</button>
            {!picking && (
              <button type="button" className="btn round" onClick={askDownload} disabled={isDownloading} aria-label={t('gallery.downloadAll')}>
                <Icon name="down" />
              </button>
            )}
          </div>
        )}
      </div>

      <main ref={mainRef}>
        <div className="wall" ref={wallRef} />
        {tiles.map((tile, i) => list[i] && isVideoPhoto(list[i]) && createPortal(<VideoTileOverlay photo={list[i]} />, tile, String(list[i].id)))}
        {tabs.length > 0 && (
          <nav className="tabs" aria-label={t('gallery.allCategories')}>
            <div className="tabs-in" ref={tabsRef}>
              {tabs.map((tab) => (
                <button key={tab.key} type="button" aria-pressed={tab.key === filter} onClick={() => choose(tab.key)}>
                  {tab.name}{tab.key === filter && <span>{tab.count}</span>}
                </button>
              ))}
            </div>
          </nav>
        )}
      </main>

      <footer>
        {until && <p>{t('client.online', { date: format(until, 'd MMMM yyyy') })}</p>}
        {credit.length > 0 && <p>{credit}</p>}
        {branding?.support_email && <p><a href={`mailto:${branding.support_email}`}>{branding.support_email}</a></p>}
        <p className="legal">
          <Link to="/impressum">{t('legal.impressum')}</Link>
          <Link to="/datenschutz">{t('legal.datenschutz')}</Link>
        </p>
        {onLogout && <button type="button" onClick={onLogout}>{t('common.logout')}</button>}
      </footer>

      {allowDownloads && (
        <div className="picker" role="region" aria-label={t('gallery.selectPhotos')}>
          <button type="button" className="btn plain" onClick={stopPicking}>{t('common.cancel')}</button>
          <span className="pick-count" aria-live="polite">{pickText}</span>
          <button
            type="button"
            className="btn primary small"
            disabled={!picked.length || phase.kind === 'working'}
            onClick={() => (phase.kind === 'ready' ? share(phase.files) : save())}
          >
            {t('client.save')}
          </button>
        </div>
      )}

      <div className="viewer" ref={viewerRef} role="dialog" aria-modal="true" aria-label={t('client.viewer')} hidden>
        <div className="v-bg" />
        <div className="v-track" />
        <div className="v-top">
          <button type="button" className="btn round glass" data-close onClick={() => viewer.current?.back()} aria-label={t('client.back')}><Icon name="back" /></button>
          <span>{at !== null && t('client.atOf', { at: position, count: shownCount })}</span>
          <span />
        </div>
        <button type="button" className="btn round glass v-side prev" disabled={position <= 1} onClick={() => viewer.current?.step(-1)} aria-label={t('client.previous')}><Icon name="back" /></button>
        <button type="button" className="btn round glass v-side next" disabled={position >= shownCount} onClick={() => viewer.current?.step(1)} aria-label={t('client.next')}><Icon name="back" className="flip" /></button>
        {current && (allowLikes || allowDownloads || video) && (
          <div className="v-bottom glass">
            {allowLikes && (
              <button type="button" className="v-like" aria-pressed={hearts.has(current.id)} onClick={() => toggleHeart(current.id)} aria-label={t('client.like')}>
                <Icon name="heart" className="o" /><Icon name="heart-full" className="f" />
              </button>
            )}
            {video && video.length > 0 && (
              <>
                <input
                  type="range" min={0} max={video.length} step={0.1} value={Math.min(video.at, video.length)}
                  onChange={(e) => viewer.current?.seek(Number(e.target.value))} aria-label={t('client.seek')}
                />
                <span className="v-time">{clock(video.length - video.at)}</span>
              </>
            )}
            {allowDownloads && (
              <button type="button" onClick={() => savePhoto(slug, current)} aria-label={t(isVideoPhoto(current) ? 'client.saveVideo' : 'client.savePhoto')}><Icon name="down" /></button>
            )}
          </div>
        )}
      </div>

      <dialog ref={askRef} aria-labelledby="cg-ask" onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
        <h2 id="cg-ask">{t('client.askTitle')}</h2>
        <p>{t('client.askText', { what: counts, size: formatSize(list.reduce((sum, p) => sum + bytesOf(p), 0)) })}</p>
        <div className="ask-row">
          <button type="button" className="btn quiet" onClick={() => askRef.current?.close()}>{t('common.cancel')}</button>
          <button type="button" className="btn primary" onClick={() => { askRef.current?.close(); onDownloadAll(); }}>{t('gallery.download')}</button>
        </div>
      </dialog>
    </div>
  );
};
