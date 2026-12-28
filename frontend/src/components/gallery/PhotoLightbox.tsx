import React, { useState, useEffect } from 'react';
import { useDevToolsProtection } from '../../hooks/useDevToolsProtection';
import { X, ChevronLeft, ChevronRight, Download, ZoomIn, ZoomOut, Heart, Loader2, Play, Pause } from 'lucide-react';
import type { Photo } from '../../types';
import { savePhoto } from '../../utils/photoSaver';
import { AuthenticatedImage } from '../common';
import { PhotoFeedback } from './PhotoFeedback';
import { feedbackService } from '../../services/feedback.service';
import { FeedbackIdentityModal } from './FeedbackIdentityModal';
import { VideoPlayer } from './VideoPlayer';
import { buildResourceUrl } from '../../utils/url';

interface PhotoLightboxProps {
  photos: Photo[];
  initialIndex: number;
  onClose: () => void;
  slug: string;
  feedbackEnabled?: boolean;
  allowDownloads?: boolean;
  protectionLevel?: 'basic' | 'standard' | 'enhanced' | 'maximum';
  useEnhancedProtection?: boolean;
  useCanvasRendering?: boolean;
  initialShowFeedback?: boolean;
  onFeedbackChange?: () => void;
  disableRightClick?: boolean;
  enableDevtoolsProtection?: boolean;
  initialAutoPlay?: boolean;
}

const SLIDESHOW_INTERVAL_MS = 4000;
const SWIPE_THRESHOLD_PX = 50;

// Box sizes the photo endpoint will build on request (the photo fits inside a
// square of that size); anything larger gets the full 2560px display copy.
// Kept in step with DISPLAY_SIZES on the backend.
const VIEWER_TIERS = [1080, 1600, 2048];

// The viewer shows the whole photo (object-contain), so what it needs is the
// photo's long edge at the size it is actually drawn on this screen. A
// landscape photo on a portrait phone is only 375px wide: sending it 2560px
// (about 570KB) was seven times the pixels the screen could show. DPR capped
// at 2 and 15% leeway, as for the cover.
const pickViewerSize = (photo: Photo): number | null => {
  if (typeof window === 'undefined' || !photo.width || !photo.height) return null;
  const scale = Math.min(window.innerWidth / photo.width, window.innerHeight / photo.height, 1);
  const needed = Math.max(photo.width, photo.height) * scale * Math.min(window.devicePixelRatio || 1, 2);
  return VIEWER_TIERS.find((s) => s >= needed * 0.85) ?? null;
};

// Zoomed in, the full display copy is worth its weight: that is when someone
// is checking a face or a detail.
const viewerSrc = (photo: Photo, zoomed: boolean): string => {
  const url = photo.url;
  if (zoomed || !url || !url.includes('/photo/')) return url;
  const size = pickViewerSize(photo);
  if (!size) return url;
  return `${url}${url.includes('?') ? '&' : '?'}w=${size}`;
};

