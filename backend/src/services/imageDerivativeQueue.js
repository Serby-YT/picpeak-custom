const path = require('path');
const { db } = require('../database/db');
const logger = require('../utils/logger');
const { generateDerivatives, prebuildScreenSizes } = require('./imageProcessor');
const { isVideoMimeType } = require('./videoProcessor');
const { describeVideo } = require('./photoProcessor');
const watermarkGeneratorService = require('./watermarkGeneratorService');

// Two at a time. sharp already spreads a single resize across all four cores,
// so more workers buy no throughput and cost memory — and this box swaps.
//
// Two is also the point of this queue. The upload route used to fire a display
// image job per photo with no ceiling at all, so a batch of twenty-five could
// put twenty-five 32MP decodes in flight at once while the request was still
// thumbnailing them one by one.
const CONCURRENCY = 2;

const pending = [];
let active = 0;
let uploads = 0;

// While photos are arriving, one job at a time: the disk and the processor go to
// the upload first. Nobody is looking at the thumbnails yet.
const limit = () => (uploads > 0 ? 1 : CONCURRENCY);

/** Call when an upload request begins; call the returned function when it ends. */
function uploadStarted() {
  uploads += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    uploads -= 1;
    pump();
  };
}

/**
 * Queue a photo's derivative work (thumbnail, display copy, dimensions,
 * watermark) to run after the upload response has already gone out.
 *
 * Nothing here is on the critical path: until a job runs the photo simply has
 * no thumbnail_path, which the admin grid and the gallery both already render
 * as a placeholder. A failure is logged and dropped rather than retried —
 * thumbnails can be rebuilt from the admin at any time, and a poison file must
 * not be able to wedge the queue behind it.
 */
function enqueue(job) {
  pending.push(job);
  pump();
}

function pump() {
  while (active < limit() && pending.length > 0) {
    const job = pending.shift();
    active++;
    run(job)
      .catch((error) => {
        logger.error(`Derivative job crashed for photo ${job.photoId}: ${error.message}`);
      })
      .finally(() => {
        active--;
        pump();
      });
  }
}

async function run({ photoId, filePath, mimeType }) {
  if (!photoId) return;

  if (isVideoMimeType(mimeType)) {
    await runVideo({ photoId, filePath });
    return;
  }

  const { thumbnailPath, width, height } = await generateDerivatives(filePath);

  const update = {};
  if (thumbnailPath) update.thumbnail_path = thumbnailPath;
  if (width) update.width = width;
  if (height) update.height = height;

  if (Object.keys(update).length > 0) {
    await db('photos').where({ id: photoId }).update(update);
  }

  try {
    await watermarkGeneratorService.generateForPhoto(photoId);
  } catch (error) {
    logger.warn(`Watermark generation failed for photo ${photoId}: ${error.message}`);
  }

  // Last, so the main thumbnail and display copy are never held up by it.
  try {
    const photo = await db('photos').where({ id: photoId }).first();
    if (photo) await prebuildScreenSizes(photo);
  } catch (error) {
    logger.warn(`Pre-building screen sizes failed for photo ${photoId}: ${error.message}`);
  }
}

async function runVideo({ photoId, filePath }) {
  // Poster, details and the hover clip, the same as for films sent in pieces
  const update = await describeVideo(filePath, path.basename(filePath));
  await db('photos').where({ id: photoId }).update(update);
}

function stats() {
  return { pending: pending.length, active };
}

module.exports = { enqueue, stats, uploadStarted };
