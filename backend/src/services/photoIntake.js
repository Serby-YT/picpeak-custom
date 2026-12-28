const path = require('path');
const fs = require('fs').promises;
const { db } = require('../database/db');
const { resolvePhotoFilePath } = require('./photoResolver');
const logger = require('../utils/logger');

/**
 * The one place that decides what happens to an uploaded photo.
 *
 * Photos used to be renamed <Event>_individual_<number of photos + 1>. The
 * upload page sends three batches side by side, so batches counted the same
 * number, picked the same names and overwrote each other's files: 204 photos
 * were lost that way before 2026-12-28. Now a photo keeps its own name, names
 * are handed out one at a time per gallery, and a file that belongs to another
 * photo is never written over.
 */

// Uploads live in their own folder, with the names they came with. The folder
// name also tells imageProcessor to put the gallery into the names of the
// pictures it derives (see derivativeKey): SRB_0001.jpg exists in many galleries.
const ORIGINALS_DIR = 'originals';
const MAX_NAME_BYTES = 180;

const getStoragePath = () => process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');

/** The name as the photographer sees it, minus what a file system cannot hold. */
function cleanOriginalName(name) {
  const base = String(name || '').replace(/\\/g, '/').split('/').pop()
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+/, '')
    .trim();
  const ext = path.extname(base);
  let stem = path.basename(base, ext) || 'photo';
  while (Buffer.byteLength(stem + ext) > MAX_NAME_BYTES && stem.length > 1) stem = stem.slice(0, -1);
  return stem + ext;
}

// Names stored before 2026-12-28 had their UTF-8 read as Latin-1 ("NuntÄ")
const repairEncoding = (name) => {
  // eslint-disable-next-line no-control-regex
  if (!/^[\x00-\xff]*$/.test(name)) return name;
  const text = Buffer.from(name, 'latin1').toString('utf8');
  return text.includes('\ufffd') ? name : text;
};

const nameKeys = (name) => {
  const clean = cleanOriginalName(name);
  return new Set([clean, cleanOriginalName(repairEncoding(String(name || '')))]);
};

/** Is the file on disk really this photo? Another photo's bytes have another size. */
async function isHealthy(event, photo) {
  if (photo.source_origin && photo.source_origin !== 'managed') return true;
  try {
    const stat = await fs.stat(resolvePhotoFilePath(event, photo));
    return stat.isFile() && stat.size === Number(photo.size_bytes);
  } catch (_) {
    return false;
  }
}

/** Rows of a gallery by original name, for matching many files against them. */
function indexByName(rows) {
  const index = new Map();
  rows.forEach((row) => {
    nameKeys(row.original_filename || row.filename).forEach((key) => {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    });
  });
  return index;
}

/**
 * Compare one file with the gallery:
 *   new        nothing by that name
 *   present    already there, intact
 *   damaged    this very photo is known, but its file is missing or was overwritten
 *   different  same name, but not the same file (edited again, or another camera)
 */
async function matchUpload(event, index, { name, size }) {
  const candidates = index.get(cleanOriginalName(name)) || [];
  if (candidates.length === 0) return { status: 'new' };

  const sameSize = candidates.filter((row) => Number(row.size_bytes) === Number(size));
  for (const row of sameSize) {
    if (await isHealthy(event, row)) return { status: 'present', row };
  }
  if (sameSize.length > 0) return { status: 'damaged', row: sameSize[0] };
  // Not the same file, so never put in a photo's place unasked, even a damaged
  // one's: it may come from another camera. If asked to replace, a damaged one first.
  for (const row of candidates) {
    if (!(await isHealthy(event, row))) return { status: 'different', row };
  }
  return { status: 'different', row: candidates[0] };
}

const ROW_COLUMNS = ['id', 'filename', 'original_filename', 'size_bytes', 'path', 'source_origin', 'external_relpath'];
const galleryRows = (conn, eventId) => conn('photos').where({ event_id: eventId }).select(ROW_COLUMNS).orderBy('id');

/** What the upload page asks before sending anything. files: [{ name, size }] */
async function checkExisting(event, files) {
  const index = indexByName(await galleryRows(db, event.id));
  const statuses = [];
  for (const file of files) {
    statuses.push((await matchUpload(event, index, file)).status);
  }
  return statuses;
}

