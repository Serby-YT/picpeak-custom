const path = require('path');
const fs = require('fs').promises;
const { db } = require('../database/db');
const { derivativeKey, extractCaptureDate, generateDerivatives } = require('./imageProcessor');
const { storeUpload } = require('./photoIntake');
const { processUploadedVideo, generateHoverPreview, isVideoMimeType } = require('./videoProcessor');

// Get storage path from environment or default
const getStoragePath = () => process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');

function normalizeFiles(files) {
  // Handle null, undefined, or falsy values
  if (!files) {
    console.log('[normalizeFiles] No files provided');
    return [];
  }

  // Handle arrays
  if (Array.isArray(files)) {
    const validFiles = files.filter(Boolean);
    console.log(`[normalizeFiles] Normalized ${validFiles.length} files from array`);
    return validFiles;
  }

  // Handle iterable objects (some multer configurations)
  try {
    if (typeof files === 'object' && typeof files[Symbol.iterator] === 'function') {
      const validFiles = Array.from(files).filter(Boolean);
      console.log(`[normalizeFiles] Normalized ${validFiles.length} files from iterable`);
      return validFiles;
    }
  } catch (err) {
    console.warn('[normalizeFiles] Failed to iterate files object:', err.message);
  }

  // Handle plain objects (multer fieldname mapping)
  if (typeof files === 'object') {
    try {
      const validFiles = Object.values(files)
        .flatMap((value) => (Array.isArray(value) ? value : [value]))
        .filter(Boolean);
      console.log(`[normalizeFiles] Normalized ${validFiles.length} files from object`);
      return validFiles;
    } catch (err) {
      console.warn('[normalizeFiles] Failed to process files object:', err.message);
      return [];
    }
  }

  // Unexpected type
  console.warn('[normalizeFiles] Unexpected files type:', typeof files);
  return [];
}

/** Poster frame, hover clip and details of a film. Throws when it is not a playable video. */
async function describeVideo(filePath, name) {
  const thumbnailDir = path.join(getStoragePath(), 'thumbnails');
  await fs.mkdir(thumbnailDir, { recursive: true });
  // Extension kept: IMG_1.jpg and IMG_1.mov (a Live Photo) sit side by side
  const key = derivativeKey(filePath);
  const posterPath = path.join(thumbnailDir, `thumb_${key}.jpg`);
  const { metadata } = await processUploadedVideo(filePath, posterPath);

  const update = { thumbnail_path: path.relative(getStoragePath(), posterPath) };
  if (metadata) {
    update.duration = metadata.duration;
    update.video_codec = metadata.videoCodec;
    update.audio_codec = metadata.audioCodec;
    update.width = metadata.width;
    update.height = metadata.height;
  }

  // Best-effort: a video without a hover clip simply shows its static
  // thumbnail, so a failure here must not fail the upload.
  try {
    const clipPath = path.join(thumbnailDir, `preview_${key}.mp4`);
    await generateHoverPreview(filePath, clipPath);
    update.preview_path = path.relative(getStoragePath(), clipPath);
  } catch (previewError) {
    console.warn(`Could not generate hover preview for ${name}:`, previewError.message);
  }
  return update;
}

async function describeImage(filePath) {
  const { thumbnailPath, width, height } = await generateDerivatives(filePath);
  if (!width) throw new Error('Not a readable image');
  return { thumbnail_path: thumbnailPath, width, height };
}

/**
 * Store files that arrived one by one (big videos in pieces, guests' photos)
 * and build their pictures before answering. A file that fails is left out;
 * the others still go in.
 */
async function processUploadedPhotos(files, eventId, uploadedBy = 'admin', categoryId = null, onConflict = 'add') {
  const uploadedPhotos = [];
  const fileList = normalizeFiles(files);
  if (fileList.length === 0) return uploadedPhotos;

  const event = await db('events').where({ id: eventId }).first();
  if (!event) throw new Error('Event not found');

  const photoType = categoryId === 'collage' ? 'collage' : 'individual';
  const numericCategory = Number.parseInt(categoryId, 10);

  for (const file of fileList) {
    const tempPath = file.path || file.filepath || file.tempFilePath;
    let stored = null;
    try {
      if (!tempPath) throw new Error('Uploaded file is missing a temporary path');
      const isVideo = isVideoMimeType(file.mimetype);
      const capturedAt = isVideo ? null : await extractCaptureDate(tempPath).catch(() => null);

      stored = await storeUpload(event, { tempPath, name: file.originalname }, {
        onConflict,
        fields: {
          type: photoType,
          category_id: Number.isNaN(numericCategory) ? null : numericCategory,
          uploaded_by: uploadedBy,
          source_origin: 'managed'
        },
        refreshed: { captured_at: capturedAt, media_type: isVideo ? 'video' : 'image', mime_type: file.mimetype }
      });

      if (stored.status !== 'skipped') {
        const update = isVideo
          ? await describeVideo(stored.filePath, file.originalname)
          : await describeImage(stored.filePath);
        await db('photos').where({ id: stored.id }).update(update);
      }

      uploadedPhotos.push({
        id: stored.id, filename: stored.filename, size: file.size, type: photoType, status: stored.status
      });
    } catch (error) {
      console.error(`Error processing file ${file.originalname}:`, error);
      // Not a photo or film after all: a new one does not stay in the gallery
      if (stored?.status === 'added') {
        await db('photos').where({ id: stored.id }).delete();
        await fs.unlink(stored.filePath).catch(() => {});
      }
    } finally {
      if (tempPath) await fs.unlink(tempPath).catch(() => {});
    }
  }

  return uploadedPhotos;
}

module.exports = {
  describeVideo,
  processUploadedPhotos
};
