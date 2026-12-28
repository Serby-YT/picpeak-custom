const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const { db, logActivity } = require('../database/db');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { createUploadTicket, uploadAuth } = require('../middleware/uploadTicket');
const { ensureThumbnail, extractCaptureDate } = require('../services/imageProcessor');
const { isVideoMimeType } = require('../services/videoProcessor');
const { checkExisting, filesSafeToDelete, storeUpload } = require('../services/photoIntake');
const { escapeLikePattern } = require('../utils/sqlSecurity');
const { validateUploadedFiles } = require('../middleware/uploadValidation');
const { getMaxFilesPerUpload, getAllowedMimeTypes } = require('../services/uploadSettings');
const { processUploadedPhotos } = require('../services/photoProcessor');
const chunkedUpload = require('../services/chunkedUploadService');
const watermarkGeneratorService = require('../services/watermarkGeneratorService');
const imageDerivativeQueue = require('../services/imageDerivativeQueue');
const { resolvePhotoFilePath } = require('../services/photoResolver');
const router = express.Router();

// Get storage path from environment or default
const getStoragePath = () => process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');

// Configure multer for file uploads
// IMPORTANT: Using synchronous functions to prevent file corruption
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    // One folder per request: a folder per file left all but the last behind
    if (!req.tempUploadPath) {
      req.tempUploadPath = path.join(getStoragePath(), 'temp', `upload_${Date.now()}_${Math.random().toString(36).substring(7)}`);
      require('fs').mkdirSync(req.tempUploadPath, { recursive: true });
    }
    const tempPath = req.tempUploadPath;

    cb(null, tempPath);
  },
  filename: (req, file, cb) => {
    // Use a simple temporary filename
    const tempName = `temp_${Date.now()}_${Math.round(Math.random() * 1E9)}${path.extname(file.originalname)}`;
    cb(null, tempName);
  }
});

const { validateFileType, createFileUploadValidator } = require('../utils/fileSecurityUtils');

// Create a multer instance that uses dynamically resolved allowed MIME types.
// The allowed types are fetched from the database once per request (before multer
// processes files) and attached to req.allowedMimeTypes so that the fileFilter
// callback can read them synchronously.
const upload = multer({
  storage: storage,
  defParamCharset: 'utf8', // file names arrive as UTF-8; the default garbles ă, ș, ț
  limits: {
    fileSize: 10 * 1024 * 1024 * 1024, // 10GB limit per file to support large videos
    files: 2000, // Hard safety ceiling; actual limit enforced dynamically
    fieldSize: 10 * 1024 * 1024, // 10MB for non-file fields
    parts: 10000,
    headerPairs: 2000
  },
  fileFilter: (req, file, cb) => {
    // req.allowedMimeTypes is populated by the middleware that runs before multer
    const allowedMimeTypes = req.allowedMimeTypes || ['image/jpeg', 'image/png', 'image/webp'];

    if (validateFileType(file.originalname, file.mimetype, allowedMimeTypes)) {
      return cb(null, true);
    } else {
      cb(new Error('Invalid file type. Check allowed file types in system settings.'));
    }
  },
  abortOnLimit: true
});

// Middleware to resolve allowed MIME types from settings before multer runs
const resolveAllowedTypes = async (req, res, next) => {
  try {
    req.allowedMimeTypes = await getAllowedMimeTypes();
  } catch (error) {
    console.error('Failed to resolve allowed MIME types:', error);
    req.allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
  }
  next();
};

// Dynamic content validator middleware that reads allowed types from req
const validateUploadContent = async (req, res, next) => {
  const allowedTypes = req.allowedMimeTypes || ['image/jpeg', 'image/png', 'image/webp'];
  const validator = createFileUploadValidator({
    allowedTypes,
    maxFileSize: 10 * 1024 * 1024 * 1024, // 10GB to support large videos
    validateContent: true
  });
  return validator(req, res, next);
};

