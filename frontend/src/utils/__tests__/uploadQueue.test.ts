import { describe, expect, it } from 'vitest';
import { BATCH_MAX_BYTES, makeBatches, runUploads } from '../uploadQueue';

const file = (name: string, size = 6_000_000) => {
  const f = new File(['x'], name, { type: 'image/jpeg' });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};
const folder = (n: number) => Array.from({ length: n }, (_, i) => file(`SRB_${i}.jpg`));
const now = { delay: () => 0 };
const ok = { errors: [], skipped: 0 };

describe('upload queue', () => {
  it('keeps batches small and loses no file', () => {
    const batches = makeBatches(folder(25));
    expect(batches.flat().map((f) => f.name)).toEqual(folder(25).map((f) => f.name));
    batches.forEach((b) => expect(b.reduce((s, f) => s + f.size, 0)).toBeLessThanOrEqual(BATCH_MAX_BYTES));
    expect(makeBatches([file('film.mov', 70_000_000)])).toHaveLength(1);
  });

  it('gets every photo through a connection that keeps dropping', async () => {
    const arrived: string[] = [];
    let n = 0;
    const { failed } = await runUploads(folder(40), async (batch) => {
      n += 1;
      if (n % 3 === 0) throw new Error('Network Error');
      arrived.push(...batch.map((f) => f.name));
      return ok;
    }, now);
    expect(failed).toEqual([]);
    expect(new Set(arrived).size).toBe(40);
  });

  it('isolates one bad file and sends its neighbours', async () => {
    const arrived: string[] = [];
    const { failed } = await runUploads(folder(12), async (batch) => {
      if (batch.some((f) => f.name === 'SRB_4.jpg')) throw new Error('cut off');
      arrived.push(...batch.map((f) => f.name));
      return ok;
    }, now);
    expect(failed.map((f) => f.file.name)).toEqual(['SRB_4.jpg']);
    expect(arrived).toHaveLength(11);
  });

  it('reports what the server refused, with its reason', async () => {
    const { failed, skipped } = await runUploads(folder(3), async () => ({
      errors: [{ filename: 'SRB_1.jpg', error: 'Invalid image file' }], skipped: 1,
    }), now);
    expect(failed.map((f) => [f.file.name, f.reason])).toEqual([['SRB_1.jpg', 'Invalid image file']]);
    expect(skipped).toBe(1);
  });

  it('stops at once when signed out', async () => {
    let calls = 0;
    const { failed } = await runUploads(folder(60), async () => {
      calls += 1;
      throw { response: { status: 401, data: { error: 'Session expired' } } };
    }, now);
    expect(calls).toBeLessThanOrEqual(3);
    expect(failed).toHaveLength(60);
    expect(failed[0].reason).toBe('Session expired');
  });

  it('progress ends at the full size', async () => {
    let last = 0;
    await runUploads(folder(7), async (batch, onBytes) => {
      onBytes(batch.reduce((s, f) => s + f.size, 0) + 500);
      return ok;
    }, { ...now, onProgress: (b) => { last = b; } });
    expect(last).toBe(7 * 6_000_000);
  });
});
