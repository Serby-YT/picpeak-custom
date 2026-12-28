const express = require('express');
const { db } = require('../database/db');
const { formatBoolean } = require('../utils/dbCompat');
const archiver = require('archiver');
const path = require('path');
const router = express.Router();
const { loadEventCredits } = require('./adminPhotographers');
const watermarkService = require('../services/watermarkService');
const watermarkGeneratorService = require('../services/watermarkGeneratorService');
const { verifyGalleryAccess } = require('../middleware/gallery');
const secureImageService = require('../services/secureImageService');
const logger = require('../utils/logger');
const { resolvePhotoFilePath } = require('../services/photoResolver');
const { predictZipSize, withFileSizes } = require('../services/zipSize');
const { buildLayout, splitIntoParts, withFileStats, sendResumableZip } = require('../services/resumableZip');
const { getEventShareToken, resolveShareIdentifier, buildShareLinkVariants } = require('../services/shareLinkService');
const { handleAsync } = require('../utils/routeHelpers');
const { NotFoundError } = require('../utils/errors');
const { ensureThumbnail, ensureThumbnailAtWidth, ensureHeroImage, ensureHeroAtWidth, ensureDisplayImage, ensureDisplayAtSize } = require('../services/imageProcessor');
const { timingSafeEqualStr } = require('../utils/timingSafe');

// Bump to make every visitor's browser fetch gallery tiles again.
const THUMBNAIL_CACHE_VERSION = 3;

// Get storage path from environment or default
const getStoragePath = () => process.env.STORAGE_PATH || path.join(__dirname, '../../../storage');

// Check for slug redirect (for renamed events)
async function checkSlugRedirect(slug) {
  try {
    const hasTable = await db.schema.hasTable('slug_redirects');
    if (!hasTable) return null;

    const redirect = await db('slug_redirects')
      .where({ old_slug: slug })
      .first();

    return redirect ? redirect.new_slug : null;
  } catch (error) {
    logger.warn('Error checking slug redirect:', { slug, error: error.message });
    return null;
  }
}

// Resolve gallery identifier (slug or token) to canonical data
router.get('/resolve/:identifier', handleAsync(async (req, res) => {
  const { identifier } = req.params;
  let result = await resolveShareIdentifier(identifier);

  // This answer contains the share token, the only secret a gallery has.
  // Resolving the guessable slug ("photo-remus-2026-10-09") would hand it to
  // anyone, so only identifiers that already contain the token resolve.
  if (result && result.matchType === 'slug') {
    throw new NotFoundError('Gallery');
  }

  // If not found, check for redirect
  if (!result) {
    const newSlug = await checkSlugRedirect(identifier);
    if (newSlug) {
      return res.status(301).json({
        redirect: true,
        newSlug,
        message: 'Gallery has been renamed'
      });
    }
    throw new NotFoundError('Gallery');
  }

  const { event, matchType, shareToken } = result;
  const linkVariants = await buildShareLinkVariants({ slug: event.slug, shareToken });
  const requiresPassword = !(event.require_password === false || event.require_password === 0 || event.require_password === '0');

  res.json({
    slug: event.slug,
    token: shareToken,
    matchType,
    share_link: event.share_link,
    share_path: linkVariants.sharePath,
    share_url: linkVariants.shareUrl,
    short_enabled: linkVariants.shortEnabled,
    requires_password: requiresPassword
  });
}));

// Verify share token
router.get('/:slug/verify-token/:token', handleAsync(async (req, res) => {
  const { slug, token } = req.params;

  const event = await db('events')
    .where({ slug, is_active: formatBoolean(true), is_archived: formatBoolean(false) })
    .select('id', 'share_link', 'share_token')
    .first();

  if (!event) {
    throw new NotFoundError('Gallery');
  }

  const expectedToken = getEventShareToken(event);
  // Constant-time compare - a plain !== leaks how many characters matched
  // via response timing, which lets a share token be brute-forced one
  // character at a time.
  if (!expectedToken || !timingSafeEqualStr(token, expectedToken)) {
    throw new NotFoundError('Gallery', 'Invalid gallery link');
  }

  res.json({ valid: true });
}));

// Get gallery info (with optional token verification)
router.get('/:slug/info', async (req, res) => {
  try {
    const { slug } = req.params;
    const { token } = req.query;

    let event = await db('events')
      .where({ slug })
      .select(
        'event_name',
        'event_type',
        'event_date',
        'expires_at',
        'is_active',
        'is_archived',
        'share_link',
        'share_token',
        'allow_downloads',
        'allow_user_uploads',
        'disable_right_click',
        'watermark_downloads',
        'watermark_text',
        'require_password',
        'color_theme',
        'enable_devtools_protection',
        'use_canvas_rendering',
        'hero_logo_visible',
        'hero_logo_size',
        'hero_logo_position',
        'hero_logo_url',
        'header_style',
        'hero_divider_style',
        'hero_image_anchor'
      )
      .first();

    if (!event) {
      // Check for redirect
      const newSlug = await checkSlugRedirect(slug);
      if (newSlug) {
        return res.status(301).json({
          redirect: true,
          newSlug,
          message: 'Gallery has been renamed'
        });
      }
      return res.status(404).json({ error: 'Gallery not found' });
    }
    
    // Check if event is archived
    if (event.is_archived) {
      return res.status(404).json({ error: 'Gallery has been archived and is no longer available' });
    }
    
    // If token provided, verify it matches the share link
    if (token) {
      const expectedToken = getEventShareToken(event);
      if (!expectedToken || !timingSafeEqualStr(token, expectedToken)) {
        return res.status(404).json({ error: 'Invalid gallery link' });
      }
    }
    
    const requiresPassword = !(event.require_password === false || event.require_password === 0 || event.require_password === '0');

    res.json({
      event_name: event.event_name,
      event_type: event.event_type,
      event_date: event.event_date,
      expires_at: event.expires_at,
      is_active: event.is_active,
      is_expired: !event.is_active || (event.expires_at && new Date(event.expires_at) < new Date()),
      requires_password: requiresPassword,
      color_theme: event.color_theme,
      allow_downloads: !(event.allow_downloads === false || event.allow_downloads === 0 || event.allow_downloads === '0'),
      allow_user_uploads: event.allow_user_uploads === true || event.allow_user_uploads === 1 || event.allow_user_uploads === '1',
      disable_right_click: event.disable_right_click === true || event.disable_right_click === 1 || event.disable_right_click === '1',
      watermark_downloads: event.watermark_downloads === true || event.watermark_downloads === 1 || event.watermark_downloads === '1',
      watermark_text: event.watermark_text,
      enable_devtools_protection: event.enable_devtools_protection === true || event.enable_devtools_protection === 1 || event.enable_devtools_protection === '1',
      use_canvas_rendering: event.use_canvas_rendering === true || event.use_canvas_rendering === 1 || event.use_canvas_rendering === '1',
      hero_logo_visible: event.hero_logo_visible !== false && event.hero_logo_visible !== 0 && event.hero_logo_visible !== '0',
      hero_logo_size: event.hero_logo_size || 'medium',
      hero_logo_position: event.hero_logo_position || 'top',
      hero_logo_url: event.hero_logo_url || null,
      header_style: event.header_style || 'standard',
      hero_divider_style: event.hero_divider_style || 'wave',
      hero_image_anchor: event.hero_image_anchor || 'center'
    });
  } catch (error) {
    console.error('Error fetching gallery info:', error);
    res.status(500).json({ error: 'Failed to fetch gallery info' });
  }
});