// Request timeout middleware for uploads
const uploadTimeout = (timeout = 300000) => { // 5 minutes default
  return (req, res, next) => {
    // Set timeout for the request
    req.setTimeout(timeout, () => {
      console.error('Upload request timed out');
      if (!res.headersSent) {
        res.status(408).json({ error: 'Upload request timed out' });
      }
    });
    
    // Set response timeout as well
    res.setTimeout(timeout, () => {
      console.error('Upload response timed out');
    });
    
    next();
  };
};

// Thumbnails wait their turn while photos are still coming in
const whileUploading = (req, res, next) => {
  const done = imageDerivativeQueue.uploadStarted();
  res.on('close', done);
  if (res.closed) done(); // left while the login was being checked
  next();
};

// Where to send photos when the browser is near the server: its private address,
// without the detour over the internet. The page tries it and falls back by itself.
router.post('/:eventId/upload-ticket', adminAuth, requirePermission('photos.upload'), (req, res) => {
  const url = process.env.DIRECT_UPLOAD_URL;
  if (!url) return res.json({ url: null });
  res.json({ url: url.replace(/\/+$/, ''), ticket: createUploadTicket(req.admin.id, req.params.eventId) });
});

// Upload photos for an event
// Max file count is configurable via general settings
router.post('/:eventId/upload', uploadAuth, requirePermission('photos.upload'), whileUploading, uploadTimeout(600000), resolveAllowedTypes, async (req, res, next) => { // 10 minute timeout
  let maxFilesPerUpload;
  try {
    maxFilesPerUpload = await getMaxFilesPerUpload();
  } catch (error) {
    console.error('Failed to resolve max files per upload:', error);
    return res.status(500).json({ error: 'Unable to determine upload limits' });
  }

  upload.array('photos', maxFilesPerUpload)(req, res, (err) => {
    if (err) {
      console.error('Multer error:', err);
      if (req.tempUploadPath) {
        fs.rm(req.tempUploadPath, { recursive: true, force: true }).catch(() => {});
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'File too large. Maximum size is 10GB per file.' });
        }
        if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
          return res.status(400).json({ error: `Too many files. Maximum ${maxFilesPerUpload} files per upload.` });
        }
        return res.status(400).json({ error: `Upload error: ${err.message}` });
      }
      return res.status(400).json({ error: err.message || 'Upload failed' });
    }
    next();
  });
}, validateUploadContent, validateUploadedFiles, async (req, res) => {
  try {
    const { eventId } = req.params;
    const { category_id } = req.body;
    
    console.log('Upload request received for event:', eventId);
    console.log('Body:', req.body);
    console.log('Files:', req.files ? req.files.length : 'none');
    console.log('File details:', req.files?.map(f => ({ name: f.originalname, size: f.size, mimetype: f.mimetype })));
    console.log('Category ID received:', category_id);
    
    // Verify event exists and admin has access
    const event = await db('events').where({ id: eventId }).first();
    if (!event) {
      console.error('Event not found:', eventId);
      // Clean up temp files
      if (req.tempUploadPath) {
        try {
          await fs.rm(req.tempUploadPath, { recursive: true, force: true });
        } catch (e) {
          console.error('Failed to clean up temp path:', e);
        }
      }
      return res.status(404).json({ error: 'Event not found' });
    }
    
    if (!req.files || req.files.length === 0) {
      console.error('No files in request. req.files:', req.files);
      console.error('Request body keys:', Object.keys(req.body));
      // Clean up temp files
      if (req.tempUploadPath) {
        try {
          await fs.rm(req.tempUploadPath, { recursive: true, force: true });
        } catch (e) {
          console.error('Failed to clean up temp path:', e);
        }
      }
      return res.status(400).json({ error: 'No files uploaded' });
    }
    
    // Parse category_id to number if provided (handle string values like 'individual', 'collage')
    const rawParsed = category_id ? parseInt(category_id, 10) : NaN;
    const parsedCategoryId = !isNaN(rawParsed) ? rawParsed : null;

    // Determine photo type
    let photoType = 'individual'; // default

    // Look up the actual category from database if provided
    if (parsedCategoryId && !isNaN(parsedCategoryId)) {
      const category = await db('photo_categories').where({ id: parsedCategoryId }).first();
      if (category) {
        // Use category slug for type determination
        if (category.slug === 'collage' || category.slug === 'collages') {
          photoType = 'collage';
        }
      }
    } else if (category_id === 'collage') {
      // For backwards compatibility, accept string values
      photoType = 'collage';
    }
    
    // A different file under a known name: the upload page asked what to do
    const onConflict = ['skip', 'replace'].includes(req.body.on_conflict) ? req.body.on_conflict : 'add';

    const uploadedPhotos = [];
    const skippedPhotos = [];
    const errors = [];
    const rebuild = new Map();

    for (const file of req.files) {
      try {
        // Extract capture date from EXIF metadata
        const capturedAt = await extractCaptureDate(file.path).catch(() => null);
        const result = await storeUpload(
          event,
          { tempPath: file.path, name: file.originalname },
          {
            onConflict,
            fields: { type: photoType, category_id: parsedCategoryId },
            refreshed: {
              captured_at: capturedAt,
              media_type: isVideoMimeType(file.mimetype) ? 'video' : 'image',
              mime_type: file.mimetype
            }
          }
        );

        const summary = { id: result.id, filename: result.filename, original: file.originalname, status: result.status };
        if (result.status === 'skipped') {
          skippedPhotos.push(summary);
          continue;
        }
        uploadedPhotos.push({ ...summary, size: file.size, category_id: parsedCategoryId });

        // Everything past the file being safely on disk — thumbnail, display
        // copy, dimensions, watermark — is derivative work the uploader does not
        // need to wait for. If the admin opens the grid before the queue gets
        // there, the thumbnail route builds what it needs on demand.
        imageDerivativeQueue.enqueue({ photoId: result.id, filePath: result.filePath, mimeType: file.mimetype });
        result.siblings.forEach((row) => rebuild.set(row.id, row));
      } catch (error) {
        console.error(`Error storing ${file.originalname}:`, error);
        errors.push({ filename: file.originalname, error: error.message });
      }
    }

    // These shared one file with a photo that now has its own again, and may
    // still show that photo's thumbnail
    if (rebuild.size > 0) {
      const shared = await db('photos').whereIn('id', [...rebuild.keys()]);
      shared.forEach((photo) => imageDerivativeQueue.enqueue({
        photoId: photo.id,
        filePath: resolvePhotoFilePath(event, photo),
        mimeType: photo.mime_type
      }));
    }

    // Clean up temp upload directory
    if (req.tempUploadPath) {
      try {
        await fs.rm(req.tempUploadPath, { recursive: true, force: true });
        console.log(`Cleaned up temp upload directory: ${req.tempUploadPath}`);
      } catch (e) {
        console.error('Failed to clean up temp upload directory:', e);
      }
    }
    
    // Log activity
    await logActivity('photos_uploaded',
      { count: uploadedPhotos.length, eventName: event.event_name },
      eventId,
      { type: 'admin', id: req.admin.id, name: req.admin.username }
    );
    
    // Include any files that were invalid from the validation middleware
    const totalInvalidFiles = (req.invalidFiles || []).concat(errors);
    
    // Prepare response
    const totalAttempted = req.files.length + (req.invalidFiles ? req.invalidFiles.length : 0);
    const response = {
      message: `Successfully uploaded ${uploadedPhotos.length} photos`,
      photos: uploadedPhotos,
      skipped: skippedPhotos,
      totalFiles: totalAttempted,
      successCount: uploadedPhotos.length,
      failureCount: totalInvalidFiles.length
    };
    
    // Include error details if any files failed
    if (totalInvalidFiles.length > 0) {
      response.errors = totalInvalidFiles;
      response.message = `Uploaded ${uploadedPhotos.length} of ${totalAttempted} photos. ${totalInvalidFiles.length} failed.`;
    }
    
    res.json(response);
  } catch (error) {
    console.error('Error uploading photos:', error);
    
    // Clean up temp upload directory on error
    if (req.tempUploadPath) {
      try {
        await fs.rm(req.tempUploadPath, { recursive: true, force: true });
        console.log(`Cleaned up temp upload directory after error: ${req.tempUploadPath}`);
      } catch (e) {
        console.error('Failed to clean up temp upload directory:', e);
      }
    }
    
    res.status(500).json({ error: 'Failed to upload photos' });
  }
});

