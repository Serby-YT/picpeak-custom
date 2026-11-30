import { describe, it, expect, vi } from 'vitest';

vi.mock('../../config/api', () => ({ api: { get: vi.fn() } }));

import { pickSaveMethod, SHARE_LIMIT, FILES_LIMIT } from '../saveSelected';
import type { Photo } from '../../types';

const photos = (n: number, extra: Partial<Photo> = {}) =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1, filename: `p${i}.jpg`, ...extra }) as Photo);

const iphone = { touch: true, ios: true, shareFiles: true };
const android = { touch: true, ios: false, shareFiles: true };
const laptop = { touch: false, ios: false, shareFiles: false };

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
