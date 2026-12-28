const chokidar = require('chokidar');
const path = require('path');
const fs = require('fs').promises;
const { db } = require('../database/db');
const { formatBoolean } = require('../utils/dbCompat');
const { generateThumbnail, generateVideoPlaceholder } = require('./imageProcessor');
const logger = require('../utils/logger');
const { isVideoMimeType } = require('../utils/fileSecurityUtils');
const mime = require('mime-types');

const getStoragePath = () => process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');
const WATCH_PATH = () => path.join(getStoragePath(), 'events/active');

function startFileWatcher() {
  const watcher = chokidar.watch(WATCH_PATH(), {
    ignored: /(^|[\/\\])\../, // ignore dotfiles
    persistent: true,
    awaitWriteFinish: {
      stabilityThreshold: 2000,
      pollInterval: 100
    }
  });

  watcher
    .on('add', async (filePath) => {
      try {
        await processNewPhoto(filePath);
      } catch (error) {
        logger.error('Error processing new photo:', error);
      }
    })
    .on('unlink', async (filePath) => {
      try {
        await removePhoto(filePath);
      } catch (error) {
        logger.error('Error removing photo:', error);
      }
    });

  logger.info('File watcher started');
}

async function processNewPhoto(filePath) {
  const relativePath = path.relative(WATCH_PATH(), filePath);
  const pathParts = relativePath.split(path.sep);
  
  if (pathParts.length < 2) return; // Not in correct folder structure
  
  const eventSlug = pathParts[0];
  const photoType = pathParts[1] === 'collages' ? 'collage' : 'individual';
  
  // Check if this is an image or video file
  const ext = path.extname(filePath).toLowerCase();
  const detectedMime = mime.lookup(filePath) || '';
  const isVideo = isVideoMimeType(detectedMime, filePath) || ['.mp4', '.mov', '.webm'].includes(ext);
  if (!isVideo && !['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) return;
  
  // Skip temporary upload files
  const filename = path.basename(filePath);
  if (filename.startsWith('temp_')) {
    logger.debug(`Skipping temporary upload file: ${filename}`);
    return;
  }
  
  // Find the event
  const event = await db('events').where({ slug: eventSlug, is_active: formatBoolean(true) }).first();
  if (!event) return;
  
  // Known already? Asked before any picture work: at every start the watcher
  // reports each existing file as new, and used to rebuild all their thumbnails.
  // By path first, because a file need not be called what the photo is called.
  const existingPhoto = await db('photos')
    .where({ event_id: event.id })
    .andWhere((q) => q.where({ path: relativePath }).orWhere({ filename }))
    .first();
  if (existingPhoto) {
    logger.debug(`Photo already exists: ${relativePath}`);
    return;
  }

  // Get file stats
  const stats = await fs.stat(filePath);
  
  // Generate thumbnail or placeholder
  let thumbnailPath = null;
  if (isVideo) {
    thumbnailPath = await generateVideoPlaceholder(filename);
  } else {
    thumbnailPath = await generateThumbnail(filePath);
  }
  
  // Calculate relative thumbnail path
  const relativeThumbPath = thumbnailPath; // thumbnailPath is already relative to storage root
  const mimeType = detectedMime || (isVideo ? 'video/mp4' : 'image/jpeg');
  
  await db('photos').insert({
    event_id: event.id,
    filename,
    original_filename: filename,
    path: relativePath,
    thumbnail_path: relativeThumbPath,
    type: isVideo ? 'video' : photoType,
    size_bytes: stats.size,
    mime_type: mimeType
  });

  logger.info(`Added new photo: ${relativePath}`);
}

// A file that vanishes does not take its photo's row along. Renaming or archiving
// a gallery moves all its files, and deleting the rows then would lose every like
// and category. The admin's own delete removes the row itself, and a photo whose
// file is gone can be put back by uploading it again.
async function removePhoto(filePath) {
  const relativePath = path.relative(WATCH_PATH(), filePath);
  const photo = await db('photos').where({ path: relativePath }).first();
  if (photo) logger.warn(`File of photo ${photo.id} is gone: ${relativePath}`);
}

module.exports = { startFileWatcher };