// Which of these files does the gallery already have? Asked by the upload page
// before it sends anything, so a folder can simply be chosen again after a failed
// upload. Body: { files: [{ name, size }] }, answer: one status per file.
router.post('/:eventId/check-existing', adminAuth, requirePermission('photos.upload'), async (req, res) => {
  try {
    const files = req.body?.files;
    if (!Array.isArray(files) || files.length > 10000
      || files.some((f) => typeof f?.name !== 'string' || !Number.isFinite(f?.size))) {
      return res.status(400).json({ error: 'files must be a list of { name, size }' });
    }
    const event = await db('events').where({ id: req.params.eventId }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });
    res.json({ statuses: await checkExisting(event, files) });
  } catch (error) {
    console.error('Error comparing files with the gallery:', error);
    res.status(500).json({ error: 'Failed to compare files with the gallery' });
  }
});

// Delete a photo
router.delete('/:eventId/photos/:photoId', adminAuth, requirePermission('photos.delete'), async (req, res) => {
  try {
    const { eventId, photoId } = req.params;
    
    // Get photo details
    const photo = await db('photos')
      .where({ id: photoId, event_id: eventId })
      .first();
    
    if (!photo) {
      return res.status(404).json({ error: 'Photo not found' });
    }
    
    // Delete physical files
    const storagePath = getStoragePath();
    const photoPath = path.join(storagePath, 'events/active', photo.path);
    
    // Another photo may show this very file (see photoIntake); then it stays
    const deletable = (await filesSafeToDelete([photo])).has(photo.id);
    if (deletable) {
      try {
        await fs.unlink(photoPath);
      } catch (error) {
        console.error('Error deleting photo file:', error);
      }
    }
    
    // Delete thumbnail if exists
    if (deletable && photo.thumbnail_path) {
      const thumbPath = path.join(storagePath, 'events/active', photo.thumbnail_path);
      try {
        // Check if file exists before attempting to delete
        await fs.access(thumbPath);
        await fs.unlink(thumbPath);
      } catch (error) {
        // Only log if it's not a "file not found" error
        if (error.code !== 'ENOENT') {
          console.error('Error deleting thumbnail:', error);
        }
      }
    }

    // Delete pre-generated watermark if exists
    if (photo.watermark_path) {
      await watermarkGeneratorService.deleteForPhoto(photo.id);
    }

    // Remove from database
    await db('photos').where({ id: photoId }).delete();
    
    // Log activity
    const event = await db('events').where({ id: eventId }).first();
    await logActivity('photo_deleted',
      { filename: photo.filename, eventName: event.event_name },
      eventId,
      { type: 'admin', id: req.admin.id, name: req.admin.username }
    );
    
    res.json({ message: 'Photo deleted successfully' });
  } catch (error) {
    console.error('Error deleting photo:', error);
    res.status(500).json({ error: 'Failed to delete photo' });
  }
});