export const PhotoLightbox: React.FC<PhotoLightboxProps> = ({
  photos,
  initialIndex,
  onClose,
  slug,
  feedbackEnabled = false,
  allowDownloads = true,
  protectionLevel = 'standard',
  useEnhancedProtection = false,
  useCanvasRendering = false,
  initialShowFeedback = false,
  onFeedbackChange,
  disableRightClick = false,
  enableDevtoolsProtection = false,
  initialAutoPlay = false,
}) => {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [zoom, setZoom] = useState(1);
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [touchDistance, setTouchDistance] = useState<number | null>(null);
  const [swipeStart, setSwipeStart] = useState<{ x: number; y: number } | null>(null);
  const [isPlaying, setIsPlaying] = useState(initialAutoPlay);
  const [showFeedback, setShowFeedback] = useState(initialShowFeedback);
  const [isSmallScreen, setIsSmallScreen] = useState<boolean>(typeof window !== 'undefined' ? window.innerWidth < 640 : false);
  const [feedbackSettings, setFeedbackSettings] = useState<{
    feedback_enabled?: boolean;
    allow_likes?: boolean;
    allow_ratings?: boolean;
    require_name_email?: boolean;
  } | null>(null);
  const [myLiked, setMyLiked] = useState<boolean>(false);
  const [likeCount, setLikeCount] = useState<number>(0);
  const [savedIdentity, setSavedIdentity] = useState<{ name: string; email: string } | null>(null);
  const [showIdentityModal, setShowIdentityModal] = useState(false);
  const [pendingLike, setPendingLike] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);

  useEffect(() => {
    const onResize = () => setIsSmallScreen(window.innerWidth < 640);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Reset image loaded state when changing photos
  useEffect(() => {
    setImageLoaded(false);
  }, [currentIndex]);
  
  const currentPhoto = photos[currentIndex];
  
  // DevTools protection - enabled by individual setting OR legacy protection level
  const devToolsEnabled = enableDevtoolsProtection || (useEnhancedProtection && (protectionLevel === 'enhanced' || protectionLevel === 'maximum'));

  useDevToolsProtection({
    enabled: devToolsEnabled,
    detectionSensitivity: protectionLevel === 'maximum' ? 'high' : 'medium',
    onDevToolsDetected: () => {
      console.warn('DevTools detected in photo lightbox');

      // Track analytics
      if (typeof window !== 'undefined' && (window as any).umami) {
        (window as any).umami.track('lightbox_devtools_detected', {
          photoId: currentPhoto.id,
          protectionLevel,
          zoom,
          gallery: slug
        });
      }

      // Close lightbox immediately for maximum protection
      if (protectionLevel === 'maximum') {
        onClose();
      }
    },
    redirectOnDetection: false, // Don't redirect, just close lightbox
  });

  // Right-click blocking in lightbox
  useEffect(() => {
    if (!disableRightClick) return;

    const handleContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      return false;
    };

    document.addEventListener('contextmenu', handleContextMenu);
    return () => {
      document.removeEventListener('contextmenu', handleContextMenu);
    };
  }, [disableRightClick]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      switch (e.key) {
        case 'Escape':
          onClose();
          break;
        case 'ArrowLeft':
          goToPrevious();
          break;
        case 'ArrowRight':
          goToNext();
          break;
        case '+':
        case '=':
          handleZoomIn();
          break;
        case '-':
        case '_':
          handleZoomOut();
          break;
        case 'd':
        case 'D':
          if (allowDownloads) {
            handleDownload();
          }
          break;
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    document.body.style.overflow = 'hidden';
    
    // Add protection class to body for maximum security
    if (protectionLevel === 'maximum') {
      document.body.classList.add('protection-maximum');
    } else if (protectionLevel === 'enhanced') {
      document.body.classList.add('protection-enhanced');
    }

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = '';
      
      // Remove protection classes from body
      document.body.classList.remove('protection-maximum', 'protection-enhanced');
    };
  }, [currentIndex]);

  // Have the neighbours ready, so a swipe shows the next photo at once. Only
  // after this one is in: it must not share its bandwidth with them.
  useEffect(() => {
    if (!imageLoaded || photos.length < 2) return;
    const neighbours = [currentIndex + 1, currentIndex - 1]
      .map((i) => photos[(i + photos.length) % photos.length])
      .filter((p) => p.media_type !== 'video' && !p.requires_token && p.url?.startsWith('/'));
    neighbours.forEach((p) => {
      const img = new Image();
      img.decoding = 'async';
      img.src = buildResourceUrl(viewerSrc(p, false));
    });
  }, [imageLoaded, currentIndex, photos]);

  // Load feedback settings once
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const settings = await feedbackService.getGalleryFeedbackSettings(slug);
        if (mounted) setFeedbackSettings(settings as any);
      } catch {
        // ignore
      }
    })();
    return () => { mounted = false; };
  }, [slug]);

  // Load my feedback for the current photo
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        if (!feedbackSettings?.feedback_enabled) return;
        const data = await feedbackService.getPhotoFeedback(slug, String(currentPhoto.id));
        if (!mounted) return;
        setMyLiked(!!data.my_feedback.liked);
        setLikeCount(Number(data.summary?.like_count) || 0);
      } catch {
        // ignore
      }
    })();
    return () => { mounted = false; };
  }, [slug, currentPhoto.id, feedbackSettings?.feedback_enabled]);

  const submitLike = async () => {
    const needIdentity = feedbackSettings?.require_name_email && !savedIdentity;
    if (needIdentity) {
      setPendingLike(true);
      setShowIdentityModal(true);
      return;
    }
    await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
      feedback_type: 'like',
      guest_name: savedIdentity?.name,
      guest_email: savedIdentity?.email,
    });
    setMyLiked(prev => {
      const next = !prev;
      setLikeCount(c => Math.max(0, c + (next ? 1 : -1)));
      return next;
    });
  };

  // Slideshow autoplay: advances on a timer while playing, pauses itself the
  // moment the viewer takes any manual action (arrows, swipe, keyboard).
  useEffect(() => {
    if (!isPlaying || photos.length <= 1) return;
    const id = setInterval(() => {
      setCurrentIndex((prev) => (prev < photos.length - 1 ? prev + 1 : 0));
      resetZoom();
    }, SLIDESHOW_INTERVAL_MS);
    return () => clearInterval(id);
  }, [isPlaying, photos.length]);

  const goToPrevious = () => {
    setIsPlaying(false);
    setCurrentIndex((prev) => (prev > 0 ? prev - 1 : photos.length - 1));
    resetZoom();
  };

  const goToNext = () => {
    setIsPlaying(false);
    setCurrentIndex((prev) => (prev < photos.length - 1 ? prev + 1 : 0));
    resetZoom();
  };

  const resetZoom = () => {
    setZoom(1);
    setDragOffset({ x: 0, y: 0 });
  };

  const handleZoomIn = () => {
    setZoom((prev) => Math.min(prev + 0.5, 3));
  };

  const handleZoomOut = () => {
    setZoom((prev) => Math.max(prev - 0.5, 1));
    if (zoom - 0.5 <= 1) {
      setDragOffset({ x: 0, y: 0 });
    }
  };

  const handleDownload = () => {
    if (!allowDownloads) return;
    savePhoto(slug, currentPhoto);
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (zoom > 1) {
      setIsDragging(true);
      setDragStart({ x: e.clientX - dragOffset.x, y: e.clientY - dragOffset.y });
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (isDragging && zoom > 1) {
      setDragOffset({
        x: e.clientX - dragStart.x,
        y: e.clientY - dragStart.y,
      });
    }
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  const handleImageClick = (e: React.MouseEvent) => {
    // Only close if clicking the background, not the image
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  // Touch event handlers for pinch-to-zoom and single-finger swipe navigation
  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const touch1 = e.touches[0];
      const touch2 = e.touches[1];
      const distance = Math.hypot(
        touch2.clientX - touch1.clientX,
        touch2.clientY - touch1.clientY
      );
      setTouchDistance(distance);
      setSwipeStart(null);
    } else if (e.touches.length === 1 && zoom <= 1) {
      setSwipeStart({ x: e.touches[0].clientX, y: e.touches[0].clientY });
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && touchDistance !== null) {
      const touch1 = e.touches[0];
      const touch2 = e.touches[1];
      const newDistance = Math.hypot(
        touch2.clientX - touch1.clientX,
        touch2.clientY - touch1.clientY
      );
      
      const scale = newDistance / touchDistance;
      const newZoom = Math.max(1, Math.min(3, zoom * scale));
      setZoom(newZoom);
      setTouchDistance(newDistance);
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    setTouchDistance(null);

    if (swipeStart && zoom <= 1 && e.changedTouches.length > 0) {
      const touch = e.changedTouches[0];
      const deltaX = touch.clientX - swipeStart.x;
      const deltaY = touch.clientY - swipeStart.y;

      // Require a clearly horizontal gesture so vertical scroll attempts
      // (e.g. on the feedback panel) don't get mistaken for navigation.
      if (Math.abs(deltaX) > SWIPE_THRESHOLD_PX && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
        if (deltaX < 0) {
          goToNext();
        } else {
          goToPrevious();
        }
      }
    }
    setSwipeStart(null);
  };

  // Apply protection class to the lightbox container
  const lightboxClass = useEnhancedProtection ? 
    `fixed inset-0 bg-black z-50 flex items-center justify-center protected-image protection-${protectionLevel}` :
    'fixed inset-0 bg-black z-50 flex items-center justify-center';

  const desktopFeedbackWidth = 416; // 26rem; keep in sync with panel width
  const isDesktopFeedback = showFeedback && !isSmallScreen;

  return (
    <div className={lightboxClass}>
      {/* Close button */}
      <button
        onClick={onClose}
        className="absolute top-4 p-2 bg-black/40 hover:bg-black/60 backdrop-blur-md border border-white/10 shadow-[0_2px_10px_rgba(0,0,0,0.35)] rounded-full transition-colors z-30"
        aria-label="Close"
        style={{ right: isDesktopFeedback ? `${desktopFeedbackWidth + 16}px` : '1rem' }}
      >
        <X className="w-6 h-6 text-white" />
      </button>

      {/* Navigation buttons */}
      <button
        onClick={goToPrevious}
        className="absolute left-4 top-1/2 -translate-y-1/2 p-2 bg-black/40 hover:bg-black/60 backdrop-blur-md border border-white/10 shadow-[0_2px_10px_rgba(0,0,0,0.35)] rounded-full transition-colors z-20"
        aria-label="Previous photo"
      >
        <ChevronLeft className="w-6 h-6 text-white" />
      </button>

      {!showFeedback || !isSmallScreen ? (
        <button
          onClick={goToNext}
          className="absolute top-1/2 -translate-y-1/2 p-2 bg-black/40 hover:bg-black/60 backdrop-blur-md border border-white/10 shadow-[0_2px_10px_rgba(0,0,0,0.35)] rounded-full transition-colors z-30"
          aria-label="Next photo"
          style={{ right: isDesktopFeedback ? `${desktopFeedbackWidth + 16}px` : '1rem' }}
        >
          <ChevronRight className="w-6 h-6 text-white" />
        </button>
      ) : null}

      {/* Bottom toolbar */}
      <div
        className="absolute bottom-0 left-0 bg-gradient-to-t from-black/80 to-transparent p-4 z-20"
        style={{ right: isDesktopFeedback ? `${desktopFeedbackWidth}px` : 0 }}
      >
        <div className="max-w-4xl mx-auto flex items-center justify-between">
          <div className="text-white">
            <p className="text-sm opacity-75">
              <span className="px-2.5 py-1 rounded-full bg-black/40 backdrop-blur-md border border-white/10 tabular-nums">{currentIndex + 1} / {photos.length}</span>
            </p>
          </div>
          
          <div className="flex items-center gap-2">
            <button
              onClick={handleZoomOut}
              disabled={zoom <= 1}
              className="p-2 bg-black/40 hover:bg-black/60 backdrop-blur-md border border-white/10 shadow-[0_2px_10px_rgba(0,0,0,0.35)] rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label="Zoom out"
            >
              <ZoomOut className="w-5 h-5 text-white" />
            </button>
            <button
              onClick={handleZoomIn}
              disabled={zoom >= 3}
              className="p-2 bg-black/40 hover:bg-black/60 backdrop-blur-md border border-white/10 shadow-[0_2px_10px_rgba(0,0,0,0.35)] rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              aria-label="Zoom in"
            >
              <ZoomIn className="w-5 h-5 text-white" />
            </button>
            
            {photos.length > 1 && (isPlaying || currentPhoto.media_type !== 'video') && (
              <button
                onClick={() => setIsPlaying((prev) => !prev)}
                className="p-2 bg-black/40 hover:bg-black/60 backdrop-blur-md border border-white/10 shadow-[0_2px_10px_rgba(0,0,0,0.35)] rounded-full transition-colors"
                aria-label={isPlaying ? 'Pause slideshow' : 'Play slideshow'}
                title={isPlaying ? 'Pause slideshow' : 'Play slideshow'}
              >
                {isPlaying ? (
                  <Pause className="w-5 h-5 text-white" />
                ) : (
                  <Play className="w-5 h-5 text-white" />
                )}
              </button>
            )}

            <div className="w-px h-6 bg-white/20 mx-2" />

            {allowDownloads && (
              <button
                onClick={handleDownload}
                className="p-2 bg-black/40 hover:bg-black/60 backdrop-blur-md border border-white/10 shadow-[0_2px_10px_rgba(0,0,0,0.35)] rounded-full transition-colors"
                aria-label="Download photo"
              >
                <Download className="w-5 h-5 text-white" />
              </button>
            )}

            {/* Inline Like */}
            {feedbackEnabled && feedbackSettings?.allow_likes && (
              <div className="flex items-center gap-1">
                <button
                  onClick={submitLike}
                  className={`p-2 rounded-full transition-colors ${myLiked ? 'bg-red-500/80 hover:bg-red-500' : 'bg-black/40 hover:bg-black/60 backdrop-blur-md border border-white/10 shadow-[0_2px_10px_rgba(0,0,0,0.35)]'}`}
                  aria-label={myLiked ? 'Unlike photo' : 'Like photo'}
                  title={myLiked ? 'Unlike' : 'Like'}
                >
                  <Heart className={`w-5 h-5 ${myLiked ? 'text-white' : 'text-white'}`} />
                </button>
                <span className="text-white text-xs min-w-[1.5rem] text-center select-none">{likeCount}</span>
              </div>
            )}

          </div>
        </div>
      </div>

      {/* Image/Video container */}
      <div
        className="absolute top-0 left-0 bottom-0 flex items-center justify-center z-0"
        onClick={currentPhoto.media_type === 'video' ? undefined : handleImageClick}
        onMouseDown={currentPhoto.media_type === 'video' ? undefined : handleMouseDown}
        onMouseMove={currentPhoto.media_type === 'video' ? undefined : handleMouseMove}
        onMouseUp={currentPhoto.media_type === 'video' ? undefined : handleMouseUp}
        onMouseLeave={currentPhoto.media_type === 'video' ? undefined : handleMouseUp}
        onTouchStart={currentPhoto.media_type === 'video' ? undefined : handleTouchStart}
        onTouchMove={currentPhoto.media_type === 'video' ? undefined : handleTouchMove}
        onTouchEnd={currentPhoto.media_type === 'video' ? undefined : handleTouchEnd}
        style={{
          cursor: currentPhoto.media_type === 'video' ? 'default' : (zoom > 1 ? (isDragging ? 'grabbing' : 'grab') : 'default'),
          right: isDesktopFeedback ? `${desktopFeedbackWidth}px` : 0,
        }}
      >
        {/* Loading spinner */}
        {!imageLoaded && currentPhoto.media_type !== 'video' && (
          <div className="absolute inset-0 flex items-center justify-center z-10">
            <Loader2 className="w-12 h-12 text-white animate-spin" />
          </div>
        )}

        {currentPhoto.media_type === 'video' ? (
          <VideoPlayer
            src={currentPhoto.url}
            poster={currentPhoto.thumbnail_url}
            className="max-w-full max-h-full"
            controls={true}
            autoPlay={false}
          />
        ) : (
          <AuthenticatedImage
            src={viewerSrc(currentPhoto, zoom > 1)}
            alt={currentPhoto.filename}
            fallbackSrc={currentPhoto.thumbnail_url || undefined}
            placeholderSrc={currentPhoto.thumbnail_url || undefined}
            className="max-w-full max-h-full object-contain select-none"
            style={{
              transform: `scale(${zoom}) translate(${dragOffset.x / zoom}px, ${dragOffset.y / zoom}px)`,
              transition: isDragging ? 'none' : 'transform 0.2s',
              opacity: imageLoaded ? 1 : 0,
            }}
            draggable={false}
            onLoad={() => setImageLoaded(true)}
            useWatermark={useEnhancedProtection}
            watermarkText={useEnhancedProtection ? `${currentPhoto.filename} - Protected` : undefined}
            isGallery={true}
            slug={slug}
            photoId={currentPhoto.id}
            requiresToken={currentPhoto.requires_token}
            secureUrlTemplate={currentPhoto.secure_url_template}
            protectFromDownload={!allowDownloads || useEnhancedProtection}
            protectionLevel={protectionLevel}
            useEnhancedProtection={useEnhancedProtection}
            useCanvasRendering={useCanvasRendering || protectionLevel === 'maximum'}
            fragmentGrid={protectionLevel === 'enhanced' || protectionLevel === 'maximum'}
            blockKeyboardShortcuts={useEnhancedProtection}
            detectPrintScreen={useEnhancedProtection}
            detectDevTools={protectionLevel === 'enhanced' || protectionLevel === 'maximum'}
            onProtectionViolation={(violationType) => {
              console.warn(`Protection violation in lightbox for photo ${currentPhoto.id}: ${violationType}`);

            // Track analytics
            if (typeof window !== 'undefined' && (window as any).umami) {
              (window as any).umami.track('lightbox_protection_violation', {
                photoId: currentPhoto.id,
                violationType,
                protectionLevel,
                zoom
              });
            }

            // For maximum protection, close lightbox on violation
            if (protectionLevel === 'maximum' &&
                ['devtools_detected', 'print_screen_detected', 'canvas_access_blocked'].includes(violationType)) {
              onClose();
            }
          }}
        />
        )}
      </div>

      {/* Touch/swipe indicators for mobile */}
      <div className="absolute bottom-20 left-1/2 -translate-x-1/2 text-white text-sm opacity-50 pointer-events-none md:hidden z-20">
        Swipe to navigate
      </div>

      {/* Feedback Panel */}
      {showFeedback && (
        <div className="absolute right-0 top-0 bottom-0 w-full sm:w-[26rem] bg-surface shadow-xl z-20 overflow-y-auto flex flex-col border-l border-surface">
          <div className="sticky top-0 bg-surface border-b border-surface px-4 py-3 flex items-center justify-between">
            <h3 className="font-semibold" style={{ color: 'var(--color-text)' }}>Photo Feedback</h3>
            <button
              onClick={() => setShowFeedback(false)}
              className="p-1 hover:bg-black/10 rounded transition-colors"
              aria-label="Close feedback"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <div className="p-4 flex-1 overflow-y-auto">
            <PhotoFeedback
              photoId={String(currentPhoto.id)}
              gallerySlug={slug}
              showComments={true}
              className="space-y-4"
              onFeedbackUpdate={() => {
                if (onFeedbackChange) onFeedbackChange();
              }}
            />
          </div>
        </div>
      )}

      {/* Identity Modal for required name/email */}
      <FeedbackIdentityModal
        isOpen={showIdentityModal}
        onClose={() => { setShowIdentityModal(false); setPendingLike(false); }}
        onSubmit={async (name, email) => {
          setSavedIdentity({ name, email });
          setShowIdentityModal(false);
          if (pendingLike) {
            await feedbackService.submitFeedback(slug, String(currentPhoto.id), {
              feedback_type: 'like',
              guest_name: name,
              guest_email: email,
            });
            setMyLiked(true);
          }
          setPendingLike(false);
        }}
        feedbackType="like"
      />
    </div>
  );
};
