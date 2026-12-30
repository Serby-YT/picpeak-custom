import React, { useState, useMemo, useEffect } from 'react';
import { differenceInDays, parseISO } from 'date-fns';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { Button } from '../common';
import { useGalleryAuth, useTheme } from '../../contexts';
import { useGalleryPhotos, useDownloadAllPhotos } from '../../hooks/useGallery';
import { PhotoGridWithLayouts } from './PhotoGridWithLayouts';
import { ExpirationBanner } from './ExpirationBanner';
import { CountdownTimer } from './CountdownTimer';
import { GalleryLayout } from './GalleryLayout';
import { GallerySidebar } from './GallerySidebar';
import { GalleryCategoryBar } from './GalleryCategoryBar';
import { PhotoFilterBar } from './PhotoFilterBar';
import { UserPhotoUpload } from './UserPhotoUpload';
import type { FilterType } from './GalleryFilter';
import { analyticsService } from '../../services/analytics.service';
import { useDevToolsProtection } from '../../hooks/useDevToolsProtection';
import { GALLERY_THEME_PRESETS } from '../../types/theme.types';
import { api } from '../../config/api';
import { Upload, Menu } from 'lucide-react';
import { galleryService } from '../../services/gallery.service';
import { ClientGallery } from './client/ClientGallery';
import { DownloadAllSheet } from './DownloadAllSheet';
import { PhotoSaveBar } from './PhotoSaveBar';
import { SelectionBar } from './SelectionBar';
import { bytesOf, detectSaveEnvironment, SINGLE_ZIP_MAX_BYTES } from '../../utils/saveSelected';
import { clearDownloadMarker, wantsDownloadSheet } from '../../utils/openInBrowser';
import { useWatermarkSettings } from '../../hooks/useWatermarkSettings';
import { useGalleryCustomCss } from '../../hooks/useGalleryCustomCss';
import type { Photo } from '../../types';
import { getPublicSettings } from '../../services/publicSettings';

interface GalleryViewProps {
  slug: string;
  /** There is a password to come back with, so logging out means something */
  hasPassword?: boolean;
  event: {
    id: number;
    event_name: string;
    event_type: string;
    event_date: string | null;
    welcome_message?: string;
    color_theme?: string;
    expires_at: string | null;
    allow_user_uploads?: boolean;
    upload_category_id?: number | null;
    hero_photo_id?: number | null;
    allow_downloads?: boolean;
  };
}