// Update a photo (e.g., change category)
router.patch('/:eventId/photos/:photoId', adminAuth, requirePermission('photos.edit'), async (req, res) => {
  try {
    const { eventId, photoId } = req.params;
    const { category_id } = req.body;

    // Verify photo belongs to event
    const photo = await db('photos')
      .where({ id: photoId, event_id: eventId })
      .first();

    if (!photo) {
      return res.status(404).json({ error: 'Photo not found' });
    }

    // Prepare update data
    const updateData = {};

    // Handle type-based categories ('individual' or 'collage')
    // These are string values that map to the photo.type field
    if (category_id === 'individual' || category_id === 'collage') {
      updateData.type = category_id;
      updateData.category_id = null; // Clear legacy category_id
    } else if (category_id === null || category_id === undefined) {
      // Explicitly clear category
      updateData.category_id = null;
    } else {
      // Handle numeric category IDs from photo_categories table
      const numericCategoryId = parseInt(category_id, 10);
      if (!isNaN(numericCategoryId)) {
        updateData.category_id = numericCategoryId;
      } else {
        updateData.category_id = null;
      }
    }

    // Update photo
    await db('photos')
      .where({ id: photoId, event_id: eventId })
      .update(updateData);

    // Fetch and return the updated photo
    const updatedPhoto = await db('photos')
      .where({ id: photoId, event_id: eventId })
      .first();

    res.json({
      message: 'Photo updated successfully',
      photo: updatedPhoto
    });
  } catch (error) {
    console.error('Error updating photo:', error);
    res.status(500).json({ error: 'Failed to update photo' });
  }
});

