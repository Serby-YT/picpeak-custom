import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Photo } from '../types';
import { analyticsService } from '../services/analytics.service';
import { fetchAsFiles, openShareSheet, planShareBatches } from '../utils/saveSelected';

const storageKey = (slug: string) => `gallery-saved-to-photos:${slug}`;

const readSaved = (slug: string): Set<number> => {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(slug)) || '[]');
    return new Set(Array.isArray(saved) ? saved : []);
  } catch {
    return new Set();
  }
};

export type SaveToPhotosPhase = 'idle' | 'fetching' | 'ready' | 'error' | 'done';

/**
 * A whole gallery into the iPhone's Photos app, a group at a time.
 *
 * The share sheet is the only way a web page can put pictures in Photos, it
 * needs a tap each time, and it holds its files in memory. So: groups, and the
 * next group is fetched while the sheet of the current one is open, which
 * leaves nothing to wait for on the next tap. Saved photos are remembered on
 * the phone, so closing the page half way loses nothing.
 */
export const useSaveToPhotos = (slug: string, photos: Photo[]) => {
  const [saved, setSaved] = useState<Set<number>>(() => readSaved(slug));
  const [phase, setPhase] = useState<SaveToPhotosPhase>('idle');
  const [fetched, setFetched] = useState(0);

  const shareable = useMemo(() => planShareBatches(photos).flat(), [photos]);
  // Planned from what is still missing, so a group is always full
  const batches = useMemo(() => planShareBatches(shareable.filter((p) => !saved.has(p.id))), [shareable, saved]);
  const batch = batches[0] as Photo[] | undefined;
  const upcoming = batches[1] as Photo[] | undefined;

  const jobs = useRef(new Map<string, { files: Promise<File[]>; controller: AbortController; done: number }>());
  const sharing = useRef(false);
  const keyOf = (list: Photo[]) => list.map((p) => p.id).join(',');

  const prepare = useCallback(
    (list: Photo[], onProgress?: (done: number) => void) => {
      const key = keyOf(list);
      const running = jobs.current.get(key);
      if (running) return running;
      const controller = new AbortController();
      const job = { controller, done: 0, files: Promise.resolve([] as File[]) };
      job.files = fetchAsFiles(
        slug,
        list,
        (done) => {
          job.done = done;
          onProgress?.(done);
        },
        controller.signal
      );
      // Reported where it is awaited; this only keeps a prefetch from shouting
      job.files.catch(() => jobs.current.delete(key));
      jobs.current.set(key, job);
      return job;
    },
    [slug]
  );

  useEffect(() => {
    const running = jobs.current;
    return () => {
      running.forEach((job) => job.controller.abort());
      running.clear();
    };
  }, []);

  const currentKey = batch ? keyOf(batch) : '';
  const latestKey = useRef(currentKey);
  latestKey.current = currentKey;

  /** Fetch the current group and say when it is ready for the tap. */
  const load = useCallback(
    async (list: Photo[]): Promise<File[] | null> => {
      const key = keyOf(list);
      setPhase('fetching');
      const job = prepare(list, (done) => {
        if (latestKey.current === key) setFetched(done);
      });
      setFetched(job.done);
      try {
        const files = await job.files;
        if (latestKey.current !== key) return null;
        setPhase('ready');
        return files;
      } catch {
        if (latestKey.current === key && !job.controller.signal.aborted) setPhase('error');
        return null;
      }
    },
    [prepare]
  );

  // After the first tap every following group gets ready by itself
  const running = phase !== 'idle';
  useEffect(() => {
    if (!running) return;
    if (!batch) {
      setPhase('done');
      return;
    }
    load(batch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey, running]);

  const share = useCallback(async () => {
    if (!batch || sharing.current) return;
    const job = jobs.current.get(keyOf(batch));
    if (!job) {
      load(batch);
      return;
    }
    sharing.current = true;
    try {
      const files = await job.files;
      const outcome = openShareSheet(files);
      // The sheet is up and the network is free: get the next group in now
      if (upcoming) prepare(upcoming);
      if ((await outcome) !== 'shared') return;
      jobs.current.delete(keyOf(batch));
      analyticsService.track('photo_saved', { gallery: slug, method: 'share-all', photo_count: batch.length });
      setSaved((before) => {
        const next = new Set(before);
        batch.forEach((p) => next.add(p.id));
        try {
          localStorage.setItem(storageKey(slug), JSON.stringify([...next]));
        } catch {
          // Private mode: the count just won't survive a reload
        }
        return next;
      });
    } catch {
      setPhase('error');
    } finally {
      sharing.current = false;
    }
  }, [batch, upcoming, load, prepare, slug]);

  const startOver = useCallback(() => {
    try {
      localStorage.removeItem(storageKey(slug));
    } catch {
      // Nothing stored, nothing to clear
    }
    setSaved(new Set());
    setPhase('fetching');
  }, [slug]);

  const savedCount = shareable.filter((p) => saved.has(p.id)).length;

  return {
    phase: phase === 'idle' && shareable.length > 0 && !batch ? ('done' as const) : phase,
    total: shareable.length,
    /** Films too big for the share sheet; they only come in the ZIP */
    skipped: photos.length - shareable.length,
    savedCount,
    batchSize: batch?.length ?? 0,
    fetched,
    start: () => batch && setPhase('fetching'),
    retry: () => batch && load(batch),
    share,
    startOver,
  };
};
