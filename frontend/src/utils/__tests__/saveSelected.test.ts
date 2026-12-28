import { afterEach, describe, it, expect, vi } from 'vitest';

vi.mock('../../config/api', () => ({ api: { get: vi.fn() } }));

import { api } from '../../config/api';
import {
  fetchAsFiles,
  isInAppBrowser,
  openShareSheet,
  pickSaveMethod,
  planShareBatches,
  SHARE_BATCH_MAX_BYTES,
  SHARE_FILE_MAX_BYTES,
  SHARE_LIMIT,
  FILES_LIMIT,
} from '../saveSelected';
import { clearDownloadMarker, externalBrowserHref, galleryDownloadLink, wantsDownloadSheet } from '../openInBrowser';
import type { Photo } from '../../types';

const photos = (n: number, extra: Partial<Photo> = {}) =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, filename: `p${i}.jpg`, ...extra }) as Photo);

const iphone = { touch: true, ios: true, shareFiles: true, inApp: false };
const android = { touch: true, ios: false, shareFiles: true, inApp: false };
const laptop = { touch: false, ios: false, shareFiles: false, inApp: false };

describe('pickSaveMethod', () => {
  it('sends a few photos on an iPhone to the share sheet (Save to Photos)', () => {
    expect(pickSaveMethod(photos(3), iphone)).toBe('share');
    expect(pickSaveMethod(photos(SHARE_LIMIT), iphone)).toBe('share');
  });

  it('falls back to a ZIP on an iPhone for many photos, videos, or no file sharing', () => {
    expect(pickSaveMethod(photos(SHARE_LIMIT + 1), iphone)).toBe('zip');
    expect(pickSaveMethod(photos(2, { media_type: 'video' }), iphone)).toBe('zip');
    expect(pickSaveMethod(photos(2), { ...iphone, shareFiles: false })).toBe('zip');
  });

  it('downloads each photo on Android, ZIP past the limit', () => {
    expect(pickSaveMethod(photos(5), android)).toBe('files');
    expect(pickSaveMethod(photos(FILES_LIMIT + 1), android)).toBe('zip');
  });

  it('keeps the one-ZIP download on a computer', () => {
    expect(pickSaveMethod(photos(3), laptop)).toBe('zip');
  });
});

describe('isInAppBrowser', () => {
  const ios = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
  it.each([
    [`${ios} Mobile/24B156 Instagram 457.0.0.34.70 (iPhone15,4; iOS 27_2_1; ro_RO) Safari/604.1`, true],
    [`${ios} Mobile/15E148`, true],
    ['Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 Version/4.0 Chrome/159.0.0.0 Mobile Safari/537.36 Instagram 460.0.0.45.74 Android', true],
    ['Mozilla/5.0 (Linux; Android 16; SM-A175F Build/BP4A; wv) AppleWebKit/537.36 Version/4.0 Chrome/156.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/586.0;]', true],
    [`${ios} Version/27.2 Mobile/15E148 Safari/604.1`, false],
    [`${ios} CriOS/158.0.0.0 Mobile/15E148 Safari/604.1`, false],
    ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36', false],
    ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 SamsungBrowser/30.0 Chrome/143.0.0.0 Mobile Safari/537.36', false],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15', false],
  ])('%s -> %s', (ua, expected) => {
    expect(isInAppBrowser(ua)).toBe(expected);
  });
});

describe('planShareBatches', () => {
  it('groups by count, keeping order and every photo', () => {
    const batches = planShareBatches(photos(23, { size: 6_000_000 }));
    expect(batches.map((b) => b.length)).toEqual([10, 10, 3]);
    expect(batches.flat().map((p) => p.id)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
  });

  it('makes smaller groups of heavy files, also when the size arrives as text', () => {
    const heavy = photos(6, { size: '43000000' as unknown as number });
    expect(planShareBatches(heavy).map((b) => b.length)).toEqual([2, 2, 2]);
    expect(SHARE_BATCH_MAX_BYTES).toBeLessThan(3 * 43_000_000);
  });

  it('leaves out films too big for the share sheet', () => {
    expect(planShareBatches(photos(1, { size: SHARE_FILE_MAX_BYTES + 1 }))).toEqual([]);
  });
});

describe('fetchAsFiles', () => {
  afterEach(() => vi.mocked(api.get).mockReset());

  it('fetches at most three at a time and keeps the order', async () => {
    let open = 0;
    let most = 0;
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      most = Math.max(most, ++open);
      const id = Number(url.split('/').pop());
      await new Promise((r) => setTimeout(r, 12 - id));
      open -= 1;
      return { data: new Blob([String(id)], { type: 'image/jpeg' }) };
    });
    const progress: number[] = [];
    const files = await fetchAsFiles('g', photos(8), (done) => progress.push(done));
    expect(most).toBe(3);
    expect(files.map((f) => f.name)).toEqual(photos(8).map((p) => p.filename));
    expect(progress).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('stops the others when one fails', async () => {
    const signals: AbortSignal[] = [];
    vi.mocked(api.get).mockImplementation(async (url: string, config?: { signal?: unknown }) => {
      signals.push(config!.signal as AbortSignal);
      if (url.endsWith('/2')) throw new Error('offline');
      return new Promise(() => {});
    });
    await expect(fetchAsFiles('g', photos(5))).rejects.toThrow('offline');
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(signals.length).toBe(3);
  });
});

describe('openShareSheet', () => {
  const withNavigator = (share: () => Promise<void>, isActive = true) =>
    vi.stubGlobal('navigator', { share, userActivation: { isActive } });
  afterEach(() => vi.unstubAllGlobals());
  const failing = (name: string) => () => Promise.reject(Object.assign(new Error(name), { name }));

  it('tells saved, closed, and tap-again apart', async () => {
    withNavigator(() => Promise.resolve());
    expect(await openShareSheet([])).toBe('shared');
    withNavigator(failing('AbortError'));
    expect(await openShareSheet([])).toBe('cancelled');
    withNavigator(failing('NotAllowedError'));
    expect(await openShareSheet([])).toBe('needs-tap');
    withNavigator(failing('DataError'));
    await expect(openShareSheet([])).rejects.toThrow('DataError');
  });

  it('does not even try once the tap has expired', async () => {
    const share = vi.fn(() => Promise.resolve());
    withNavigator(share, false);
    expect(await openShareSheet([])).toBe('needs-tap');
    expect(share).not.toHaveBeenCalled();
  });
});

describe('leaving an in-app browser', () => {
  it('builds a link without the tracking tail, for Safari and for Android', () => {
    const link = galleryDownloadLink({ origin: 'https://galleries.example', pathname: '/gallery/remus-k7q2xa' });
    expect(link).toBe('https://galleries.example/gallery/remus-k7q2xa?download=all');
    expect(externalBrowserHref(link, true)).toBe('x-safari-https://galleries.example/gallery/remus-k7q2xa?download=all');
    expect(externalBrowserHref(link, false)).toMatch(/^intent:\/\/galleries\.example\/gallery\/remus-k7q2xa\?download=all#Intent;scheme=https;.*;end$/);
  });

  it('opens the sheet once: the marker goes, the rest of the address stays', () => {
    window.history.replaceState(null, '', '/gallery/remus-k7q2xa?download=all&x=1');
    expect(wantsDownloadSheet()).toBe(true);
    clearDownloadMarker();
    expect(window.location.search).toBe('?x=1');
    expect(wantsDownloadSheet()).toBe(false);
  });
});