// Bulk delete photos
router.post('/:eventId/photos/bulk-delete', adminAuth, requirePermission('photos.delete'), async (req, res) => {
  try {
    const { eventId } = req.params;
    const { photoIds } = req.body;
    
    if (!Array.isArray(photoIds) || photoIds.length === 0) {
      return res.status(400).json({ error: 'Invalid photo IDs' });
    }
    
    // Get all photos to delete
    const photos = await db('photos')
      .whereIn('id', photoIds)
      .where('event_id', eventId);
    
    if (photos.length === 0) {
      return res.status(404).json({ error: 'No photos found' });
    }
    
    // Delete physical files
    const storagePath = getStoragePath();
    const event = await db('events').where({ id: eventId }).first();
    
    const deletable = await filesSafeToDelete(photos);
    
    for (const photo of photos) {
      // Another photo may show this very file (see photoIntake); then it stays
      if (!deletable.has(photo.id)) continue;

      // Delete photo file
      const photoPath = path.join(storagePath, 'events/active', photo.path);
      try {
        await fs.unlink(photoPath);
      } catch (error) {
        console.error('Error deleting photo file:', error);
      }
      
      // Delete thumbnail
      if (photo.thumbnail_path) {
        const thumbPath = path.join(storagePath, photo.thumbnail_path);
        try {
          // Check if file exists before attempting to delete
          await fs.access(thumbPath);
          await fs.unlink(thumbPath);
        } catch (error) {
          // Only log if it's not a "file not found" error
          if (error.code !== 'ENOENT') {
            console.error('Error deleting thumbnail:', error);
          }
        }
      }

      // Delete pre-generated watermark
      if (photo.watermark_path) {
        await watermarkGeneratorService.deleteForPhoto(photo.id);
      }
    }

    // Delete from database
    await db('photos')
      .whereIn('id', photoIds)
      .where('event_id', eventId)
      .delete();
    
    // Log activity
    await logActivity('photos_bulk_deleted',
      { count: photos.length, eventName: event.event_name },
      eventId,
      { type: 'admin', id: req.admin.id, name: req.admin.username }
    );
    
    res.json({ message: `${photos.length} photos deleted successfully` });
  } catch (error) {
    console.error('Error bulk deleting photos:', error);
    res.status(500).json({ error: 'Failed to delete photos' });
  }
});

// Bulk update photos
router.post('/:eventId/photos/bulk-update', adminAuth, requirePermission('photos.edit'), async (req, res) => {
  try {
    const { eventId } = req.params;
    const { photoIds, updates } = req.body;
    
    if (!Array.isArray(photoIds) || photoIds.length === 0) {
      return res.status(400).json({ error: 'Invalid photo IDs' });
    }
    
    // Verify all photos belong to the event
    const photoCount = await db('photos')
      .whereIn('id', photoIds)
      .where('event_id', eventId)
      .count('id as count')
      .first();
    
    if (parseInt(photoCount.count) !== photoIds.length) {
      return res.status(400).json({ error: 'Some photos do not belong to this event' });
    }
    
    // Prepare update data
    const updateData = {};

    if (updates.category_id !== undefined) {
      // Handle type-based categories ('individual' or 'collage')
      // These are string values that map to the photo.type field
      if (updates.category_id === 'individual' || updates.category_id === 'collage') {
        updateData.type = updates.category_id;
        updateData.category_id = null; // Clear legacy category_id
      } else if (updates.category_id === null) {
        // Explicitly clear category
        updateData.category_id = null;
      } else {
        // Handle numeric category IDs from photo_categories table
        const numericCategoryId = parseInt(updates.category_id, 10);
        if (!isNaN(numericCategoryId)) {
          updateData.category_id = numericCategoryId;
        } else {
          updateData.category_id = null;
        }
      }
    }

    await db('photos')
      .whereIn('id', photoIds)
      .where('event_id', eventId)
      .update(updateData);

    res.json({ message: `${photoIds.length} photos updated successfully` });
  } catch (error) {
    console.error('Error bulk updating photos:', error);
    res.status(500).json({ error: 'Failed to update photos' });
  }
});

