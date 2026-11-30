// Sized thumbnails are cached by file name. A photo uploaded again under the
// same name must get a fresh tile, not the previous photo's.
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const sharp = require('sharp');

jest.mock('../../src/database/db', () => {
  const first = jest.fn().mockResolvedValue({ id: 1, slug: 'test' });
  const where = jest.fn(() => ({ first }));
  return { db: jest.fn(() => ({ where })) };
});

let mockStorage;
jest.mock('../../src/services/photoResolver', () => ({
  resolvePhotoFilePath: () => require('path').join(mockStorage, 'events/active/test/Photo_0001.jpg'),
}));

const solid = (w, h, rgb) =>
  sharp({ create: { width: w, height: h, channels: 3, background: rgb } }).jpeg().toBuffer();

describe('ensureThumbnailAtWidth', () => {
  let ensureThumbnailAtWidth;

  beforeEach(async () => {
    mockStorage = await fsp.mkdtemp(path.join(os.tmpdir(), 'tiers-'));
    process.env.STORAGE_PATH = mockStorage;
    await fsp.mkdir(path.join(mockStorage, 'events/active/test'), { recursive: true });
    jest.isolateModules(() => {
      ({ ensureThumbnailAtWidth } = require('../../src/services/imageProcessor'));
    });
  });

  afterEach(async () => {
    await fsp.rm(mockStorage, { recursive: true, force: true });
  });

  const original = () => path.join(mockStorage, 'events/active/test/Photo_0001.jpg');
  const tierShape = async (rel) => {
    const m = await sharp(path.join(mockStorage, rel)).metadata();
    return m.width > m.height ? 'landscape' : 'portrait';
  };

  it('reuses the cached tier while the photo is unchanged', async () => {
    await fsp.writeFile(original(), await solid(1200, 800, '#f00'));
    const first = await ensureThumbnailAtWidth({ id: 1, event_id: 1 }, 400);
    const before = (await fsp.stat(path.join(mockStorage, first))).mtimeMs;
    const second = await ensureThumbnailAtWidth({ id: 1, event_id: 1 }, 400);
    expect(second).toBe(first);
    expect((await fsp.stat(path.join(mockStorage, second))).mtimeMs).toBe(before);
  });

  it('rebuilds the tier when a new photo replaces one with the same name', async () => {
    await fsp.writeFile(original(), await solid(1200, 800, '#f00'));
    const rel = await ensureThumbnailAtWidth({ id: 1, event_id: 1 }, 400);
    expect(await tierShape(rel)).toBe('landscape');

    // Re-upload: a portrait photo lands under the same file name, later.
    await fsp.writeFile(original(), await solid(800, 1200, '#00f'));
    const later = new Date(Date.now() + 5000);
    await fsp.utimes(original(), later, later);

    const rebuilt = await ensureThumbnailAtWidth({ id: 2, event_id: 1 }, 400);
    expect(rebuilt).toBe(rel);
    expect(await tierShape(rebuilt)).toBe('portrait');
  });
});