// Get all photos
router.get('/:slug/photos', verifyGalleryAccess, async (req, res) => {
  try {
    // Get filter and sort parameters from query
    const { filter, guest_id, sort = 'upload_date', order = 'desc' } = req.query;

    // Get watermark settings to generate cache-busting version for URLs
    const watermarkSettings = await watermarkService.getWatermarkSettings();
    const wmVersion = watermarkSettings?.enabled
      ? `wm=${watermarkSettings.opacity}${watermarkSettings.position}${watermarkSettings.size}`
      : '';

    // Build the query with sorting
    const sortOrder = order === 'asc' ? 'asc' : 'desc';
    let photosQuery = db('photos')
      .where('photos.event_id', req.event.id)
      .select('photos.*');

    // Apply sort option
    if (sort === 'capture_date') {
      // Sort by capture date, falling back to uploaded_at if capture date is null
      photosQuery = photosQuery.orderByRaw('COALESCE(photos.captured_at, photos.uploaded_at) ' + sortOrder);
    } else if (sort === 'filename') {
      photosQuery = photosQuery.orderBy('photos.filename', sortOrder);
    } else {
      // Default: sort by upload date
      photosQuery = photosQuery.orderBy('photos.uploaded_at', sortOrder);
    }

    // Execute the query
    let photos = await photosQuery;
    
    // Apply filtering if requested (supports global stats + per-guest interactions)
    if (filter) {
      const filterTokens = new Set(
        String(filter)
          .toLowerCase()
          .split(',')
          .map(token => token.trim())
          .filter(Boolean)
      );

      if (filterTokens.size > 0) {
        // Treat "saved" / "favorite" synonyms as favorites
        if (filterTokens.has('saved')) {
          filterTokens.add('favorited');
        }
        if (filterTokens.has('favorite')) {
          filterTokens.add('favorited');
        }

        const include = new Set();

        const includeBy = (predicate) => {
          photos.forEach(photo => {
            if (predicate(photo)) {
              include.add(photo.id);
            }
          });
        };

        let guestFeedbackByType = null;
        if (guest_id) {
          const guestFeedbackRows = await db('photo_feedback')
            .where({ event_id: req.event.id, guest_identifier: guest_id })
            .select('photo_id', 'feedback_type');

          guestFeedbackByType = guestFeedbackRows.reduce((acc, row) => {
            if (!acc[row.feedback_type]) {
              acc[row.feedback_type] = new Set();
            }
            acc[row.feedback_type].add(row.photo_id);
            return acc;
          }, {});
        }

        const includeGuestMatches = (type) => {
          const ids = guestFeedbackByType?.[type];
          if (ids && ids.size > 0) {
            ids.forEach(id => include.add(id));
          }
        };

        if (filterTokens.has('liked')) {
          includeGuestMatches('like');
          includeBy(photo => (photo.like_count || 0) > 0);
        }

        if (filterTokens.has('favorited')) {
          includeGuestMatches('favorite');
          includeBy(photo => (photo.favorite_count || 0) > 0);
        }

        if (filterTokens.has('rated')) {
          includeGuestMatches('rating');
          includeBy(photo => (photo.average_rating || 0) > 0);
        }

        if (filterTokens.has('commented')) {
          includeGuestMatches('comment');
          const commentedRows = await db('photo_feedback')
            .where({ event_id: req.event.id, feedback_type: 'comment', is_approved: true, is_hidden: false })
            .groupBy('photo_id')
            .select('photo_id');
          commentedRows.forEach(row => include.add(row.photo_id));
        }

        photos = photos.filter(photo => include.has(photo.id));
      }
    }
    
    // Then get comment counts separately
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
    
    // Get actual categories used by photos in this event
    // This includes both global categories and event-specific ones
    const usedCategoryIds = await db('photos')
      .where('event_id', req.event.id)
      .whereNotNull('category_id')
      .distinct('category_id')
      .pluck('category_id');

    // Fetch category details from photo_categories table
    let categories = [];
    if (usedCategoryIds.length > 0) {
      const categoryDetails = await db('photo_categories')
        .whereIn('id', usedCategoryIds)
        .select('id', 'name', 'slug', 'is_global', 'hero_photo_id')
        .orderBy('name', 'asc');

      categories = categoryDetails.map(cat => ({
        id: cat.id,
        name: cat.name,
        slug: cat.slug,
        is_global: cat.is_global,
        hero_photo_id: cat.hero_photo_id || null
      }));
    }

    // Build a map for quick category lookup
    const categoryMap = {};
    categories.forEach(cat => {
      categoryMap[cat.id] = cat;
    });
    
    // Log view
    await db('access_logs').insert({
      event_id: req.event.id,
      ip_address: req.ip,
      user_agent: req.headers['user-agent'],
      action: 'view'
    });
    
    // Include protection settings in response
    const protectionSettings = {
      protection_level: req.event.protection_level || 'standard',
      image_quality: req.event.image_quality || 85,
      use_canvas_rendering: req.event.use_canvas_rendering === true,
      fragmentation_level: req.event.fragmentation_level || 3,
      overlay_protection: req.event.overlay_protection !== false
    };
    

    // Other photographers credited on this gallery (shown in the hero).
    // A missing table (migration not run yet) must never break the gallery.
    let credits = [];
    try {
      credits = (await loadEventCredits(req.event.id)).map(c => ({
        name: c.name,
        role: c.role || null,
        url: c.portfolio_url
      }));
    } catch (creditError) {
      console.error('Error loading gallery credits:', creditError.message);
    }

    res.json({
      event: {
        id: req.event.id,
        event_name: req.event.event_name,
        event_type: req.event.event_type,
        event_date: req.event.event_date,
        welcome_message: req.event.welcome_message,
        color_theme: req.event.color_theme,
        expires_at: req.event.expires_at,
        hero_photo_id: req.event.hero_photo_id,
        allow_downloads: req.event.allow_downloads !== false,
        allow_user_uploads: req.event.allow_user_uploads === true,
        disable_right_click: req.event.disable_right_click === true,
        watermark_downloads: req.event.watermark_downloads === true,
        watermark_text: req.event.watermark_text,
        enable_devtools_protection: req.event.enable_devtools_protection === true,
        use_canvas_rendering: req.event.use_canvas_rendering === true,
        hero_logo_visible: req.event.hero_logo_visible !== false && req.event.hero_logo_visible !== 0 && req.event.hero_logo_visible !== '0',
        hero_logo_size: req.event.hero_logo_size || 'medium',
        hero_logo_position: req.event.hero_logo_position || 'top',
        hero_logo_url: req.event.hero_logo_url || null,
        header_style: req.event.header_style || 'standard',
        hero_divider_style: req.event.hero_divider_style || 'wave',
        hero_image_anchor: req.event.hero_image_anchor || 'center',
        credits,
        ...protectionSettings
      },
      categories: categories,
      photos: photos.map(photo => {
        const useJwtUrl = (protectionSettings.protection_level === 'basic' || protectionSettings.protection_level === 'standard');
        // Add watermark version to URLs for cache busting when settings change
        const wmQuery = wmVersion ? `?${wmVersion}` : '';
        const photoUrl = useJwtUrl ?
          `/api/gallery/${req.params.slug}/photo/${photo.id}${wmQuery}` :
          `/api/secure-images/${req.params.slug}/secure/${photo.id}/{{token}}`;

        return {
          id: photo.id,
          filename: photo.filename,
          url: photoUrl,
          // tv= is a cache version: browsers keep tiles for a week, so when tile
          // files were wrong (stale sized tiers, fixed 2026-11-30) bumping it is
          // the only way to make returning visitors fetch them again.
          thumbnail_url: photo.thumbnail_path ? `/api/gallery/${req.params.slug}/thumbnail/${photo.id}?${[`tv=${THUMBNAIL_CACHE_VERSION}`, wmVersion].filter(Boolean).join('&')}` : null,
          // Short muted montage for hover / in-view autoplay (videos only)
          preview_url: photo.preview_path ? `/api/gallery/${req.params.slug}/preview/${photo.id}` : null,
          // Without these the client cannot tell a video from a photo: `type`
          // is the collage/individual distinction, not the media kind.
          media_type: photo.media_type || 'image',
          mime_type: photo.mime_type || null,
          duration: photo.duration || null,
          // Hero-optimized image URL (1920x1080) for full-width hero sections
          hero_url: `/api/gallery/${req.params.slug}/hero/${photo.id}${wmQuery}`,
          secure_url_template: `/api/secure-images/${req.params.slug}/secure/${photo.id}/{{token}}`,
          download_url_template: `/api/secure-images/${req.params.slug}/secure-download/${photo.id}/{{token}}`,
          type: photo.type,
          category_id: photo.category_id || null,
          category_name: photo.category_id && categoryMap[photo.category_id] ? categoryMap[photo.category_id].name : null,
          category_slug: photo.category_id && categoryMap[photo.category_id] ? categoryMap[photo.category_id].slug : null,
          size: photo.size_bytes,
          uploaded_at: photo.uploaded_at,
          // EXIF capture time - the client sorts chronologically by this, and
          // without it every photo falls back to upload time, which is
          // identical across a whole upload batch and destroys the ordering.
          captured_at: photo.captured_at || null,
          // Image dimensions for layout calculations
          width: photo.width || null,
          height: photo.height || null,
          // Fixed: Use the calculated useJwtUrl variable instead of recalculating
          requires_token: !useJwtUrl,
          // Feedback data
          has_feedback: (commentMap[photo.id] > 0 || photo.average_rating > 0 || photo.like_count > 0),
          average_rating: photo.average_rating || 0,
          comment_count: commentMap[photo.id] || 0,
          like_count: photo.like_count || 0,
          favorite_count: photo.favorite_count || 0
        };
      })
    });
  } catch (error) {
    console.error('Error fetching photos:', error);
    res.status(500).json({ error: 'Failed to fetch photos' });
  }
});

