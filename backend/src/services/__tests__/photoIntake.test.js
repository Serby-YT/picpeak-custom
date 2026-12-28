const fs = require('fs');
const os = require('os');
const path = require('path');

// A real database, so the matching and the names are tested as they run
jest.mock('../../database/db', () => ({
  db: require('knex')({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true, pool: { min: 1, max: 1 } })
}));

const { db } = require('../../database/db');
const { checkExisting, cleanOriginalName, filesSafeToDelete, storeUpload } = require('../photoIntake');

const event = { id: 1, slug: 'cristi' };
let root;

const disk = (rel) => path.join(root, 'events/active', rel);
const read = (row) => fs.readFileSync(disk(row.path), 'utf8');
const rows = () => db('photos').where({ event_id: 1 }).orderBy('id');
let temp = 0;
const upload = (name, content, options) => {
  const tempPath = path.join(root, `temp${temp += 1}`);
  fs.writeFileSync(tempPath, content);
  return storeUpload(event, { tempPath, name }, options);
};

beforeAll(async () => {
  await db.schema.createTable('photos', (t) => {
    t.increments('id');
    t.integer('event_id'); t.string('filename'); t.string('original_filename'); t.string('path');
    t.integer('size_bytes'); t.string('source_origin'); t.string('external_relpath'); t.string('thumbnail_path');
    t.string('hero_path'); t.string('preview_path'); t.string('watermark_path'); t.string('type');
    t.integer('category_id'); t.integer('like_count').defaultTo(0);
  });
});
beforeEach(async () => {
  await db('photos').delete();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'intake-'));
  process.env.STORAGE_PATH = root;
  fs.mkdirSync(disk('cristi'), { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => db.destroy());

// The state the old numbering left behind: two photos, one file
const collision = async () => {
  fs.writeFileSync(disk('cristi/Cristi_0001.jpg'), 'second photo!');
  await db('photos').insert([
    { event_id: 1, filename: 'Cristi_0001.jpg', original_filename: 'SRB_1.jpg', path: 'cristi/Cristi_0001.jpg', size_bytes: 5, like_count: 3, category_id: 9 },
    { event_id: 1, filename: 'Cristi_0001.jpg', original_filename: 'SRB_2.jpg', path: 'cristi/Cristi_0001.jpg', size_bytes: 13 }
  ]);
};

describe('photoIntake', () => {
  it('keeps the name a photo came with', async () => {
    for (const name of ['SRB_0026.jpg', 'B&W1.jpg', 'Nuntă Ștefan (final).jpg', 'a.b.c.JPG']) {
      const result = await upload(name, name);
      expect(result).toMatchObject({ status: 'added', filename: name });
    }
    for (const row of await rows()) {
      expect(row.path).toBe(`cristi/originals/${row.filename}`);
      expect(read(row)).toBe(row.filename);
    }
  });

  it('never lets a name leave the gallery folder', () => {
    expect(cleanOriginalName('../../etc/passwd')).toBe('passwd');
    expect(cleanOriginalName('C:\\pics\\x.jpg')).toBe('x.jpg');
    expect(cleanOriginalName('..')).toBe('photo');
    expect(cleanOriginalName('.hidden.jpg')).toBe('hidden.jpg');
    expect(Buffer.byteLength(cleanOriginalName(`${'ș'.repeat(300)}.jpg`))).toBeLessThanOrEqual(180);
  });

  it('skips a photo that is already there', async () => {
    await upload('SRB_1.jpg', 'first');
    expect(await upload('SRB_1.jpg', 'first')).toMatchObject({ status: 'skipped' });
    expect(await rows()).toHaveLength(1);
  });

  it('gives simultaneous uploads their own files', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => upload(`SRB_${i}.jpg`, `photo ${i}`)));
    expect(results.every((r) => r.status === 'added')).toBe(true);
    const all = await rows();
    expect(new Set(all.map((r) => r.path)).size).toBe(12);
    all.forEach((r) => expect(read(r)).toBe(`photo ${r.filename.match(/\d+/)[0]}`));
  });

  it('puts an overwritten photo back in its own place and leaves the other alone', async () => {
    await collision();
    expect(await checkExisting(event, [
      { name: 'SRB_1.jpg', size: 5 }, { name: 'SRB_2.jpg', size: 13 }, { name: 'SRB_3.jpg', size: 7 }
    ])).toEqual(['damaged', 'present', 'new']);

    const result = await upload('SRB_1.jpg', 'first');
    expect(result.status).toBe('restored');
    expect(result.siblings.map((s) => s.original_filename)).toEqual(['SRB_2.jpg']);

    const [one, two] = await rows();
    expect(read(one)).toBe('first');
    expect(read(two)).toBe('second photo!');
    expect(one).toMatchObject({ filename: 'SRB_1.jpg', like_count: 3, category_id: 9 });
    expect(await checkExisting(event, [{ name: 'SRB_1.jpg', size: 5 }])).toEqual(['present']);
  });

  it('does not hand a damaged photo\'s place to another picture unasked', async () => {
    await collision();
    expect(await checkExisting(event, [{ name: 'SRB_1.jpg', size: 99 }])).toEqual(['different']);
    await upload('SRB_1.jpg', 'another camera');
    const all = await rows();
    expect(all).toHaveLength(3);
    expect(all[0]).toMatchObject({ size_bytes: 5, like_count: 3 });
    expect((await upload('SRB_1.jpg', 'newer edit', { onConflict: 'replace' })).id).toBe(all[0].id);
  });

  it('does not delete a file another photo still shows', async () => {
    await collision();
    const [one, two] = await rows();
    expect([...await filesSafeToDelete([one])]).toEqual([]);
    expect((await filesSafeToDelete([one, two])).size).toBe(2);
  });

  describe('a different file with a known name', () => {
    beforeEach(() => upload('SRB_1.jpg', 'first'));

    it('is reported', async () => {
      expect(await checkExisting(event, [{ name: 'SRB_1.jpg', size: 99 }])).toEqual(['different']);
    });

    it('can be added beside the first', async () => {
      expect((await upload('SRB_1.jpg', 'other camera', { onConflict: 'add' })).filename).toBe('SRB_1 (2).jpg');
      expect((await upload('srb_1.JPG', 'third', { onConflict: 'add' })).filename).toBe('srb_1 (2).JPG'.replace('(2)', '(3)'));
      expect((await rows()).map(read)).toEqual(['first', 'other camera', 'third']);
    });

    it('can replace it', async () => {
      expect((await upload('SRB_1.jpg', 'new edit', { onConflict: 'replace' })).status).toBe('replaced');
      const all = await rows();
      expect(all).toHaveLength(1);
      expect(read(all[0])).toBe('new edit');
      expect(all[0].size_bytes).toBe(8);
    });

    it('can be left out', async () => {
      expect((await upload('SRB_1.jpg', 'new edit', { onConflict: 'skip' })).status).toBe('skipped');
      expect(read((await rows())[0])).toBe('first');
    });
  });

  it('replacing an old-style file removes it, so the folder watcher cannot bring it back', async () => {
    fs.writeFileSync(disk('cristi/Cristi_0001.jpg'), 'first');
    await db('photos').insert({ event_id: 1, filename: 'Cristi_0001.jpg', original_filename: 'SRB_1.jpg', path: 'cristi/Cristi_0001.jpg', size_bytes: 5 });
    await upload('SRB_1.jpg', 'new edit', { onConflict: 'replace' });
    expect(fs.existsSync(disk('cristi/Cristi_0001.jpg'))).toBe(false);
  });

  it('leaves no trace when the file cannot be stored', async () => {
    await expect(storeUpload(event, { tempPath: path.join(root, 'gone'), name: 'x.jpg' })).rejects.toThrow();
    await expect(upload('empty.jpg', '')).rejects.toThrow(/empty/i);
    expect(await rows()).toHaveLength(0);
  });

  it('recognises names stored garbled before 2026-12-28', async () => {
    const garbled = Buffer.from('Nuntă.jpg', 'utf8').toString('latin1');
    fs.writeFileSync(disk('cristi/a.jpg'), 'first');
    await db('photos').insert({ event_id: 1, filename: 'a.jpg', original_filename: garbled, path: 'cristi/a.jpg', size_bytes: 5 });
    expect(await checkExisting(event, [{ name: 'Nuntă.jpg'.normalize('NFD'), size: 5 }])).toEqual(['present']);
  });
});
