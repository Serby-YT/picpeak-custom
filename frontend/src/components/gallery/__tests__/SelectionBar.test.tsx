import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const get = vi.hoisted(() => vi.fn());
vi.mock('../../../config/api', () => ({ api: { get } }));

import i18n from '../../../i18n/config';
import { SelectionBar } from '../SelectionBar';
import type { Photo } from '../../../types';

const pick = (...ids: number[]) => ids.map((id) => ({ id, filename: `${id}.jpg`, size: 1 }) as Photo);

describe('SelectionBar on an iPhone', () => {
  let share: ReturnType<typeof vi.fn>;
  let arrive: () => void;
  const onExit = vi.fn();
  const bar = (selected: Photo[]) => <SelectionBar slug="g" selected={selected} onExit={onExit} onZip={async () => {}} />;

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    onExit.mockReset();
    share = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'userAgent', { value: 'iPhone Version/27', configurable: true });
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    window.matchMedia = (() => ({ matches: true })) as never;
    const gate = new Promise<void>((resolve) => { arrive = resolve; });
    get.mockImplementation(async () => {
      await gate;
      return { data: new Blob(['x'], { type: 'image/jpeg' }) };
    });
  });

  it('opens the share sheet from the first tap when the photos arrive in time', async () => {
    render(bar(pick(1, 2)));
    fireEvent.click(screen.getByText('Download (2)'));
    await act(async () => arrive());
    expect(share).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalled();
  });

  it('does not share an old batch when another photo was picked meanwhile', async () => {
    const view = render(bar(pick(1, 2)));
    fireEvent.click(screen.getByText('Download (2)'));
    view.rerender(bar(pick(1, 2, 3)));
    await act(async () => arrive());
    expect(share).not.toHaveBeenCalled();
    expect(screen.getByText('Download (3)')).toBeTruthy();
  });

  it('shares nothing after leaving selection', async () => {
    const view = render(bar(pick(1, 2)));
    fireEvent.click(screen.getByText('Download (2)'));
    view.unmount();
    await act(async () => arrive());
    expect(share).not.toHaveBeenCalled();
  });
});