// Download single photo
router.get('/:slug/download/:photoId', verifyGalleryAccess, async (req, res) => {
  try {
    const { photoId } = req.params;
    
    // Check if downloads are allowed for this event
    if (req.event.allow_downloads === false) {
      return res.status(403).json({ error: 'Downloads are disabled for this gallery' });
    }
    
    const photo = await db('photos')
      .where({ id: photoId, event_id: req.event.id })
      .first();
    
    if (!photo) {
      return res.status(404).json({ error: 'Photo not found' });
    }
    
    // Update download count
    await db('photos').where('id', photoId).increment('download_count', 1);
    
    // Log download
    await db('access_logs').insert({
      event_id: req.event.id,
      ip_address: req.ip,
      user_agent: req.headers['user-agent'],
      action: 'download',
      photo_id: photoId
    });
    
    let filePath;
    try {
      filePath = resolvePhotoFilePath(req.event, photo);
    } catch (resolveError) {
      logger.error('Failed to resolve photo path for download', {
        slug: req.params.slug,
        photoId,
        eventId: req.event.id,
        error: resolveError.message,
      });
      return res.status(404).json({ error: 'Photo file not found' });
    }
    
    // Get watermark settings - apply if global setting OR event-level setting is enabled
    const watermarkSettings = await watermarkService.getWatermarkSettings();
    const eventWatermarkEnabled = req.event.watermark_downloads === true || req.event.watermark_downloads === 1;
    const shouldApplyWatermark = (watermarkSettings && watermarkSettings.enabled) || eventWatermarkEnabled;

    if (shouldApplyWatermark) {
      // Apply watermark and send
      // Use event watermark text if available, otherwise fall back to global settings
      const effectiveSettings = {
        ...watermarkSettings,
        enabled: true,
        text: req.event.watermark_text || watermarkSettings?.text || 'Protected'
      };
      const watermarkedBuffer = await watermarkService.applyWatermark(filePath, effectiveSettings);

      res.attachment(photo.filename); // also right for names with ă or quotes
      res.set({
        'Content-Type': photo.mime_type || 'image/jpeg',
        'Content-Length': watermarkedBuffer.length
      });

      res.send(watermarkedBuffer);
    } else {
      // Send original file
      res.download(filePath, photo.filename, (downloadError) => {
        if (downloadError) {
          logger.error('Error streaming gallery download', {
            slug: req.params.slug,
            photoId,
            eventId: req.event.id,
            error: downloadError.message,
          });
        }
      });
    }
  } catch (error) {
    logger.error('Unexpected error processing gallery download', {
      slug: req.params.slug,
      photoId: req.params.photoId,
      eventId: req.event?.id,
      error: error.message,
    });
    res.status(500).json({ error: 'Failed to download photo' });
  }
});

