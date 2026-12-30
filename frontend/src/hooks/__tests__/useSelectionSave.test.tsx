import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../../config/api', () => ({ api: { get: vi.fn() } }));

import { useSelectionSave } from '../useSelectionSave';
import type { Photo } from '../../types';

const photos = [1, 2, 3].map((id) => ({ id, filename: `${id}.jpg`, size: 1 }) as Photo);

describe('useSelectionSave on an Android phone', () => {
  const onExit = vi.fn();
  const start = () => renderHook(() => useSelectionSave({ slug: 'g', selected: photos, onExit, onZip: async () => {} }));

  beforeEach(() => {
    vi.useFakeTimers();
    onExit.mockReset();
    HTMLAnchorElement.prototype.click = vi.fn();
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 16) Chrome/150 Mobile', configurable: true });
    window.matchMedia = (() => ({ matches: true })) as never;
  });
  afterEach(() => { vi.useRealTimers(); });

  it('leaves selection when the last photo has started', async () => {
    const { result } = start();
    act(() => { result.current.save(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('after Cancel says nothing more and does not touch the next selection', async () => {
    const { result } = start();
    act(() => { result.current.save(); });
    expect(result.current.phase.kind).toBe('working');
    act(() => result.current.stop());
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(result.current.phase.kind).toBe('idle');
    expect(onExit).not.toHaveBeenCalled();
  });
});
