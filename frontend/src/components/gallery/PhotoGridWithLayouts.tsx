import type { GalleryCredit } from './HeroCredits';
import React, { lazy, Suspense, useState, useEffect } from 'react';
import { Package, Play } from 'lucide-react';
import { toast as toastify } from 'react-toastify';
import { useTranslation } from 'react-i18next';

import type { Photo } from '../../types';
import { savePhoto } from '../../utils/photoSaver';
import { PhotoLightbox } from './PhotoLightbox';
import { Button, SkeletonGalleryGrid } from '../common';
import { galleryService } from '../../services/gallery.service';
import { analyticsService } from '../../services/analytics.service';
import { useTheme } from '../../contexts/ThemeContext';

// Import all layouts
import { MasonryGalleryLayout } from './layouts/MasonryGalleryLayout';
import type { BaseGalleryLayoutProps } from './layouts/BaseGalleryLayout';
import { HeroHeader } from './HeroHeader';
import type { HeaderStyleType, HeroDividerStyle } from '../../types/theme.types';

// Masonry is what the galleries use. The others bring sliders, animation and
// lightbox libraries along, so they load only for a gallery that asks for them.
const GridGalleryLayout = lazy(() => import('./layouts/GridGalleryLayout').then((m) => ({ default: m.GridGalleryLayout })));
const CarouselGalleryLayout = lazy(() => import('./layouts/CarouselGalleryLayout').then((m) => ({ default: m.CarouselGalleryLayout })));
const TimelineGalleryLayout = lazy(() => import('./layouts/TimelineGalleryLayout').then((m) => ({ default: m.TimelineGalleryLayout })));
const MosaicGalleryLayout = lazy(() => import('./layouts/MosaicGalleryLayout').then((m) => ({ default: m.MosaicGalleryLayout })));
const GalleryPremiumLayout = lazy(() => import('./layouts/GalleryPremiumLayout').then((m) => ({ default: m.GalleryPremiumLayout })));
const GalleryStoryLayout = lazy(() => import('./layouts/GalleryStoryLayout').then((m) => ({ default: m.GalleryStoryLayout })));

interface PhotoGridWithLayoutsProps {
  photos: Photo[];
  slug: string;
  categoryId?: number | string | null;
  // When provided, the hero layout will use this photo
  // instead of deriving from the filtered photo list.
  heroPhotoOverride?: Photo | null;
  isSelectionMode?: boolean;
  selectedPhotos?: Set<number>;
  onSelectionChange?: (photos: Set<number>) => void;
  onToggleSelectionMode?: () => void;
  showSelectionControls?: boolean;
  eventName?: string;
  eventLogo?: string | null;
  eventDate?: string | null;
  expiresAt?: string | null;
  feedbackEnabled?: boolean;
  allowDownloads?: boolean;
  onDownloadAll?: () => void;
  isDownloading?: boolean;
  // Hero "Select photos" button
  onSelectPhotos?: () => void;
  protectionLevel?: 'basic' | 'standard' | 'enhanced' | 'maximum';
  useEnhancedProtection?: boolean;
  useCanvasRendering?: boolean;
  disableRightClick?: boolean;
  enableDevtoolsProtection?: boolean;
  feedbackOptions?: {
    allowLikes?: boolean;
    allowFavorites?: boolean;
    allowRatings?: boolean;
    allowComments?: boolean;
    requireNameEmail?: boolean;
  };
  onFeedbackChange?: () => void;
  // Hero logo customization options
  heroLogoVisible?: boolean;
  heroLogoSize?: 'small' | 'medium' | 'large' | 'xlarge';
  heroLogoPosition?: 'top' | 'center' | 'bottom';
  // Header style (decoupled from layout)
  headerStyle?: HeaderStyleType;
  heroDividerStyle?: HeroDividerStyle;
  // Hero image anchor position (#162) – keyword or "X% Y%" focal point
  heroImageAnchor?: string;
  // Logout callback for full-page layouts
  onLogout?: () => void;
  // Photographer/studio name credit shown bottom-center of the hero
  photographerName?: string;
  photographerUrl?: string | null;
  credits?: GalleryCredit[];
  // Rendered directly under the hero (or at the top when there is no hero)
  belowHero?: React.ReactNode;
}