// Every photo of a gallery as archive entries, in the order all bulk downloads use.
// entries is null when the gallery has no photos.
async function collectBulkEntries(event, slug) {
  // Fetch photos
  const photos = await db('photos')
    .where('photos.event_id', event.id)
    .select('photos.*')
    .orderBy('photos.type', 'asc')
    .orderBy('photos.uploaded_at', 'desc');
  
  if (photos.length === 0) {
    return { entries: null };
  }
  
  // Count unique types
  const uniqueTypes = new Set(photos.map(p => p.type)).size;
  const hasMultipleTypes = uniqueTypes > 1;
  
  // Get watermark settings - apply if global setting OR event-level setting is enabled
  const watermarkSettings = await watermarkService.getWatermarkSettings();
  const eventWatermarkEnabled = event.watermark_downloads === true || event.watermark_downloads === 1;
  const shouldApplyWatermark = (watermarkSettings && watermarkSettings.enabled) || eventWatermarkEnabled;
  const effectiveSettings = shouldApplyWatermark ? {
    ...watermarkSettings,
    enabled: true,
    text: event.watermark_text || watermarkSettings?.text || 'Protected'
  } : null;

  // Resolve every file and its name in the archive before anything is sent,
  // so the exact ZIP size can go out as Content-Length
  const entries = [];
  for (const photo of photos) {
    let filePath;
    try {
      filePath = resolvePhotoFilePath(event, photo);
    } catch (resolveError) {
      logger.warn('Skipping photo in bulk download due to unresolved path', {
        slug: slug,
        photoId: photo.id,
        eventId: event.id,
        error: resolveError.message,
      });
      continue;
    }

    // Determine the file name in the archive
    let archiveName;
    if (hasMultipleTypes) {
      // Use photo type as folder
      const folderName = photo.type === 'individual' ? 'Individual Photos' : 'Collages';
      archiveName = path.join(folderName, photo.filename);
    } else {
      // No folders, just the filename
      archiveName = photo.filename;
    }

    entries.push({ photo, filePath, name: archiveName });
  }

  return { entries, watermarking: Boolean(shouldApplyWatermark && effectiveSettings), effectiveSettings };
}

// Phones fetch a whole gallery as ~1GB parts, each resumable on its own. null when
// the gallery cannot be split that way (watermarked bytes are only known once
// rendered, or a single file is too big), and the phone falls back to download-all.
async function loadDownloadParts(event, slug) {
  const { entries, watermarking } = await collectBulkEntries(event, slug);
  if (!entries || watermarking) return null;
  const parts = splitIntoParts(await withFileStats(entries));
  if (!parts || parts.length === 0) return null;
  const layouts = parts.map(buildLayout);
  if (layouts.some((layout) => !layout)) return null;
  return parts.map((partEntries, i) => ({ entries: partEntries, layout: layouts[i] }));
}

// Download all photos as ZIP
router.get('/:slug/download-all', verifyGalleryAccess, async (req, res) => {
  try {
    // Check if downloads are allowed for this event
    if (req.event.allow_downloads === false) {
      return res.status(403).json({ error: 'Downloads are disabled for this gallery' });
    }
    
    const { entries, watermarking: shouldApplyWatermark, effectiveSettings } = await collectBulkEntries(req.event, req.params.slug);
    if (entries === null) {
      return res.status(404).json({ error: 'No photos found' });
    }

    const watermarking = Boolean(shouldApplyWatermark && effectiveSettings);

    // One archive the browser can resume: a dropped 8GB download continues where it
    // stopped. Only watermarked galleries (or a file over 4GB) take the old path below.
    const layout = watermarking ? null : buildLayout(await withFileStats(entries));
    if (layout) {
      const { complete } = await sendResumableZip(req, res, layout, `${req.event.slug}.zip`);
      if (complete) {
        await db('access_logs').insert({
          event_id: req.event.id,
          ip_address: req.ip,
          user_agent: req.headers['user-agent'],
          action: 'download_all'
        });
      }
      return;
    }

    // Watermarked bytes are only known once rendered, so those downloads go without a size
    const zipEntries = watermarking ? entries : await withFileSizes(entries);
    const zipSize = watermarking ? null : predictZipSize(zipEntries);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${req.event.slug}.zip"`);
    if (zipSize !== null) {
      res.setHeader('Content-Length', zipSize);
    }

    const archive = archiver('zip', { zlib: { level: 0 } });
    archive.on('error', (err) => {
      throw err;
    });

    archive.pipe(res);

    for (const entry of zipEntries) {
      if (watermarking) {
        try {
          const watermarkedBuffer = await watermarkService.applyWatermark(entry.filePath, effectiveSettings);
          archive.append(watermarkedBuffer, { name: entry.name });
        } catch (watermarkError) {
          logger.warn('Failed to watermark photo for bulk download, skipping original to avoid leak', {
            slug: req.params.slug,
            photoId: entry.photo.id,
            eventId: req.event.id,
            error: watermarkError.message,
          });
        }
      } else {
        archive.file(entry.filePath, { name: entry.name });
      }
    }

    await archive.finalize();
    
    // Log bulk download
    await db('access_logs').insert({
      event_id: req.event.id,
      ip_address: req.ip,
      user_agent: req.headers['user-agent'],
      action: 'download_all'
    });
  } catch (error) {
    logger.error('Error creating bulk gallery download', {
      slug: req.params.slug,
      eventId: req.event?.id,
      error: error.message,
    });
    if (res.headersSent) {
      res.destroy();
    } else {
      res.status(500).json({ error: 'Failed to create download archive' });
    }
  }
});

// How a phone should fetch the whole gallery: the list of ~1GB parts
router.get('/:slug/download-parts', verifyGalleryAccess, async (req, res) => {
  try {
    if (req.event.allow_downloads === false) {
      return res.status(403).json({ error: 'Downloads are disabled for this gallery' });
    }
    const parts = await loadDownloadParts(req.event, req.params.slug);
    res.json({
      parts: (parts || []).map((part, i) => ({
        index: i + 1,
        photoCount: part.entries.length,
        size: part.layout.size
      }))
    });
  } catch (error) {
    logger.error('Error listing gallery download parts', {
      slug: req.params.slug,
      eventId: req.event?.id,
      error: error.message,
    });
    res.status(500).json({ error: 'Failed to list download parts' });
  }
});

// One part of the whole gallery, answering Range requests so a dropped download resumes
router.get('/:slug/download-all/part/:part', verifyGalleryAccess, async (req, res) => {
  try {
    if (req.event.allow_downloads === false) {
      return res.status(403).json({ error: 'Downloads are disabled for this gallery' });
    }
    const index = Number.parseInt(req.params.part, 10);
    const parts = await loadDownloadParts(req.event, req.params.slug);
    if (!parts || !Number.isInteger(index) || index < 1 || index > parts.length) {
      return res.status(404).json({ error: 'Download part not found' });
    }

    const filename = `${req.event.slug}-part-${index}-of-${parts.length}.zip`;
    const { complete } = await sendResumableZip(req, res, parts[index - 1].layout, filename);

    if (complete) {
      await db('access_logs').insert({
        event_id: req.event.id,
        ip_address: req.ip,
        user_agent: req.headers['user-agent'],
        action: 'download_part'
      });
    }
  } catch (error) {
    logger.error('Error sending gallery download part', {
      slug: req.params.slug,
      eventId: req.event?.id,
      part: req.params.part,
      error: error.message,
    });
    if (res.headersSent) {
      res.destroy();
    } else {
      res.status(500).json({ error: 'Failed to create download archive' });
    }
  }
});