// Download a photo
router.get('/:eventId/photos/:photoId/download', adminAuth, requirePermission('photos.download'), async (req, res) => {
  try {
    const { eventId, photoId } = req.params;
    
    const photo = await db('photos')
      .where({ id: photoId, event_id: eventId })
      .first();
    
    if (!photo) {
      return res.status(404).json({ error: 'Photo not found' });
    }
    
    const event = await db('events').where('id', eventId).first();
    const filePath = resolvePhotoFilePath(event, photo);
    
    // Check if file exists
    try {
      await fs.access(filePath);
    } catch (error) {
      return res.status(404).json({ error: 'Photo file not found' });
    }
    
    // Send file
    res.download(filePath, photo.filename);
  } catch (error) {
    console.error('Error downloading photo:', error);
    res.status(500).json({ error: 'Failed to download photo' });
  }
});

// Get all photos for an event
router.get('/:eventId/photos', adminAuth, requirePermission('photos.view'), async (req, res) => {
  try {
    const { eventId } = req.params;
    const { category_id, type, search, sort = 'date' } = req.query;
    const order = ['asc', 'desc'].includes(req.query.order) ? req.query.order : 'desc';
    
    let query = db('photos')
      .where({ 'photos.event_id': eventId })
      .leftJoin('photo_categories', 'photos.category_id', 'photo_categories.id')
      .select('photos.*', 'photo_categories.name as pc_name', 'photo_categories.slug as pc_slug');
    
    // Filter by category_id
    if (category_id !== undefined && category_id !== '' && category_id !== '0') {
      if (category_id === 'individual' || category_id === 'collage') {
        // Legacy type-based filtering
        query = query.where({ 'photos.type': category_id });
      } else if (category_id === 'uncategorized') {
        // Filter for photos with no category assigned
        query = query.whereNull('photos.category_id');
      } else {
        // Numeric category ID from photo_categories table
        const numericCategoryId = parseInt(category_id, 10);
        if (!isNaN(numericCategoryId)) {
          query = query.where({ 'photos.category_id': numericCategoryId });
        }
      }
    }
    
    // Keep type filter for backwards compatibility
    if (type) {
      query = query.where({ 'photos.type': type });
    }
    
    // Search by filename
    if (search) {
      const escapedSearch = escapeLikePattern(search);
      query = query.where('photos.filename', 'like', `%${escapedSearch}%`);
    }
    
    // Sorting
    let orderByColumn = 'photos.uploaded_at';
    if (sort === 'name') {
      orderByColumn = 'photos.filename';
    } else if (sort === 'size') {
      orderByColumn = 'photos.size_bytes';
    }
    
    const photos = await query.orderBy(orderByColumn, order);
    
    // Get comment counts separately
    const commentCounts = await db('photo_feedback')
      .whereIn('photo_id', photos.map(p => p.id))
      .where('feedback_type', 'comment')
      .where('is_approved', true)
      .where('is_hidden', false)
      .groupBy('photo_id')
      .select('photo_id', db.raw('COUNT(*) as comment_count'));
    
    // Create a map for quick lookup
    const commentMap = {};
    commentCounts.forEach(c => {
      commentMap[c.photo_id] = parseInt(c.comment_count);
    });
    
    res.json({
      photos: photos.map(photo => ({
        id: photo.id,
        filename: photo.filename,
        original_filename: photo.original_filename || null,
        // Use the correct admin photos router base for serving images
        url: `/admin/photos/${eventId}/photo/${photo.id}`,
        // Always expose a thumbnail URL; backend will generate on demand if missing
        thumbnail_url: `/admin/photos/${eventId}/thumbnail/${photo.id}`,
        type: photo.type,
        category_id: photo.category_id || photo.type,
        category_name: photo.pc_name || (photo.type === 'individual' ? 'Individual Photos' : 'Collages'),
        category_slug: photo.pc_slug || photo.type,
        media_type: photo.media_type || 'image',
        mime_type: photo.mime_type || null,
        width: photo.width || null,
        height: photo.height || null,
        duration: photo.duration || null,
        size: photo.size_bytes,
        uploaded_at: photo.uploaded_at,
        // Feedback data
        has_feedback: (commentMap[photo.id] > 0 || photo.average_rating > 0 || photo.like_count > 0),
        average_rating: photo.average_rating || 0,
        comment_count: commentMap[photo.id] || 0,
        like_count: photo.like_count || 0,
        favorite_count: photo.favorite_count || 0
      }))
    });
  } catch (error) {
    console.error('Error fetching photos:', error);
    res.status(500).json({ error: 'Failed to fetch photos' });
  }
});