export const GalleryView: React.FC<GalleryViewProps> = ({ slug, event, hasPassword = false }) => {
  const { t } = useTranslation();
  const { logout } = useGalleryAuth();
  const { setTheme, theme } = useTheme();
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [sortBy, setSortBy] = useState<'date' | 'name' | 'size' | 'rating' | 'capture_date'>('capture_date');
  const [brandingSettings, setBrandingSettings] = useState<any>(null);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [showDownloadSheet, setShowDownloadSheet] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [selectedPhotos, setSelectedPhotos] = useState<Set<number>>(new Set());
  const [feedbackEnabled, setFeedbackEnabled] = useState(false);
  const [isMobile, setIsMobile] = useState(window.innerWidth < 768);
  const { watermarkEnabled } = useWatermarkSettings();

  // Load and inject custom CSS for this gallery
  useGalleryCustomCss(slug);

  const [protectionLevel, setProtectionLevel] = useState<'basic' | 'standard' | 'enhanced' | 'maximum'>('standard');
  const [filterType, setFilterType] = useState<FilterType>('all');
  const [mediaFilter, setMediaFilter] = useState<'all' | 'photo' | 'video'>('all');
  // Read synchronously on the first render rather than in an effect. This used
  // to start as '' and be filled in afterwards, which changed the photos query
  // key and made the gallery fetch its whole photo list a second time — 71KB,
  // twice, on every visit. localStorage is synchronous, so there was never a
  // reason to defer it.
  const [guestId] = useState<string>(() => {
    try {
      let stored = localStorage.getItem('gallery_guest_id');
      if (!stored) {
        stored = `guest_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        localStorage.setItem('gallery_guest_id', stored);
      }
      return stored;
    } catch (error) {
      // Private browsing can refuse storage; a per-render id is still usable.
      return `guest_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }
  });
  const [staticHeroPhoto, setStaticHeroPhoto] = useState<Photo | null>(null);

  const resolveMediaType = (photo: Photo) => {
    if (photo.media_type === 'video' || photo.media_type === 'photo') {
      return photo.media_type;
    }
    if (photo.mime_type && photo.mime_type.startsWith('video/')) {
      return 'video';
    }
    if ((photo as any).type === 'video') {
      return 'video';
    }
    return 'photo';
  };
  
  
  // Fetch photos WITHOUT filter (always get all photos, filter on frontend)
  // This ensures counts are always calculated from the full dataset
  const { data, isLoading, error, refetch } = useGalleryPhotos(slug, 'all', guestId);
  
  // Set protection level when data is available
  useEffect(() => {
    if (data?.event?.protection_level) {
      setProtectionLevel(data.event.protection_level);
    }
  }, [data?.event?.protection_level]);

  // Get individual protection settings from event
  const disableRightClick = data?.event?.disable_right_click === true;
  const enableDevtoolsProtection = data?.event?.enable_devtools_protection === true;
  const useCanvasRendering = data?.event?.use_canvas_rendering === true;

  // DevTools protection - enabled by individual setting OR legacy protection level
  const devToolsEnabled = enableDevtoolsProtection || protectionLevel === 'enhanced' || protectionLevel === 'maximum';

  useDevToolsProtection({
    enabled: devToolsEnabled,
    detectionSensitivity: protectionLevel === 'maximum' ? 'high' : 'medium',
    onDevToolsDetected: () => {
      console.warn('DevTools detected in gallery view');

      // Track analytics
      if (typeof window !== 'undefined' && (window as any).umami) {
        (window as any).umami.track('gallery_devtools_detected', {
          gallery: slug,
          protectionLevel,
          eventId: data?.event?.id
        });
      }

      // For maximum protection, redirect away from gallery
      if (protectionLevel === 'maximum') {
        setTimeout(() => {
          window.location.href = '/';
        }, 100);
      }
    },
    redirectOnDetection: protectionLevel === 'maximum',
    redirectUrl: '/'
  });

  // Right-click blocking - separate from DevTools protection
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
  
  // Data updates are handled by React Query
  const downloadAllMutation = useDownloadAllPhotos();

  // Handle window resize
  useEffect(() => {
    const handleResize = () => {
      setIsMobile(window.innerWidth < 768);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Fetch branding settings
  const { data: settingsData } = useQuery({
    queryKey: ['gallery-settings'],
    queryFn: async () => {
      return getPublicSettings();
    },
    staleTime: 5 * 60 * 1000, // Cache for 5 minutes
  });

  // Fetch feedback settings
  const { data: feedbackSettings } = useQuery({
    queryKey: ['gallery-feedback-settings', event.id],
    queryFn: async () => {
      try {
        // Use public endpoint to get feedback settings
        const response = await api.get(`/gallery/${slug}/feedback-settings`);
        return response.data;
      } catch (error) {
        console.error('Error fetching feedback settings:', error);
        // If endpoint doesn't exist or returns error, default to disabled
        return { feedback_enabled: false };
      }
    },
    enabled: !!event.id,
  });

  // Update feedbackEnabled when settings change
  useEffect(() => {
    if (feedbackSettings) {
      setFeedbackEnabled(feedbackSettings.feedback_enabled || false);
    }
  }, [feedbackSettings]);

  // Apply branding settings
  useEffect(() => {
    if (settingsData) {
      setBrandingSettings({
        company_name: settingsData.branding_company_name || '',
        company_tagline: settingsData.branding_company_tagline || '',
        support_email: settingsData.branding_support_email || '',
        footer_text: settingsData.branding_footer_text || '',
        watermark_enabled: settingsData.branding_watermark_enabled || false,
        logo_url: settingsData.branding_logo_url || null,
        logo_size: settingsData.branding_logo_size || 'medium',
        logo_max_height: settingsData.branding_logo_max_height || 48,
        logo_position: settingsData.branding_logo_position || 'left',
        logo_display_header: settingsData.branding_logo_display_header !== false,
        logo_display_hero: settingsData.branding_logo_display_hero !== false,
        logo_display_mode: settingsData.branding_logo_display_mode || 'logo_and_text',
        hide_powered_by: settingsData.branding_hide_powered_by === true,
        contact_url: settingsData.branding_contact_url || null,
      });
    }
  }, [settingsData]);

  const availableMediaTypes = useMemo(() => {
    const types = new Set<'photo' | 'video'>();
    (data?.photos || []).forEach((photo) => {
      const mediaType = resolveMediaType(photo);
      if (mediaType === 'photo' || mediaType === 'video') {
        types.add(mediaType);
      }
    });
    return types;
  }, [data?.photos]);

  const showMediaFilter = availableMediaTypes.has('photo') && availableMediaTypes.has('video');

  useEffect(() => {
    if (!showMediaFilter && mediaFilter !== 'all') {
      setMediaFilter('all');
    }
  }, [showMediaFilter, mediaFilter]);

  // Determine the default hero photo from the initial (unfiltered) load
  const [defaultHeroPhoto, setDefaultHeroPhoto] = useState<Photo | null>(null);

  useEffect(() => {
    if (!defaultHeroPhoto && data?.photos && filterType === 'all') {
      let hero: Photo | null = null;
      const heroId = data?.event?.hero_photo_id || null;
      if (heroId) {
        hero = data.photos.find(p => p.id === heroId) || null;
      }
      if (!hero && data.photos.length > 0) {
        const firstPhoto = data.photos.find(p => resolveMediaType(p) === 'photo');
        hero = firstPhoto || data.photos[0];
      }
      if (hero) {
        setDefaultHeroPhoto(hero);
        setStaticHeroPhoto(hero);
      }
    }
  }, [data?.photos, data?.event?.hero_photo_id, filterType, defaultHeroPhoto]);

  // Switch hero photo when a category with its own hero image is selected
  useEffect(() => {
    if (!data?.photos || !defaultHeroPhoto) return;

    if (selectedCategoryId) {
      const category = (data.categories || []).find(c => c.id === selectedCategoryId);
      if (category?.hero_photo_id) {
        const categoryHero = data.photos.find(p => p.id === category.hero_photo_id);
        if (categoryHero) {
          setStaticHeroPhoto(categoryHero);
          return;
        }
      }
    }
    // No category selected or category has no hero — revert to default
    setStaticHeroPhoto(defaultHeroPhoto);
  }, [selectedCategoryId, data?.categories, data?.photos, defaultHeroPhoto]);

  // Apply theme when settings are loaded
  useEffect(() => {
    if (settingsData && data?.event) {
      let themeToApply = null;
      const fullEvent = data.event; // Use the full event data from API
      
      if (fullEvent.color_theme) {
        try {
          // Check if it's a valid JSON string
          if (fullEvent.color_theme.startsWith('{')) {
            const eventTheme = JSON.parse(fullEvent.color_theme);
            themeToApply = eventTheme;
          } else {
            // Handle legacy theme names - check if it's a preset
            const preset = GALLERY_THEME_PRESETS[fullEvent.color_theme];
            if (preset) {
              themeToApply = preset.config;
            } else {
              // Unknown theme name, fall back to global theme
              if (settingsData.theme_config) {
                themeToApply = settingsData.theme_config;
              }
            }
          }
        } catch {
          // Invalid theme format - use default
          // Fall back to global theme
          if (settingsData.theme_config) {
            themeToApply = settingsData.theme_config;
          }
        }
      } else if (settingsData.theme_config) {
        // No event theme, use global theme
        themeToApply = settingsData.theme_config;
      }
      
      // Apply theme with a small delay to ensure it overrides any global theme
      if (themeToApply) {
        // Use setTimeout to ensure this runs after any global theme application
        const timer = setTimeout(() => {
          // If there's a hero photo, add it to gallery settings
          if (fullEvent.hero_photo_id && themeToApply.gallerySettings) {
            themeToApply.gallerySettings.heroImageId = fullEvent.hero_photo_id;
            // Apply hero photo ID to existing gallery settings
          } else if (fullEvent.hero_photo_id) {
            themeToApply.gallerySettings = { heroImageId: fullEvent.hero_photo_id };
            // Create gallery settings with hero photo ID
          }
          setTheme(themeToApply);
        }, 0);
        
        return () => clearTimeout(timer);
      }
    }
  }, [settingsData, data, setTheme]); // Use data instead of event prop

  // Calculate days until expiration (null means never expires)
  const daysUntilExpiration = event.expires_at
    ? differenceInDays(parseISO(event.expires_at), new Date())
    : null;
  const showUrgentWarning = daysUntilExpiration !== null && daysUntilExpiration <= 7;
  const isExpired = daysUntilExpiration !== null && daysUntilExpiration < 0;

  // Filter and sort photos
  const filteredPhotos = useMemo(() => {
    if (!data?.photos) return [];
    
    let photos = [...data.photos];

    if (mediaFilter === 'photo') {
      photos = photos.filter(photo => resolveMediaType(photo) !== 'video');
    } else if (mediaFilter === 'video') {
      photos = photos.filter(photo => resolveMediaType(photo) === 'video');
    }
    
    // Apply category filter
    if (selectedCategoryId) {
      photos = photos.filter(photo => photo.category_id === selectedCategoryId);
    }
    
    // Apply search filter
    if (searchTerm) {
      const term = searchTerm.toLowerCase();
      photos = photos.filter(photo => 
        photo.filename.toLowerCase().includes(term)
      );
    }
    
    // Apply feedback filter
    switch (filterType) {
      case 'liked':
        photos = photos.filter(photo => (photo.like_count || 0) > 0);
        break;
      case 'favorited':
        photos = photos.filter(photo => (photo.favorite_count || 0) > 0);
        break;
      case 'rated':
        photos = photos.filter(photo => (photo.average_rating || 0) > 0 || (photo.total_ratings || 0) > 0);
        break;
      case 'commented':
        photos = photos.filter(photo => (photo.comment_count || 0) > 0);
        break;
      default:
        break;
    }
    
    // Apply sorting
    photos.sort((a, b) => {
      switch (sortBy) {
        case 'name':
          return a.filename.localeCompare(b.filename);
        case 'size':
          return b.size - a.size;
        case 'rating':
          // Sort by rating (highest first), then by comment count
          const ratingA = a.average_rating || 0;
          const ratingB = b.average_rating || 0;
          if (ratingA !== ratingB) {
            return ratingB - ratingA;
          }
          // If ratings are equal, sort by comment count
          return (b.comment_count || 0) - (a.comment_count || 0);
        case 'capture_date':
          // Sort by capture date (from EXIF), fall back to upload date.
          // Ascending — chronological order, oldest/first-taken photo first.
          const captureDateA = a.captured_at || a.uploaded_at;
          const captureDateB = b.captured_at || b.uploaded_at;
          return new Date(captureDateA).getTime() - new Date(captureDateB).getTime();
        case 'date':
        default:
          return new Date(b.uploaded_at).getTime() - new Date(a.uploaded_at).getTime();
      }
    });
    
    // Transform full-size URLs for watermarks if enabled
    // Note: Thumbnails are watermarked server-side at the thumbnail endpoint
    if (watermarkEnabled) {
      photos = photos.map(photo => ({
        ...photo,
        url: `/api/gallery/${slug}/photo/${photo.id}`
      }));
    }
    
    return photos;
  }, [data?.photos, selectedCategoryId, searchTerm, sortBy, watermarkEnabled, slug, filterType, mediaFilter]);

  const likeCount = useMemo(
    () => data?.photos?.filter(p => (p.like_count ?? 0) > 0).length || 0,
    [data?.photos]
  );

  const favoriteCount = useMemo(
    () => data?.photos?.filter(p => (p.favorite_count ?? 0) > 0).length || 0,
    [data?.photos]
  );

  const ratedCount = useMemo(
    () => data?.photos?.filter(p => (p.total_ratings || 0) > 0 || (p.average_rating || 0) > 0).length || 0,
    [data?.photos]
  );

  // Check if downloads are allowed (both event setting and not expired)
  const allowDownloads = !isExpired && (data?.event?.allow_downloads === true);

  // Sent over from an in-app browser: carry on where the visitor was
  useEffect(() => {
    if (!allowDownloads || !wantsDownloadSheet()) return;
    clearDownloadMarker();
    if (detectSaveEnvironment().touch) setShowDownloadSheet(true);
  }, [allowDownloads]);

  const handleDownloadAll = () => {
    // Prevent downloads if gallery is expired or downloads disabled
    if (!allowDownloads) {
      return;
    }

    // A phone gets a choice, straight away: Photos, ZIP parts, or the way out of
    // an app's browser that cannot save files. Where there is nothing to choose,
    // on a computer or for a small gallery on Android, the ZIP just starts.
    if (downloadAsks) {
      setShowDownloadSheet(true);
    } else {
      downloadAllMutation.mutate(slug);
    }

    // Track download all action
    analyticsService.trackGalleryEvent('bulk_download', {
      gallery: slug,
      photo_count: data?.photos.length || 0,
      is_download_all: true
    });
  };

  const handleDownloadSelected = async () => {
    if (selectedPhotos.size === 0) return;
    
    // Prevent downloads if gallery is expired or downloads disabled
    if (!allowDownloads) {
      return;
    }
    
    const selectedIds = filteredPhotos.filter(p => selectedPhotos.has(p.id)).map(p => p.id);
    
    // Track bulk download
    analyticsService.trackGalleryEvent('bulk_download', {
      gallery: slug,
      photo_count: selectedPhotos.size
    });
    
    // One ZIP with all selected photos, streamed by the browser like any download
    await galleryService.downloadSelectedPhotos(slug, selectedIds);
    
    // Clear selection after download
    setSelectedPhotos(new Set());
    setIsSelectionMode(false);
  };

  // In the order the gallery shows them, whatever is filtered right now
  const downloadList = useMemo(() => {
    const taken = (p: Photo) => new Date(p.captured_at || p.uploaded_at).getTime();
    return [...(data?.photos || [])].sort((a, b) => taken(a) - taken(b));
  }, [data?.photos]);

  const downloadAsks = useMemo(() => {
    const env = detectSaveEnvironment();
    const bytes = downloadList.reduce((sum, p) => sum + bytesOf(p), 0);
    return env.touch && (env.ios || env.inApp || bytes > SINGLE_ZIP_MAX_BYTES);
  }, [downloadList]);

  const exitSelection = () => {
    setSelectedPhotos(new Set());
    setIsSelectionMode(false);
  };

  const startSelecting = () => {
    setIsSelectionMode(true);
    // The button sits on the hero; bring the photos up so the first tap lands
    // on one rather than on the cover.
    requestAnimationFrame(() => {
      const target = document.getElementById('gallery-category-bar-top') || document.querySelector('.photo-grid');
      if (target) {
        window.scrollTo({ top: target.getBoundingClientRect().top + window.scrollY - 16, behavior: 'smooth' });
      }
    });
  };

  // Stable between renders so the selection bar does not drop a prepared batch.
  const selectedPhotoList = useMemo(
    () => filteredPhotos.filter((p) => selectedPhotos.has(p.id)),
    [filteredPhotos, selectedPhotos]
  );

  // Calculate photo counts per category
  const photoCounts = useMemo(() => {
    if (!data?.photos) return {};
    const counts: Record<number | string, number> = {};
    data.photos
      .filter(photo => {
        if (mediaFilter === 'photo') return resolveMediaType(photo) !== 'video';
        if (mediaFilter === 'video') return resolveMediaType(photo) === 'video';
        return true;
      })
      .forEach(photo => {
      if (photo.category_id) {
        counts[photo.category_id] = (counts[photo.category_id] || 0) + 1;
      }
    });
    return counts;
  }, [data?.photos, mediaFilter]);

  // Track search usage with debouncing
  useEffect(() => {
    if (searchTerm.length > 0) {
      const timer = setTimeout(() => {
        analyticsService.trackSearch(searchTerm, filteredPhotos.length, 'gallery');
      }, 1000); // Debounce for 1 second

      return () => clearTimeout(timer);
    }
  }, [searchTerm, filteredPhotos.length]);

  // Track expiration warning views
  useEffect(() => {
    if (showUrgentWarning && daysUntilExpiration > 0) {
      analyticsService.trackExpirationWarning(slug, daysUntilExpiration);
    }
  }, [showUrgentWarning, daysUntilExpiration, slug]);

  // The feedback settings decide which page this is, so they are waited for as well
  if (isLoading || (data && !feedbackSettings)) {
    return <div className="cg-wait" aria-busy="true" />;
  }

  if (error || !data) {
    // Check if it's an authentication error (401)
    const is401Error = (error as any)?.response?.status === 401;
    
    if (is401Error) {
      // Authentication failed - logout and let the parent component handle re-authentication
      logout();
      return null;
    }
    
    return (
      <div className="min-h-screen bg-surface flex items-center justify-center">
        <div className="text-center">
          <p className="text-lg text-muted-theme">{t('gallery.failedToLoad')}</p>
          <Button onClick={() => refetch()} className="mt-4">
            {t('gallery.tryAgain')}
          </Button>
        </div>
      </div>
    );
  }

  // Determine controls style (sidebar vs classic inline filter bar)
  // If controlsStyle is explicitly set in theme, use that
  // Otherwise: use sidebar for non-grid layouts OR hero headers (prevents filter bar above hero)
  const headerStyle = data?.event?.header_style || theme.headerStyle || 'standard';
  const isHeroHeader = headerStyle === 'hero';
  const controlsStyle = theme.controlsStyle;
  const showSidebar = controlsStyle
    ? controlsStyle === 'sidebar'
    : (theme.galleryLayout !== 'grid' || isHeroHeader);

  // Category pills under the hero. The sidebar keeps its list too; both drive
  // selectedCategoryId. Without the sidebar, PhotoFilterBar already shows the
  // categories inline; carousel has no category filtering. Neither gets the bar.
  const categoriesWithPhotos = (data?.categories || []).filter(cat => photoCounts[cat.id] > 0);
  const showCategoryBar = showSidebar && theme.galleryLayout !== 'carousel' && categoriesWithPhotos.length >= 2;

  // Full-page layouts (gallery-premium, gallery-story) have their own integrated UI
  // Skip all wrapper elements (header, footer, sidebar, filters) for these layouts
  const isFullPageLayout = theme.galleryLayout === 'gallery-premium' || theme.galleryLayout === 'gallery-story';

  // The client's page. Galleries that use something it does not have keep the older page.
  const guestUploads = data.event?.allow_user_uploads || event.allow_user_uploads;
  const usesOlderPage = isFullPageLayout || guestUploads || useCanvasRendering
    || protectionLevel === 'enhanced' || protectionLevel === 'maximum'
    || (feedbackSettings?.feedback_enabled && (feedbackSettings.allow_comments || feedbackSettings.require_name_email));
  if (!usesOlderPage && data.photos.length > 0) {
    return (
      <>
        <ClientGallery
          slug={slug}
          event={{ ...event, ...data.event }}
          photos={filteredPhotos}
          categories={data.categories || []}
          hero={defaultHeroPhoto}
          branding={brandingSettings}
          allowDownloads={allowDownloads}
          allowLikes={!!feedbackSettings?.feedback_enabled && !!feedbackSettings.allow_likes}
          downloadAsks={downloadAsks}
          onDownloadAll={handleDownloadAll}
          isDownloading={downloadAllMutation.isPending}
          busy={showDownloadSheet}
          onLogout={hasPassword ? logout : undefined}
        />
        {showDownloadSheet && (
          <DownloadAllSheet slug={slug} photos={downloadList} onClose={() => setShowDownloadSheet(false)} />
        )}
        <PhotoSaveBar />
      </>
    );
  }

  // For full-page layouts, render just the PhotoGridWithLayouts without any wrappers
  if (isFullPageLayout) {
    return (
      <>
        <PhotoGridWithLayouts
          photos={filteredPhotos}
          slug={slug}
          categoryId={selectedCategoryId}
          onFeedbackChange={() => refetch()}
          onDownloadAll={handleDownloadAll}
          isDownloading={downloadAllMutation.isPending}
          heroPhotoOverride={staticHeroPhoto}
          feedbackEnabled={feedbackEnabled}
          feedbackOptions={{
            allowLikes: !!feedbackSettings?.allow_likes,
            allowFavorites: !!feedbackSettings?.allow_favorites,
            allowRatings: !!feedbackSettings?.allow_ratings,
            allowComments: !!feedbackSettings?.allow_comments,
            requireNameEmail: !!feedbackSettings?.require_name_email,
          }}
          isSelectionMode={isSelectionMode}
          selectedPhotos={selectedPhotos}
          onSelectionChange={setSelectedPhotos}
          onToggleSelectionMode={() => setIsSelectionMode(!isSelectionMode)}
          showSelectionControls={false}
          eventName={event.event_name}
          eventLogo={data?.event?.hero_logo_url || brandingSettings?.logo_url}
          eventDate={event.event_date}
          expiresAt={event.expires_at}
          allowDownloads={allowDownloads}
          protectionLevel={protectionLevel}
          useEnhancedProtection={protectionLevel !== 'basic'}
          disableRightClick={disableRightClick}
          enableDevtoolsProtection={enableDevtoolsProtection}
          useCanvasRendering={useCanvasRendering}
          heroLogoVisible={data?.event?.hero_logo_visible !== false}
          heroLogoSize={data?.event?.hero_logo_size || 'medium'}
          heroLogoPosition={data?.event?.hero_logo_position || 'top'}
          headerStyle={data?.event?.header_style || theme.headerStyle}
          heroDividerStyle={data?.event?.hero_divider_style || theme.heroDividerStyle || 'wave'}
          heroImageAnchor={data?.event?.hero_image_anchor || 'center'}
          onLogout={logout}
          photographerName={brandingSettings?.company_name}
          photographerUrl={brandingSettings?.contact_url}
          credits={data?.event?.credits}
        />

        {/* Whole gallery, on phones */}
        {showDownloadSheet && data?.photos && (
          <DownloadAllSheet slug={slug} photos={downloadList} onClose={() => setShowDownloadSheet(false)} />
        )}
        <PhotoSaveBar />

        {/* Upload Modal for full-page layouts */}
        {showUploadModal && (data?.event?.allow_user_uploads || event?.allow_user_uploads) && (
          <UserPhotoUpload
            eventId={data?.event?.id || event?.id}
            categoryId={data?.event?.upload_category_id || event?.upload_category_id}
            onUploadComplete={() => {
              setShowUploadModal(false);
              window.location.reload();
            }}
            onClose={() => setShowUploadModal(false)}
          />
        )}
      </>
    );
  }

  return (
    <>
      {/* Sidebar for non-grid layouts */}
      {showSidebar ? (
        <GallerySidebar
          isOpen={sidebarOpen}
          onClose={() => setSidebarOpen(!sidebarOpen)}
          slug={slug}
          categories={categoriesWithPhotos}
          selectedCategoryId={selectedCategoryId}
          onCategoryChange={setSelectedCategoryId}
          searchTerm={searchTerm}
          onSearchChange={setSearchTerm}
          sortBy={sortBy}
          onSortChange={setSortBy}
          isSelectionMode={isSelectionMode}
          onToggleSelectionMode={() => {
            // The menu covers the photos on a phone; close it so the guest can
            // start tapping. Cancelling clears the picks.
            if (isSelectionMode) {
              exitSelection();
            } else {
              if (isMobile) setSidebarOpen(false);
              setIsSelectionMode(true);
            }
          }}
          selectedCount={selectedPhotos.size}
          onDownloadAll={handleDownloadAll}
          onDownloadSelected={handleDownloadSelected}
          isDownloading={downloadAllMutation.isPending}
          allowDownloads={allowDownloads}
          photoCounts={photoCounts}
          totalPhotos={data?.photos.length || 0}
          isMobile={isMobile}
          galleryLayout={theme.galleryLayout}
          allowUploads={data?.event?.allow_user_uploads || event?.allow_user_uploads || false}
          onUploadClick={() => setShowUploadModal(true)}
          feedbackEnabled={feedbackEnabled}
          filterType={filterType}
          onFilterChange={setFilterType}
          mediaFilter={mediaFilter}
          onMediaFilterChange={setMediaFilter}
          showMediaFilter={showMediaFilter}
          likeCount={likeCount}
          favoriteCount={favoriteCount}
          ratedCount={ratedCount}
          showLogout={true}
          onLogout={logout}
        />
      ) : null}

      <GalleryLayout
        event={event}
        brandingSettings={brandingSettings}
        headerStyle={data?.event?.header_style || theme.headerStyle}
        showLogout={false}
        showDownloadAll={!showSidebar && allowDownloads}
        onDownloadAll={handleDownloadAll}
        isDownloading={downloadAllMutation.isPending}
        menuButton={showSidebar ? (
          <Button
            variant="ghost"
            size="sm"
            /* Icon-only below sm, so it has to be square there. The label is
               hidden on mobile but btn-sm keeps its px-3, and Button's leftIcon
               always carries an mr-2 meant to separate it from that label — so
               the button came out 48x36 with the glyph sitting 8px left of
               centre, and the round pill around it read as a squashed ellipse.
               Dropping the padding and pinning the aspect ratio keeps it round;
               moving the icon out of leftIcon removes the stray margin, and the
               label carries its own spacing only where it is visible. */
            className="gallery-btn !px-0 aspect-square sm:aspect-auto sm:!px-3"
            onClick={() => setSidebarOpen(!sidebarOpen)}
            aria-label={t('gallery.toggleMenu')}
          >
            <Menu className="w-4 h-4" />
            <span className="hidden sm:inline sm:ml-2">{t('common.menu')}</span>
          </Button>
        ) : undefined}
        headerExtra={(() => {
          const items = [];
          
          if (daysUntilExpiration !== null && daysUntilExpiration <= 1 && daysUntilExpiration > 0 && event.expires_at) {
            items.push(
              <CountdownTimer key="countdown" expiresAt={event.expires_at} className="mr-2" />
            );
          }
          
          // Upload button - always show when uploads are allowed (regardless of layout/theme loading state)
          const allowUploads = data?.event?.allow_user_uploads || event?.allow_user_uploads;
          if (allowUploads) {
            items.push(
              <Button
                key="upload-button"
                variant="outline"
                size="sm"
                leftIcon={<Upload className="w-4 h-4" />}
                onClick={() => setShowUploadModal(true)}
                className={!showSidebar ? 'flex-1 sm:flex-initial' : ''}
              >
                <span className="hidden sm:inline">{t('upload.uploadPhotos')}</span>
                <span className="sm:hidden">{t('common.upload')}</span>
              </Button>
            );
          }
          
          return items.length > 0 ? <>{items}</> : null;
        })()}
      >
        {/* Expiration Banner */}
        {showUrgentWarning && event.expires_at && (
          <ExpirationBanner daysRemaining={daysUntilExpiration} expiresAt={event.expires_at} />
        )}

        {/* Search and Filters - Only for grid layout */}
        {!showSidebar ? (
          <div className="mt-6">
            <PhotoFilterBar
              categories={data.categories}
              photos={data.photos}
              selectedCategoryId={selectedCategoryId}
              onCategoryChange={setSelectedCategoryId}
              searchTerm={searchTerm}
              onSearchChange={setSearchTerm}
            sortBy={sortBy}
            onSortChange={setSortBy}
            photoCount={filteredPhotos.length}
            // Feedback filter props
            feedbackEnabled={feedbackEnabled}
            currentFilter={filterType}
            onFilterChange={setFilterType}
            mediaFilter={mediaFilter}
            onMediaFilterChange={setMediaFilter}
            showMediaFilter={showMediaFilter}
          />
        </div>
      ) : null}

        {/* Photo Grid */}
        <div className={showSidebar ? "mt-6" : "mt-6"}>
          <PhotoGridWithLayouts 
            photos={filteredPhotos} 
            slug={slug} 
            categoryId={selectedCategoryId}
            onFeedbackChange={() => refetch()}
            onDownloadAll={handleDownloadAll}
            isDownloading={downloadAllMutation.isPending}
            heroPhotoOverride={staticHeroPhoto}
            feedbackEnabled={feedbackEnabled}
            feedbackOptions={{
              allowLikes: !!feedbackSettings?.allow_likes,
              allowFavorites: !!feedbackSettings?.allow_favorites,
              allowRatings: !!feedbackSettings?.allow_ratings,
              allowComments: !!feedbackSettings?.allow_comments,
              requireNameEmail: !!feedbackSettings?.require_name_email,
            }}
            isSelectionMode={isSelectionMode}
            selectedPhotos={selectedPhotos}
            onSelectionChange={setSelectedPhotos}
            onToggleSelectionMode={() => setIsSelectionMode(!isSelectionMode)}
            showSelectionControls={!showSidebar}
            onSelectPhotos={allowDownloads ? startSelecting : undefined}
            eventName={event.event_name}
            eventLogo={data?.event?.hero_logo_url || brandingSettings?.logo_url}
            eventDate={event.event_date}
            expiresAt={event.expires_at}
            allowDownloads={allowDownloads}
            protectionLevel={protectionLevel}
            useEnhancedProtection={protectionLevel !== 'basic'}
            disableRightClick={disableRightClick}
            enableDevtoolsProtection={enableDevtoolsProtection}
            useCanvasRendering={useCanvasRendering}
            heroLogoVisible={data?.event?.hero_logo_visible !== false}
            heroLogoSize={data?.event?.hero_logo_size || 'medium'}
            heroLogoPosition={data?.event?.hero_logo_position || 'top'}
            headerStyle={data?.event?.header_style || theme.headerStyle}
            heroDividerStyle={data?.event?.hero_divider_style || theme.heroDividerStyle || 'wave'}
            heroImageAnchor={data?.event?.hero_image_anchor || 'center'}
            photographerName={brandingSettings?.company_name}
            photographerUrl={brandingSettings?.contact_url}
            credits={data?.event?.credits}
            belowHero={showCategoryBar ? (
              <GalleryCategoryBar
                categories={categoriesWithPhotos}
                selectedCategoryId={selectedCategoryId}
                onCategoryChange={setSelectedCategoryId}
                photoCounts={photoCounts}
                totalPhotos={data?.photos.length || 0}
              />
            ) : undefined}
          />
        </div>

        {/* Same category bar after the last photo, to pick the next section */}
        {showCategoryBar && (
          <GalleryCategoryBar
            position="bottom"
            categories={categoriesWithPhotos}
            selectedCategoryId={selectedCategoryId}
            onCategoryChange={setSelectedCategoryId}
            photoCounts={photoCounts}
            totalPhotos={data?.photos.length || 0}
          />
        )}

        {/* Whole gallery, on phones */}
        {showDownloadSheet && data?.photos && (
          <DownloadAllSheet slug={slug} photos={downloadList} onClose={() => setShowDownloadSheet(false)} />
        )}
        <PhotoSaveBar />

        {/* Picking a few photos: count + one download button, always in reach */}
        {isSelectionMode && allowDownloads && (
          <SelectionBar
            slug={slug}
            selected={selectedPhotoList}
            onExit={exitSelection}
            onZip={handleDownloadSelected}
          />
        )}

        {/* Upload Modal */}
        {showUploadModal && (data?.event?.allow_user_uploads || event?.allow_user_uploads) && (
          <UserPhotoUpload
            eventId={data?.event?.id || event?.id}
            categoryId={data?.event?.upload_category_id || event?.upload_category_id}
            onUploadComplete={() => {
              setShowUploadModal(false);
              // Refetch photos after upload
              window.location.reload(); // Simple reload for now
            }}
            onClose={() => setShowUploadModal(false)}
          />
        )}
      </GalleryLayout>
    </>
  );
};