// Download selected photos as ZIP
router.post('/:slug/download-selected', verifyGalleryAccess, async (req, res) => {
  try {
    // Check if downloads are allowed for this event
    if (req.event.allow_downloads === false) {
      return res.status(403).json({ error: 'Downloads are disabled for this gallery' });
    }

    // JSON array from the API client, or a comma-separated string from the
    // plain form POST the gallery uses so the browser streams the ZIP itself
    const rawIds = req.body?.photo_ids;
    const ids = Array.isArray(rawIds)
      ? rawIds
      : (typeof rawIds === 'string' ? rawIds.split(',') : []);
    if (!ids.length) {
      return res.status(400).json({ error: 'photo_ids is required (non-empty array)' });
    }

    // Clean IDs
    const photoIds = ids
      .map((v) => parseInt(v, 10))
      .filter((v) => Number.isInteger(v))
      .slice(0, 5000);

    if (photoIds.length === 0) {
      return res.status(400).json({ error: 'No valid photo IDs provided' });
    }

    // Fetch photos
    const photos = await db('photos')
      .where('photos.event_id', req.event.id)
      .whereIn('photos.id', photoIds)
      .select('photos.*')
      .orderBy('photos.uploaded_at', 'desc');

    if (photos.length === 0) {
      return res.status(404).json({ error: 'No photos found for selected IDs' });
    }

    const archiveName = `${req.event.slug}-selected.zip`;

    // Check watermark settings - apply if global setting OR event-level setting is enabled
    const watermarkSettings = await watermarkService.getWatermarkSettings();
    const eventWatermarkEnabled = req.event.watermark_downloads === true || req.event.watermark_downloads === 1;
    const shouldApplyWatermark = (watermarkSettings && watermarkSettings.enabled) || eventWatermarkEnabled;
    const effectiveSettings = shouldApplyWatermark ? {
      ...watermarkSettings,
      enabled: true,
      text: req.event.watermark_text || watermarkSettings?.text || 'Protected'
    } : null;

    const entries = [];
    for (const photo of photos) {
      try {
        const filePath = resolvePhotoFilePath(req.event, photo);
        entries.push({ photo, filePath, name: photo.filename || `photo-${photo.id}.jpg` });
      } catch (resolveError) {
        logger.warn('Skipping selected photo due to unresolved path', {
          slug: req.params.slug,
          photoId: photo.id,
          eventId: req.event.id,
          error: resolveError.message,
        });
      }
    }

    const watermarking = Boolean(shouldApplyWatermark && effectiveSettings);
    const zipEntries = watermarking ? entries : await withFileSizes(entries);
    const zipSize = watermarking ? null : predictZipSize(zipEntries);

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${archiveName}"`);
    if (zipSize !== null) {
      res.setHeader('Content-Length', zipSize);
    }

    const archive = archiver('zip', { zlib: { level: 0 } });
    archive.on('error', (err) => {
      logger.error('Zip error generating selected download', {
        slug: req.params.slug,
        eventId: req.event?.id,
        error: err.message,
      });
      try {
        res.status(500).end();
      } catch (_) {
        // ignore double-send errors
      }
    });
    archive.pipe(res);

    for (const entry of zipEntries) {
      if (watermarking) {
        try {
          const watermarkedBuffer = await watermarkService.applyWatermark(entry.filePath, effectiveSettings);
          archive.append(watermarkedBuffer, { name: entry.name });
        } catch (watermarkError) {
          logger.warn('Failed to watermark selected photo, skipping original to avoid leak', {
            slug: req.params.slug,
            photoId: entry.photo.id,
            eventId: req.event.id,
            error: watermarkError.message,
          });
        }
      } else {
        archive.file(entry.filePath, { name: entry.name });
      }
    }

    await archive.finalize();

    await db('access_logs').insert({
      event_id: req.event.id,
      ip_address: req.ip,
      user_agent: req.headers['user-agent'],
      action: 'download_selected'
    });
  } catch (error) {
    logger.error('Error in download-selected:', {
      slug: req.params.slug,
      eventId: req.event?.id,
      error: error.message,
    });
    res.status(500).json({ error: 'Failed to download selected photos' });
  }
});


