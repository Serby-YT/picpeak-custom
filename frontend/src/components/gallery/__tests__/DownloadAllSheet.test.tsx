import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const get = vi.hoisted(() => vi.fn());
vi.mock('../../../config/api', () => ({ api: { get } }));

import i18n from '../../../i18n/config';
import { DownloadAllSheet } from '../DownloadAllSheet';
import { PhotoSaveBar } from '../PhotoSaveBar';
import { dismissSave, savePhoto } from '../../../utils/photoSaver';
import type { Photo } from '../../../types';

const photos = Array.from({ length: 23 }, (_, i) => ({
  id: i + 1,
  filename: `p${i + 1}.jpg`,
  size: 6_000_000,
  mime_type: 'image/jpeg',
})) as Photo[];

const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 Version/27.2 Mobile/15E148 Safari/604.1';
const INSTAGRAM = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/24B156 Instagram 457.0 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36';

let share: ReturnType<typeof vi.fn>;
let downloads: string[];

const device = (ua: string, canShare = true) => {
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
  Object.defineProperty(navigator, 'share', { value: share, configurable: true });
  Object.defineProperty(navigator, 'canShare', { value: () => canShare, configurable: true });
  window.matchMedia = ((q: string) => ({ matches: q.includes('coarse'), media: q })) as never;
};

beforeEach(async () => {
  await i18n.changeLanguage('en');
  localStorage.clear();
  share = vi.fn(() => Promise.resolve());
  downloads = [];
  get.mockReset();
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/download-parts')) {
      return { data: { parts: [{ index: 1, photoCount: 12, size: 1e9 }, { index: 2, photoCount: 11, size: 5e8 }] } };
    }
    downloads.push(url);
    return { data: new Blob(['x'], { type: 'image/jpeg' }) };
  });
});
afterEach(() => act(() => dismissSave()));

describe('DownloadAllSheet', () => {
  it('saves a whole gallery to Photos in groups, fetching the next group during the share', async () => {
    device(INSTAGRAM);
    render(<DownloadAllSheet slug="g" photos={photos} onClose={() => {}} />);
    expect(downloads).toHaveLength(0);

    fireEvent.click(screen.getByText('Start'));
    const first = await screen.findByText('Save 10 photos');
    expect(downloads).toHaveLength(10);

    let closeSheet = () => {};
    share.mockImplementationOnce(() => new Promise<void>((resolve) => { closeSheet = resolve; }));
    fireEvent.click(first);
    await waitFor(() => expect(downloads).toHaveLength(20));
    await act(async () => closeSheet());
    expect(await screen.findByText('10 of 23 saved')).toBeTruthy();

    fireEvent.click(await screen.findByText('Save 10 photos'));
    fireEvent.click(await screen.findByText('Save 3 photos'));
    expect(await screen.findByText('All saved to Photos')).toBeTruthy();
    expect(downloads).toHaveLength(23);
    expect(new Set(downloads).size).toBe(23);
    expect(share.mock.calls.map(([d]) => d.files.length)).toEqual([10, 10, 3]);
  });

  it('keeps a group ready when the share sheet is closed, and remembers what was saved', async () => {
    device(SAFARI);
    const view = render(<DownloadAllSheet slug="g" photos={photos} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Start'));
    share.mockImplementationOnce(() => Promise.reject(Object.assign(new Error(), { name: 'AbortError' })));
    fireEvent.click(await screen.findByText('Save 10 photos'));
    await act(async () => {});
    expect(screen.getByText('0 of 23 saved')).toBeTruthy();
    fireEvent.click(screen.getByText('Save 10 photos'));
    await screen.findByText('10 of 23 saved');
    view.unmount();

    render(<DownloadAllSheet slug="g" photos={photos} onClose={() => {}} />);
    expect(screen.getByText('10 of 23 saved')).toBeTruthy();
    expect(screen.getByText('Continue')).toBeTruthy();
  });

  it('offers a retry when the connection drops', async () => {
    device(SAFARI);
    render(<DownloadAllSheet slug="g" photos={photos.slice(0, 2)} onClose={() => {}} />);
    get.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    fireEvent.click(screen.getByText('Start'));
    fireEvent.click(await screen.findByText('Connection lost. Try again'));
    expect(await screen.findByText('Save 2 photos')).toBeTruthy();
  });

  it('inside Instagram offers Safari instead of ZIP buttons that do nothing there', async () => {
    device(INSTAGRAM);
    render(<DownloadAllSheet slug="g" photos={photos} onClose={() => {}} />);
    expect(screen.getByText('Open in Safari').closest('a')!.getAttribute('href')).toMatch(/^x-safari-http/);
    expect(screen.queryByText('Part 1 of 2')).toBeNull();
  });

  it('in a real browser lists the ZIP parts; Android gets no Photos section', async () => {
    device(ANDROID);
    render(<DownloadAllSheet slug="g" photos={photos} onClose={() => {}} />);
    expect(await screen.findByText('Part 2 of 2')).toBeTruthy();
    expect(screen.queryByText('Save to Photos')).toBeNull();
    expect(screen.queryByText(/Open in/)).toBeNull();
  });
});

describe('saving one photo', () => {
  const clicked: string[] = [];
  beforeEach(() => {
    clicked.length = 0;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.getAttribute('href') || '');
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it('on an iPhone opens the share sheet, once, however often it is tapped', async () => {
    device(INSTAGRAM);
    render(<PhotoSaveBar />);
    await act(async () => {
      await Promise.all([savePhoto('g', photos[0]), savePhoto('g', photos[0])]);
    });
    expect(downloads).toEqual(['/gallery/g/download/1']);
    expect(share).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('asks for a second tap when the first one expired', async () => {
    device(SAFARI);
    render(<PhotoSaveBar />);
    share.mockImplementationOnce(() => Promise.reject(Object.assign(new Error(), { name: 'NotAllowedError' })));
    await act(async () => savePhoto('g', photos[0]));
    fireEvent.click(screen.getByText('Save to phone'));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(share).toHaveBeenCalledTimes(2);
    expect(downloads).toHaveLength(1);
  });

  it('elsewhere hands the file straight to the browser', async () => {
    device(ANDROID);
    render(<PhotoSaveBar />);
    await act(async () => savePhoto('g', photos[0]));
    expect(clicked).toEqual([expect.stringContaining('/api/gallery/g/download/1')]);
    expect(downloads).toHaveLength(0);
    expect(screen.getByText('Download started')).toBeTruthy();
  });
});