/** SRB_0001.jpg, or SRB_0001 (2).jpg when another photo here has that name. */
function freeName(name, rows, ownId) {
  // Compared without case: a ZIP holding a.jpg and A.JPG loses one on a Mac
  const taken = new Set(rows.filter((r) => r.id !== ownId).map((r) => String(r.filename).toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let n = 2;
  while (taken.has(`${stem} (${n})${ext}`.toLowerCase())) n += 1;
  return `${stem} (${n})${ext}`;
}

async function moveFile(from, to) {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    // Guest uploads arrive on another file system. Copy beside the target first,
    // so a half-copied file never carries the final name.
    const partial = `${path.dirname(to)}/.${Date.now()}-${process.pid}.part`;
    try {
      await fs.copyFile(from, partial);
      await fs.rename(partial, to);
    } catch (copyError) {
      await fs.unlink(partial).catch(() => {});
      throw copyError;
    }
    await fs.unlink(from).catch(() => {});
  }
}

const isPostgres = () => ['pg', 'postgres', 'postgresql'].includes(db.client?.config?.client);

/**
 * Put one uploaded file into a gallery.
 *
 * @param {object} event        events row
 * @param {object} file         { tempPath, name, mimeType }
 * @param {object} options
 *   fields      extra columns for a new row (type, category_id, uploaded_by, media_type...)
 *   refreshed   columns that describe the file itself, written on new and existing rows alike
 *   onConflict  'add' | 'skip' | 'replace' for a different file with a known name
 * @returns {{ status: 'added'|'restored'|'replaced'|'skipped', id, filename, filePath, siblings }}
 *   siblings: photos that shared the old file; their derived pictures may show the wrong photo
 */
async function storeUpload(event, file, { fields = {}, refreshed = {}, onConflict = 'add' } = {}) {
  const name = cleanOriginalName(file.name);
  const { size } = await fs.stat(file.tempPath);
  if (size === 0) throw new Error('File is empty - upload may have been interrupted');

  const eventDir = path.join(getStoragePath(), 'events/active', event.slug);
  await fs.mkdir(path.join(eventDir, ORIGINALS_DIR), { recursive: true });

  return db.transaction(async (trx) => {
    // One photo at a time per gallery, across all requests: this is what stops
    // two uploads from choosing the same name
    if (isPostgres()) await trx.raw('select pg_advisory_xact_lock(?, ?)', [20261228, event.id]);

    const rows = await galleryRows(trx, event.id);
    const match = await matchUpload(event, indexByName(rows), { name, size });

    if (match.status === 'present' || (match.status === 'different' && onConflict === 'skip')) {
      return { status: 'skipped', id: match.row.id, filename: match.row.filename, siblings: [] };
    }

    const target = match.status === 'damaged' || (match.status === 'different' && onConflict === 'replace')
      ? match.row : null;
    const filename = freeName(name, rows, target?.id);
    const filePath = path.join(eventDir, ORIGINALS_DIR, filename);
    const relativePath = path.join(event.slug, ORIGINALS_DIR, filename);

    // Belt and braces: names are free, so nobody should be here already
    if (rows.some((row) => row.id !== target?.id && row.path === relativePath)) {
      throw new Error(`Refusing to write over ${filename}, it belongs to another photo`);
    }

    const columns = { ...refreshed, filename, original_filename: name, path: relativePath, size_bytes: size };

    if (!target) {
      const inserted = await trx('photos')
        .insert({ event_id: event.id, thumbnail_path: null, ...fields, ...columns })
        .returning('id');
      const id = inserted[0]?.id ?? inserted[0];
      await moveFile(file.tempPath, filePath);
      return { status: 'added', id, filename, filePath, siblings: [] };
    }

    // The row stays, and with it the photo's likes, category and place in the gallery
    await trx('photos').where({ id: target.id }).update({
      ...columns, thumbnail_path: null, hero_path: null, preview_path: null, watermark_path: null
    });
    await moveFile(file.tempPath, filePath);

    const siblings = rows.filter((row) => row.id !== target.id && row.path === target.path);
    return {
      status: match.status === 'damaged' ? 'restored' : 'replaced',
      id: target.id,
      filename,
      filePath,
      siblings,
      // Nobody uses the old file any more; removed only once the change is saved
      obsolete: siblings.length === 0 && target.path !== relativePath && (target.source_origin || 'managed') === 'managed'
        ? resolvePhotoFilePath(event, target) : null
    };
  }).then(async (result) => {
    if (result.obsolete) {
      await fs.unlink(result.obsolete).catch((error) => {
        if (error.code !== 'ENOENT') logger.warn(`Could not remove replaced file: ${error.message}`);
      });
    }
    delete result.obsolete;
    return result;
  });
}

/** Of these photos, the ones whose file no other photo still needs. */
async function filesSafeToDelete(photos) {
  if (photos.length === 0) return new Set();
  const ids = new Set(photos.map((p) => p.id));
  const users = await db('photos')
    .where({ event_id: photos[0].event_id })
    .whereIn('path', photos.map((p) => p.path))
    .select('id', 'path');
  const stillUsed = new Set(users.filter((u) => !ids.has(u.id)).map((u) => u.path));
  return new Set(photos.filter((p) => !stillUsed.has(p.path)).map((p) => p.id));
}

module.exports = {
  ORIGINALS_DIR,
  cleanOriginalName,
  checkExisting,
  storeUpload,
  filesSafeToDelete
};