// View single photo (with watermark if enabled)
router.get('/:slug/photo/:photoId',
  verifyGalleryAccess,
  async (req, res) => {
    try {
      const { photoId } = req.params;

      const photo = await db('photos')
        .where({ id: photoId, event_id: req.event.id })
        .first();


      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      // Check if this is a video
      const isVideo = photo.media_type === 'video' || (photo.mime_type && photo.mime_type.startsWith('video/'));

      // Check protection level - basic and standard protection allow direct JWT access
      const protectionLevel = req.event.protection_level || 'standard';

      if (protectionLevel === 'enhanced' || protectionLevel === 'maximum') {
        // For enhanced/maximum protection, redirect to secure endpoint
        return res.status(302).json({
          error: 'Secure access required',
          secureEndpoint: `/api/secure-images/${req.params.slug}/generate-token`,
          photoId: photoId
        });
      }

      // Resolve the absolute file path for this photo, supporting both managed and external reference modes
      const { resolvePhotoFilePath } = require('../services/photoResolver');
      const fs = require('fs');

      let filePath;
      try {
        filePath = resolvePhotoFilePath(req.event, photo);
      } catch (resolveError) {
        logger.error('Failed to resolve photo path', {
          slug: req.params.slug,
          photoId,
          eventId: req.event.id,
          error: resolveError.message,
          photoPath: photo.path,
          photoFilename: photo.filename
        });
        return res.status(404).json({ error: 'Photo file not found' });
      }

      // Verify file exists before attempting to serve
      if (!fs.existsSync(filePath)) {
        logger.error('Photo file does not exist at resolved path', {
          slug: req.params.slug,
          photoId,
          eventId: req.event.id,
          resolvedPath: filePath,
          photoPath: photo.path
        });
        return res.status(404).json({ error: 'Photo file not found' });
      }

      // Log access - temporarily disabled for debugging
      // await secureImageService.logImageAccess(
      //   photoId,
      //   req.event.id,
      //   req.clientInfo,
      //   'view_basic'
      // );

      // Handle video streaming with range requests
      if (isVideo) {
        const stat = fs.statSync(filePath);
        const fileSize = stat.size;
        const range = req.headers.range;

        if (range) {
          // Parse range header
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
          const chunksize = (end - start) + 1;
          const file = fs.createReadStream(filePath, { start, end });

          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunksize,
            'Content-Type': photo.mime_type || 'video/mp4',
            'Cache-Control': 'private, max-age=7200',
            'X-Protection-Level': 'basic'
          });

          file.pipe(res);
        } else {
          // No range request, send entire file
          res.writeHead(200, {
            'Content-Length': fileSize,
            'Content-Type': photo.mime_type || 'video/mp4',
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=7200',
            'X-Protection-Level': 'basic'
          });

          fs.createReadStream(filePath).pipe(res);
        }
        return;
      }

      // Handle images (existing logic)
      // Get watermark settings
      const watermarkSettings = await watermarkService.getWatermarkSettings();

      // Generate ETag based on photo id, modification time, and watermark settings
      // This ensures cache invalidation when watermark settings change
      const stat = fs.statSync(filePath);
      const watermarkHash = watermarkSettings?.enabled
        ? `-wm${watermarkSettings.opacity}${watermarkSettings.position}${watermarkSettings.size}`
        : '-nowm';
      const etag = `"${photoId}-${stat.mtime.getTime()}${watermarkHash}"`;

      // Check if client has valid cached version
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      if (watermarkSettings && watermarkSettings.enabled) {
        // Try to serve pre-generated watermarked file for instant loading
        if (photo.watermark_path) {
          const watermarkFilePath = path.join(getStoragePath(), photo.watermark_path);
          try {
            // Check if pre-generated watermark file exists
            if (fs.existsSync(watermarkFilePath)) {
              res.set({
                'Content-Type': photo.mime_type || 'image/jpeg',
                'Cache-Control': 'private, max-age=7200',
                'ETag': etag,
                'X-Protection-Level': 'basic'
              });
              return res.sendFile(watermarkFilePath);
            }
          } catch (err) {
            // File doesn't exist or error, fall through to on-the-fly generation
            logger.warn(`Pre-generated watermark not found for photo ${photoId}, falling back to on-the-fly`);
          }
        }

        // Fallback: Apply watermark on-the-fly (slower, but ensures image is served)
        // Also queue regeneration for next time
        const watermarkedBuffer = await watermarkService.applyWatermark(filePath, watermarkSettings);

        // Queue watermark generation in background for next request
        watermarkGeneratorService.generateForPhoto(photo.id)
          .catch(err => logger.warn(`Background watermark generation failed for photo ${photo.id}:`, err.message));

        res.set({
          'Content-Type': photo.mime_type || 'image/jpeg',
          'Cache-Control': 'private, max-age=7200', // Cache for 30 minutes
          'ETag': etag,
          'X-Protection-Level': 'basic'
        });

        res.send(watermarkedBuffer);
      } else {
        // Serve a downscaled WebP display variant for viewing — the true
        // original (used by downloads) can be tens of MB straight off a
        // camera, far more than any screen needs to render. Falls back to
        // the original file if display-variant generation fails for any
        // reason, so a photo is never fully blocked from viewing.
        const displayRelPath = await ensureDisplayImage(filePath);

        if (displayRelPath) {
          // A screen-sized copy when the viewer asks for one of
          // DISPLAY_SIZES; the full display copy otherwise or on failure.
          const sizedRelPath = req.query.w ? await ensureDisplayAtSize(displayRelPath, req.query.w) : null;
          const displayAbsolutePath = path.join(getStoragePath(), sizedRelPath || displayRelPath);
          res.set({
            'Content-Type': 'image/webp',
            'Cache-Control': 'private, max-age=7200',
            'ETag': sizedRelPath ? etag.replace(/"$/, `-s${req.query.w}"`) : etag,
            'X-Protection-Level': 'basic'
          });
          return res.sendFile(displayAbsolutePath);
        }

        // Fallback: send original file with basic protection headers
        res.set({
          'Cache-Control': 'private, max-age=7200',
          'ETag': etag,
          'X-Protection-Level': 'basic'
        });
        // Ensure absolute path for res.sendFile
        const absolutePath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
        res.sendFile(absolutePath);
      }
    } catch (error) {
      logger.error('Error serving photo:', {
        error: error.message,
        stack: error.stack,
        photoId: req.params.photoId,
        eventId: req.event?.id
      });
      res.status(500).json({ error: 'Failed to serve photo' });
    }
  }
);

// Serve hover-preview clip: short, muted montage shown on hover / in-view.
// Videos only, and only if one was generated.
//
// Intentionally NOT written to access_logs: a hover is not a view, and logging
// them would swamp the gallery's real view statistics.
router.get('/:slug/preview/:photoId',
  verifyGalleryAccess,
  async (req, res) => {
    try {
      const { photoId } = req.params;

      const photo = await db('photos')
        .where({ id: photoId, event_id: req.event.id })
        .first();

      if (!photo || !photo.preview_path) {
        return res.status(404).json({ error: 'Preview not found' });
      }

      const storageRoot = getStoragePath();
      const previewPath = path.resolve(storageRoot, photo.preview_path);

      // Never serve outside the storage root.
      if (!previewPath.startsWith(path.resolve(storageRoot) + path.sep)) {
        logger.warn('Rejected preview path outside storage root', { photoId });
        return res.status(404).json({ error: 'Preview not found' });
      }

      const fs = require('fs');
      if (!fs.existsSync(previewPath)) {
        return res.status(404).json({ error: 'Preview not found' });
      }

      const stat = fs.statSync(previewPath);
      const etag = `"preview-${photoId}-${stat.mtime.getTime()}"`;

      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      // Previews are ~30KB, so serve the whole body - no range handling needed.
      res.set({
        'Content-Type': 'video/mp4',
        'Content-Length': stat.size,
        'Cache-Control': 'private, max-age=86400',
        'ETag': etag,
        'X-Content-Type-Options': 'nosniff'
      });

      fs.createReadStream(previewPath).pipe(res);
    } catch (error) {
      logger.error('Error serving hover preview:', { error: error.message });
      res.status(500).json({ error: 'Failed to serve preview' });
    }
  }
);

// Serve thumbnail

// Thumbnails keep the original photo's extension (thumb_wedding_0001.jpg) while
// holding whatever thumbnail_format produced, which here is WebP — so the name
// cannot be trusted to describe the bytes. Read the magic number instead. It is
// a 12-byte read against a file that was just stat()ed, so it is already warm.
async function detectImageMime(filePath) {
  const fsp = require('fs').promises;
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(12), 0, 12, 0);
    if (bytesRead >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      return 'image/webp';
    }
    if (bytesRead >= 8 && buffer.toString('hex', 0, 8) === '89504e470d0a1a0a') {
      return 'image/png';
    }
    if (bytesRead >= 3 && buffer.toString('hex', 0, 3) === 'ffd8ff') {
      return 'image/jpeg';
    }
  } catch (error) {
    // Fall through to the historical default.
  } finally {
    await handle?.close();
  }
  return 'image/jpeg';
}

router.get('/:slug/thumbnail/:photoId',
  verifyGalleryAccess,
  async (req, res) => {
    try {
      const { photoId } = req.params;

      const photo = await db('photos')
        .where({ id: photoId, event_id: req.event.id })
        .first();

      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      // ?w= asks for a size tier. Without it the caller gets the single large
      // thumbnail, which is what every existing client already expects.
      const thumbnailPath =
        (req.query.w ? await ensureThumbnailAtWidth(photo, req.query.w) : null) ||
        (await ensureThumbnail(photo));

      if (!thumbnailPath) {
        logger.error(`Failed to generate thumbnail for photo ${photoId}`);
        return res.status(404).json({ error: 'Thumbnail generation failed' });
      }

      const thumbPath = path.join(getStoragePath(), thumbnailPath);

      // Log thumbnail access
      await secureImageService.logImageAccess(
        photoId,
        req.event.id,
        req.clientInfo,
        'thumbnail'
      );

      // Check if watermarks are enabled and apply to thumbnail
      const watermarkSettings = await watermarkService.getWatermarkSettings();

      // Generate ETag based on photo id, thumbnail modification time, and watermark settings
      const fs = require('fs');
      const stat = fs.statSync(thumbPath);
      const watermarkHash = watermarkSettings?.enabled
        ? `-wm${watermarkSettings.opacity}${watermarkSettings.position}${watermarkSettings.size}`
        : '-nowm';
      const etag = `"thumb-${photoId}-${stat.mtime.getTime()}${watermarkHash}"`;

      // Check if client has valid cached version
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      // Set appropriate headers with enhanced security
      // The file is whatever thumbnail_format produced — WebP here. This used
      // to claim image/jpeg unconditionally, which a Blob tolerates but an
      // <img> served alongside nosniff does not.
      const thumbnailMime = await detectImageMime(thumbPath);

      res.set({
        'Content-Type': thumbnailMime,
        // Immutable per photo and already ETagged; a week lets a returning
        // visitor scroll the gallery without refetching a single tile.
        'Cache-Control': 'private, max-age=604800',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-Protected-Thumbnail': 'true',
        'ETag': etag
      });

      if (watermarkSettings && watermarkSettings.enabled) {
        // Apply watermark to thumbnail
        const watermarkedBuffer = await watermarkService.applyWatermark(thumbPath, watermarkSettings);
        res.send(watermarkedBuffer);
      } else {
        // Send file without watermark
        res.sendFile(path.resolve(thumbPath));
      }
    } catch (error) {
      logger.error('Error serving thumbnail:', {
        error: error.message,
        photoId: req.params.photoId,
        eventId: req.event?.id
      });
      res.status(500).json({ error: 'Failed to serve thumbnail' });
    }
  }
);

// Serve hero-optimized image (1920x1080 for full-width hero sections)
router.get('/:slug/hero/:photoId',
  verifyGalleryAccess,
  async (req, res) => {
    try {
      const { photoId } = req.params;

      const photo = await db('photos')
        .where({ id: photoId, event_id: req.event.id })
        .first();

      if (!photo) {
        return res.status(404).json({ error: 'Photo not found' });
      }

      // Check if this is a video - videos don't get hero images
      const isVideo = photo.media_type === 'video' || (photo.mime_type && photo.mime_type.startsWith('video/'));
      if (isVideo) {
        // For videos, redirect to the regular photo endpoint
        return res.redirect(`/api/gallery/${req.params.slug}/photo/${photoId}`);
      }

      // Ensure hero image exists and is valid, regenerate if needed
      const heroPath = await ensureHeroImage(photo);

      if (!heroPath) {
        // If hero generation fails, fall back to original photo
        logger.warn(`Failed to generate hero image for photo ${photoId}, falling back to original`);
        return res.redirect(`/api/gallery/${req.params.slug}/photo/${photoId}`);
      }

      // A screen-sized copy when the client asks for one of HERO_WIDTHS; the
      // full 3840px cover otherwise, or if building the copy fails.
      const sizedHeroPath = req.query.w ? await ensureHeroAtWidth(heroPath, req.query.w) : null;
      const heroFullPath = path.join(getStoragePath(), sizedHeroPath || heroPath);
      const fs = require('fs');

      // Verify file exists before attempting to serve
      if (!fs.existsSync(heroFullPath)) {
        logger.error('Hero image file does not exist at resolved path', {
          slug: req.params.slug,
          photoId,
          eventId: req.event.id,
          resolvedPath: heroFullPath
        });
        return res.redirect(`/api/gallery/${req.params.slug}/photo/${photoId}`);
      }

      // Get file stats for ETag
      const stat = fs.statSync(heroFullPath);
      const etag = `"hero-${photoId}-${sizedHeroPath ? `w${req.query.w}-` : ''}${stat.mtime.getTime()}"`;

      // Check if client has valid cached version
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }

      // Check if watermarks should be applied
      const watermarkSettings = await watermarkService.getWatermarkSettings();

      res.set({
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'private, max-age=14400', // Cache for 1 hour
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'X-Content-Type-Options': 'nosniff',
        'X-Hero-Image': 'true',
        'ETag': etag
      });

      if (watermarkSettings && watermarkSettings.enabled) {
        // Apply watermark to hero image
        const watermarkedBuffer = await watermarkService.applyWatermark(heroFullPath, watermarkSettings);
        res.send(watermarkedBuffer);
      } else {
        // Send hero image without watermark
        res.sendFile(path.resolve(heroFullPath));
      }
    } catch (error) {
      logger.error('Error serving hero image:', {
        error: error.message,
        photoId: req.params.photoId,
        eventId: req.event?.id
      });
      // Fall back to original photo on any error
      res.redirect(`/api/gallery/${req.params.slug}/photo/${req.params.photoId}`);
    }
  }
);

// Public gallery preview image (no auth) - used for social link preview cards
// (Open Graph/Twitter). Deliberately unauthenticated: exposes one designated
// cover photo so shared gallery links render a real image in chat apps and
// social platforms, the same way Pixieset's own link previews behave.
router.get('/:slug/preview-image', async (req, res) => {
  try {
    const { slug } = req.params;

    // Accept the share token as well as the slug: the meta tags point here
    // using whichever identifier the visitor arrived with, and a shared link
    // carries the token.
    const event = await db('events')
      .where({ is_active: formatBoolean(true), is_archived: formatBoolean(false) })
      .andWhere((builder) => builder.where({ slug }).orWhere({ share_token: slug }))
      .select('id', 'hero_photo_id')
      .first();

    if (!event) {
      return res.status(404).end();
    }

    let photo = null;
    if (event.hero_photo_id) {
      photo = await db('photos').where({ id: event.hero_photo_id, event_id: event.id }).first();
    }
    if (!photo) {
      photo = await db('photos')
        .where({ event_id: event.id })
        .whereNot('media_type', 'video')
        .orderBy('id', 'asc')
        .first();
    }

    if (!photo) {
      return res.status(404).end();
    }

    const heroPath = await ensureHeroImage(photo);
    if (!heroPath) {
      return res.status(404).end();
    }

    const fs = require('fs');
    const heroFullPath = path.join(getStoragePath(), heroPath);
    if (!fs.existsSync(heroFullPath)) {
      return res.status(404).end();
    }

    // Social crawlers want a modest 1200x630 card, not the full 4K hero.
    // WhatsApp in particular tends to silently skip the preview on multi-MB
    // images, so serve a small JPEG (cached on disk after first generation).
    const previewDir = path.join(getStoragePath(), 'preview');
    const previewFullPath = path.join(previewDir, `og_${event.id}_${photo.id}.jpg`);

    if (!fs.existsSync(previewFullPath)) {
      const sharp = require('sharp');
      await fs.promises.mkdir(previewDir, { recursive: true });
      await sharp(heroFullPath, { failOnError: false })
        .resize(1200, 630, { fit: 'cover', position: 'attention' })
        .jpeg({ quality: 82, progressive: true })
        .toFile(previewFullPath);
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.resolve(previewFullPath));
  } catch (error) {
    logger.error('Error serving gallery preview image:', { error: error.message, slug: req.params.slug });
    res.status(500).end();
  }
});

// Get feedback settings for gallery
router.get('/:slug/feedback-settings', verifyGalleryAccess, async (req, res) => {
  try {
    const feedbackService = require('../services/feedbackService');
    const settings = await feedbackService.getEventFeedbackSettings(req.event.id);
    
    res.json({
      feedback_enabled: settings.feedback_enabled || false,
      allow_ratings: settings.allow_ratings,
      allow_likes: settings.allow_likes, 
      allow_comments: settings.allow_comments,
      allow_favorites: settings.allow_favorites,
      show_feedback_to_guests: settings.show_feedback_to_guests
    });
  } catch (error) {
    console.error('Error fetching feedback settings:', error);
    res.status(500).json({ error: 'Failed to fetch feedback settings' });
  }
});

// Get photo stats
router.get('/:slug/stats', verifyGalleryAccess, async (req, res) => {
  try {
    const totalPhotos = await db('photos')
      .where('event_id', req.event.id)
      .count('id as count')
      .first();
    
    const totalViews = await db('access_logs')
      .where('event_id', req.event.id)
      .where('action', 'view')
      .count('id as count')
      .first();
    
    const totalDownloads = await db('photos')
      .where('event_id', req.event.id)
      .sum('download_count as total')
      .first();
    
    const uniqueVisitors = await db('access_logs')
      .where('event_id', req.event.id)
      .countDistinct('ip_address as count')
      .first();
    
    res.json({
      total_photos: totalPhotos.count,
      total_views: totalViews.count,
      total_downloads: totalDownloads.total || 0,
      unique_visitors: uniqueVisitors.count
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// User photo upload endpoint
router.post('/:eventId/upload', verifyGalleryAccess, async (req, res) => {
  try {
    const eventId = parseInt(req.params.eventId);

    // Verify the event matches the token
    if (req.event.id !== eventId) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Check if user uploads are allowed
    if (!req.event.allow_user_uploads) {
      return res.status(403).json({ error: 'User uploads are not allowed for this event' });
    }

    // Ensure temp upload directory exists
    const fs = require('fs');
    const tempUploadDir = '/tmp/uploads/';
    if (!fs.existsSync(tempUploadDir)) {
      try {
        fs.mkdirSync(tempUploadDir, { recursive: true, mode: 0o755 });
        logger.info('Created temp upload directory:', tempUploadDir);
      } catch (mkdirErr) {
        logger.error('Failed to create temp upload directory:', mkdirErr);
        return res.status(500).json({ error: 'Server configuration error: unable to create upload directory' });
      }
    }

    // Import multer and photo processing
    const multer = require('multer');
    const { getAllowedMimeTypes } = require('../services/uploadSettings');
    const { validateFileType } = require('../utils/fileSecurityUtils');

    // Resolve allowed MIME types from settings
    let allowedMimeTypes;
    try {
      allowedMimeTypes = await getAllowedMimeTypes();
    } catch {
      allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp'];
    }

    const upload = multer({
      dest: tempUploadDir,
      defParamCharset: 'utf8',
      limits: {
        fileSize: 50 * 1024 * 1024, // 50MB
        files: 10 // Max 10 files at once
      },
      fileFilter: (req, file, cb) => {
        if (validateFileType(file.originalname, file.mimetype, allowedMimeTypes)) {
          cb(null, true);
        } else {
          cb(new Error('Invalid file type'));
        }
      }
    }).array('photos', 10);
    
    // Handle upload
    upload(req, res, async (err) => {
      if (err) {
        console.error('Upload error:', err);
        return res.status(400).json({ error: err.message });
      }
      
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ error: 'No files uploaded' });
      }
      
      const { processUploadedPhotos } = require('../services/photoProcessor');
      const categoryId = req.body.category_id || req.event.upload_category_id || null;
      
      try {
        // Process uploaded photos
        const results = await processUploadedPhotos(req.files, eventId, 'user', categoryId);
        
        res.json({ 
          message: 'Photos uploaded successfully',
          count: results.length,
          photos: results
        });
      } catch (processError) {
        console.error('Photo processing error:', processError);
        res.status(500).json({ error: 'Failed to process photos' });
      }
    });
  } catch (error) {
    console.error('Upload route error:', error);
    res.status(500).json({ error: 'Failed to upload photos' });
  }
});

/**
 * GET /:slug/css-template
 * Get custom CSS template for gallery (public endpoint)
 */
router.get('/:slug/css-template', async (req, res) => {
  try {
    const { slug } = req.params;

    // Find the event by slug
    const event = await db('events')
      .where({ slug })
      .select('css_template_id')
      .first();

    if (!event || !event.css_template_id) {
      // No custom CSS - return 204 No Content
      return res.status(204).send();
    }

    // Get the template if it's enabled
    const template = await db('css_templates')
      .where({ id: event.css_template_id, is_enabled: true })
      .select('css_content')
      .first();

    if (!template || !template.css_content) {
      return res.status(204).send();
    }

    // Return CSS with caching headers
    res.setHeader('Content-Type', 'text/css');
    res.setHeader('Cache-Control', 'public, max-age=3600'); // 1 hour cache
    res.send(template.css_content);
  } catch (error) {
    console.error('Get CSS template error:', error);
    res.status(500).send('/* Error loading template */');
  }
});

module.exports = router;