// Serve photo with admin authentication
router.get('/:eventId/photo/:photoId', adminAuth, requirePermission('photos.view'), async (req, res) => {
  try {
    const { eventId, photoId } = req.params;
    
    const photo = await db('photos')
      .where({ id: photoId, event_id: eventId })
      .first();
    
    if (!photo) {
      return res.status(404).json({ error: 'Photo not found' });
    }
    
    const event = await db('events').where('id', eventId).first();
    const filePath = resolvePhotoFilePath(event, photo);
    
    // Check if file exists
    try {
      await fs.access(filePath);
    } catch (error) {
      return res.status(404).json({ error: 'Photo file not found' });
    }
    
    // Set appropriate headers
    res.setHeader('Content-Type', `image/${path.extname(photo.filename).slice(1)}`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    
    // Send file (sendFile requires absolute path)
    res.sendFile(path.resolve(filePath));
  } catch (error) {
    console.error('Error serving photo:', error);
    res.status(500).json({ error: 'Failed to serve photo' });
  }
});

// Serve thumbnail with admin authentication
router.get('/:eventId/thumbnail/:photoId', adminAuth, requirePermission('photos.view'), async (req, res) => {
  try {
    const { eventId, photoId } = req.params;
    
    const photo = await db('photos')
      .where({ id: photoId, event_id: eventId })
      .first();
    
    if (!photo) {
      console.error(`Photo not found: ${photoId}, event ${eventId}`);
      return res.status(404).json({ error: 'Photo not found' });
    }
    
    // Ensure thumbnail exists and is valid, regenerate if needed
    const thumbnailPath = await ensureThumbnail(photo);
    
    if (!thumbnailPath) {
      console.error(`Failed to generate thumbnail for photo ${photoId}`);
      return res.status(404).json({ error: 'Thumbnail generation failed' });
    }
    
    const storagePath = getStoragePath();
    const filePath = path.join(storagePath, thumbnailPath);
    
    // Set appropriate headers
    res.setHeader('Content-Type', 'image/jpeg'); // Thumbnails are always JPEG
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    
    // Send file (sendFile requires absolute path)
    res.sendFile(path.resolve(filePath));
  } catch (error) {
    console.error('Error serving thumbnail:', error);
    console.error('Photo ID:', req.params.photoId);
    console.error('Event ID:', req.params.eventId);
    res.status(500).json({ error: 'Failed to serve thumbnail' });
  }
});

// Debug endpoint to check photo existence
router.get('/:eventId/debug', adminAuth, requirePermission('photos.view'), async (req, res) => {
  try {
    const { eventId } = req.params;
    
    const event = await db('events').where({ id: eventId }).first();
    const photoCount = await db('photos').where({ event_id: eventId }).count('id as count').first();
    const photos = await db('photos').where({ event_id: eventId }).limit(5);
    
    res.json({
      event: event || 'Not found',
      photoCount: photoCount.count,
      samplePhotos: photos,
      storagePath: getStoragePath()
    });
  } catch (error) {
    console.error('Error fetching admin photo debug data:', error);
    res.status(500).json({ error: 'Failed to fetch photo debug data' });
  }
});

// ============================================
// CHUNKED UPLOAD ENDPOINTS
// For large file uploads (videos up to 10GB)
// ============================================

// Initialize a chunked upload
router.post('/:eventId/chunked-upload/init', adminAuth, requirePermission('photos.upload'), async (req, res) => {
  try {
    const { eventId } = req.params;
    const { filename, fileSize, mimeType, totalChunks } = req.body;

    // Validate event exists
    const event = await db('events').where({ id: eventId }).first();
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    // Validate required fields
    if (!filename || !fileSize || !mimeType) {
      return res.status(400).json({ error: 'Missing required fields: filename, fileSize, mimeType' });
    }

    // Validate file size (max 10GB)
    const maxSize = 10 * 1024 * 1024 * 1024;
    if (fileSize > maxSize) {
      return res.status(400).json({ error: `File too large. Maximum size is 10GB.` });
    }

    const result = await chunkedUpload.initializeUpload({
      filename,
      fileSize,
      mimeType,
      eventId: parseInt(eventId),
      totalChunks
    });

    res.json(result);
  } catch (error) {
    console.error('Error initializing chunked upload:', error);
    res.status(500).json({ error: 'Failed to initialize upload' });
  }
});

// Upload a chunk
router.post('/:eventId/chunked-upload/:uploadId/chunk/:chunkIndex', adminAuth, requirePermission('photos.upload'), async (req, res) => {
  try {
    const { uploadId, chunkIndex } = req.params;

    // Get chunk data from request body
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const chunkData = Buffer.concat(chunks);

    const result = await chunkedUpload.uploadChunk(uploadId, parseInt(chunkIndex), chunkData);

    res.json(result);
  } catch (error) {
    console.error('Error uploading chunk:', error);
    res.status(500).json({ error: error.message || 'Failed to upload chunk' });
  }
});

// Complete chunked upload and process the file
router.post('/:eventId/chunked-upload/:uploadId/complete', adminAuth, requirePermission('photos.upload'), async (req, res) => {
  try {
    const { eventId, uploadId } = req.params;
    const { category_id } = req.body;

    // Complete the chunked upload (merge chunks)
    const mergedFile = await chunkedUpload.completeUpload(uploadId);

    // Process the merged file as a regular upload
    const fileObj = {
      originalname: mergedFile.filename,
      mimetype: mergedFile.mimeType,
      size: mergedFile.size,
      path: mergedFile.path
    };

    const uploadedPhotos = await processUploadedPhotos(
      [fileObj],
      parseInt(eventId),
      'admin',
      category_id || null,
      ['skip', 'replace'].includes(req.body.on_conflict) ? req.body.on_conflict : 'add'
    );

    // Clean up temp directory
    try {
      await fs.rm(mergedFile.tempDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.warn('Failed to clean up temp directory:', cleanupErr.message);
    }

    res.json({
      success: true,
      uploaded: uploadedPhotos.length,
      photos: uploadedPhotos
    });
  } catch (error) {
    console.error('Error completing chunked upload:', error);
    res.status(500).json({ error: error.message || 'Failed to complete upload' });
  }
});

// Get upload status
router.get('/:eventId/chunked-upload/:uploadId/status', adminAuth, requirePermission('photos.view'), async (req, res) => {
  try {
    const { uploadId } = req.params;

    const status = chunkedUpload.getUploadStatus(uploadId);

    if (!status) {
      return res.status(404).json({ error: 'Upload not found or expired' });
    }

    res.json(status);
  } catch (error) {
    console.error('Error getting upload status:', error);
    res.status(500).json({ error: 'Failed to get upload status' });
  }
});

// Abort chunked upload
router.delete('/:eventId/chunked-upload/:uploadId', adminAuth, requirePermission('photos.delete'), async (req, res) => {
  try {
    const { uploadId } = req.params;

    await chunkedUpload.abortUpload(uploadId);

    res.json({ success: true, message: 'Upload aborted' });
  } catch (error) {
    console.error('Error aborting upload:', error);
    res.status(500).json({ error: 'Failed to abort upload' });
  }
});

module.exports = router;