export const PhotoGridWithLayouts: React.FC<PhotoGridWithLayoutsProps> = ({
  photos,
  slug,
  categoryId,
  heroPhotoOverride,
  isSelectionMode: parentSelectionMode,
  selectedPhotos: parentSelectedPhotos,
  feedbackEnabled,
  feedbackOptions,
  onFeedbackChange,
  allowDownloads = true,
  onDownloadAll,
  isDownloading = false,
  onSelectPhotos,
  protectionLevel = 'standard',
  useEnhancedProtection = false,
  useCanvasRendering = false,
  disableRightClick = false,
  enableDevtoolsProtection = false,
  onSelectionChange,
  onToggleSelectionMode: parentToggleSelectionMode,
  showSelectionControls = true,
  eventName,
  eventLogo,
  eventDate,
  expiresAt,
  heroLogoVisible = true,
  heroLogoSize = 'medium',
  heroLogoPosition = 'top',
  headerStyle,
  heroDividerStyle = 'wave',
  heroImageAnchor = 'center',
  onLogout,
  photographerName,
  photographerUrl,
  credits,
  belowHero
}) => {
  const { t } = useTranslation();
  const { theme } = useTheme();
  const [selectedPhotoIndex, setSelectedPhotoIndex] = useState<number | null>(null);
  const [openFeedbackInitially, setOpenFeedbackInitially] = useState<boolean>(false);
  const [autoPlayLightbox, setAutoPlayLightbox] = useState<boolean>(false);
  const [localSelectedPhotos, setLocalSelectedPhotos] = useState<Set<number>>(new Set());
  const [localSelectionMode, setLocalSelectionMode] = useState(false);
  
  // Use parent state if provided, otherwise use local state
  const selectedPhotos = parentSelectedPhotos ?? localSelectedPhotos;
  const isSelectionMode = parentSelectionMode ?? localSelectionMode;
  const setSelectedPhotos = onSelectionChange ?? setLocalSelectedPhotos;
  const toggleSelectionMode = parentToggleSelectionMode ?? (() => setLocalSelectionMode(!localSelectionMode));

  // Clear selection when category changes
  useEffect(() => {
    setSelectedPhotos(new Set());
  }, [categoryId, setSelectedPhotos]);

  const handlePhotoClick = (index: number) => {
    // While picking, a tap picks. On a phone the tick circle is a small target
    // and hover never reveals it, so the whole photo has to be the control.
    if (isSelectionMode) {
      const photo = photos[index];
      if (photo) handlePhotoSelect(photo.id);
      return;
    }
    setOpenFeedbackInitially(false);
    setSelectedPhotoIndex(index);
  };

  const handleOpenWithFeedback = (index: number) => {
    setOpenFeedbackInitially(true);
    setSelectedPhotoIndex(index);
  };

  const handleStartSlideshow = () => {
    setOpenFeedbackInitially(false);
    setAutoPlayLightbox(true);
    setSelectedPhotoIndex(0);
  };

  const handlePhotoSelect = (photoId: number) => {
    // Auto-enable selection mode when selecting via checkbox
    if (!isSelectionMode) {
      if (parentToggleSelectionMode) {
        parentToggleSelectionMode();
      } else {
        setLocalSelectionMode(true);
      }
    }
    const newSelected = new Set(selectedPhotos);
    if (newSelected.has(photoId)) {
      newSelected.delete(photoId);
    } else {
      newSelected.add(photoId);
    }
    setSelectedPhotos(newSelected);
  };

  const handleDownload = (photo: Photo, e: React.MouseEvent) => {
    e.stopPropagation();
    savePhoto(slug, photo);
  };


  const selectAll = () => {
    setSelectedPhotos(new Set(photos.map(p => p.id)));
  };

  const deselectAll = () => {
    setSelectedPhotos(new Set());
  };

  const handleDownloadSelected = async () => {
    if (selectedPhotos.size === 0) return;
    const ids = Array.from(selectedPhotos);
    toastify.info(t('gallery.downloading', { count: ids.length }));

    try {
      await galleryService.downloadSelectedPhotos(slug, ids);
      analyticsService.trackGalleryEvent('bulk_download', { gallery: slug, photo_count: ids.length });
    } catch {
      toastify.error(t('gallery.downloadError'));
    } finally {
      setSelectedPhotos(new Set());
      if (parentToggleSelectionMode) {
        parentToggleSelectionMode();
      } else {
        setLocalSelectionMode(false);
      }
    }
  };

  if (photos.length === 0) {
    return (
      <div className="text-center py-12">
        <p className="text-muted-theme">{t('gallery.noPhotosFound')}</p>
      </div>
    );
  }

  // Get the current layout from theme
  const galleryLayout = theme.galleryLayout || 'grid';
  
  // Select the appropriate layout component
  const layoutProps = {
    photos,
    slug,
    onPhotoClick: handlePhotoClick,
    onOpenPhotoWithFeedback: handleOpenWithFeedback,
    onFeedbackChange: onFeedbackChange,
    onDownload: handleDownload,
    heroPhotoOverride,
    selectedPhotos,
    allowDownloads,
    protectionLevel,
    useEnhancedProtection,
    useCanvasRendering,
    isSelectionMode,
    onPhotoSelect: handlePhotoSelect,
    onSelectAll: selectAll,
    onDeselectAll: deselectAll,
    eventName,
    eventLogo,
    eventDate,
    expiresAt,
    feedbackEnabled,
    feedbackOptions,
    heroLogoVisible,
    heroLogoSize,
    heroLogoPosition,
    onLogout,
  };

  // Determine if we should show hero header (decoupled from layout)
  const effectiveHeaderStyle = headerStyle || theme.headerStyle;
  const showHeroHeader = effectiveHeaderStyle === 'hero';

  let LayoutComponent: React.ComponentType<BaseGalleryLayoutProps>;
  switch (galleryLayout) {
    case 'masonry':
      LayoutComponent = MasonryGalleryLayout;
      break;
    case 'carousel':
      LayoutComponent = CarouselGalleryLayout;
      break;
    case 'timeline':
      LayoutComponent = TimelineGalleryLayout;
      break;
    case 'mosaic':
      LayoutComponent = MosaicGalleryLayout;
      break;
    case 'gallery-premium':
      LayoutComponent = GalleryPremiumLayout;
      break;
    case 'gallery-story':
      LayoutComponent = GalleryStoryLayout;
      break;
    default:
      LayoutComponent = GridGalleryLayout;
  }

  // Gallery Premium and Gallery Story layouts have their own integrated hero/header
  const isFullPageLayout = galleryLayout === 'gallery-premium' || galleryLayout === 'gallery-story';

  return (
    <>
      {/* Hero Header - shown when headerStyle is 'hero' (skip for full-page layouts with integrated hero) */}
      {showHeroHeader && !isFullPageLayout && (
        <HeroHeader
          photos={photos}
          slug={slug}
          eventName={eventName}
          eventLogo={eventLogo}
          eventDate={eventDate}
          expiresAt={expiresAt}
          heroPhotoOverride={heroPhotoOverride}
          heroLogoVisible={heroLogoVisible}
          heroLogoSize={heroLogoSize}
          heroLogoPosition={heroLogoPosition}
          dividerStyle={heroDividerStyle}
          allowDownloads={allowDownloads}
          protectionLevel={protectionLevel}
          useEnhancedProtection={useEnhancedProtection}
          useCanvasRendering={useCanvasRendering}
          heroImageAnchor={heroImageAnchor}
          photographerName={photographerName}
          photographerUrl={photographerUrl}
          credits={credits}
          onDownloadAll={onDownloadAll}
          isDownloading={isDownloading}
          onSelectPhotos={onSelectPhotos}
        />
      )}

      {!isFullPageLayout && belowHero}

      {/* Selection Mode Controls - Not shown for carousel, full-page layouts, or when controls are hidden */}
      {showSelectionControls && photos.length > 1 && galleryLayout !== 'carousel' && !isFullPageLayout && (
        <div className="mb-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={toggleSelectionMode}
              title={t('gallery.selectPhotosHint')}
              className="text-xs sm:text-sm"
            >
              {isSelectionMode ? t('gallery.cancelSelection') : t('gallery.selectPhotos')}
            </Button>
            {!isSelectionMode && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  toggleSelectionMode();
                  selectAll();
                }}
                className="text-xs sm:text-sm"
              >
                {t('gallery.selectAll')}
              </Button>
            )}
            {!isSelectionMode && (
              <Button
                variant="ghost"
                size="sm"
                leftIcon={<Play className="w-4 h-4" />}
                onClick={handleStartSlideshow}
                className="text-xs sm:text-sm"
              >
                {t('gallery.slideshow')}
              </Button>
            )}
          </div>
          
          {isSelectionMode && (
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-2 sm:gap-3">
              <span className="text-xs sm:text-sm text-muted-theme">
                {t('gallery.photosSelected', { count: selectedPhotos.size })}
              </span>
              <div className="flex items-center gap-2 flex-wrap">
                <Button variant="ghost" size="sm" onClick={selectAll} className="text-xs sm:text-sm">
                  {t('gallery.selectAll')}
                </Button>
                <Button variant="ghost" size="sm" onClick={deselectAll} className="text-xs sm:text-sm">
                  {t('gallery.deselectAll')}
                </Button>
                {selectedPhotos.size > 0 && (
                  <Button
                    variant="primary"
                    size="sm"
                    leftIcon={<Package className="w-4 h-4" />}
                    onClick={handleDownloadSelected}
                    className="text-xs sm:text-sm"
                  >
                    <span className="hidden sm:inline">{t('gallery.downloadSelected', { count: selectedPhotos.size })}</span>
                    <span className="sm:hidden">{t('common.download')} ({selectedPhotos.size})</span>
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Render the selected layout */}
      <Suspense fallback={<SkeletonGalleryGrid count={12} />}>
        <LayoutComponent {...layoutProps} />
      </Suspense>

      {/* Lightbox - skip for full-page layouts which have their own lightbox */}
      {selectedPhotoIndex !== null && !isFullPageLayout && (
        <PhotoLightbox
          photos={photos}
          initialIndex={selectedPhotoIndex}
          onClose={() => { setSelectedPhotoIndex(null); setAutoPlayLightbox(false); }}
          slug={slug}
          feedbackEnabled={feedbackEnabled || false}
          allowDownloads={allowDownloads}
          protectionLevel={protectionLevel}
          useEnhancedProtection={useEnhancedProtection}
          useCanvasRendering={useCanvasRendering}
          disableRightClick={disableRightClick}
          enableDevtoolsProtection={enableDevtoolsProtection}
          initialShowFeedback={openFeedbackInitially}
          onFeedbackChange={onFeedbackChange}
          initialAutoPlay={autoPlayLightbox}
        />
      )}
    </>
  );
};
