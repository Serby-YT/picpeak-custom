import { api } from '../config/api';
import type { GalleryInfo, GalleryData, GalleryStats, ResolvedGalleryIdentifier } from '../types';
import { normalizeRequirePassword } from '../utils/accessControl';
import { buildResourceUrl } from '../utils/url';

// One ~1GB slice of a whole-gallery download (see DownloadPartsModal)
export interface DownloadPart {
  index: number;
  photoCount: number;
  size: number;
}

/**
 * Keep the MIME type that came back with the response.
 *
 * With responseType 'blob' axios already returns a Blob whose type is taken
 * from Content-Type. Re-wrapping it as `new Blob([response.data])` throws that
 * away and produces a Blob of type "", which is what made Opera save a photo as
 * Iubita_individual_0077.jpg.txt — it could not confirm the bytes matched the
 * .jpg name, so it appended one it trusted. Chrome guessed and got it right,
 * which is why this only showed up in Opera.
 */
const asTypedBlob = (response: { data: Blob; headers?: any }, fallbackType?: string): Blob => {
  const headerType = response.headers?.['content-type'] || response.headers?.get?.('content-type');
  const type = response.data?.type || headerType || fallbackType || 'application/octet-stream';
  return response.data instanceof Blob && response.data.type
    ? response.data
    : new Blob([response.data], { type });
};

export const galleryService = {
  // Verify share token
  async verifyToken(slug: string, token: string): Promise<{ valid: boolean }> {
    const response = await api.get<{ valid: boolean }>(`/gallery/${slug}/verify-token/${token}`);
    return response.data;
  },

  // Get basic gallery info (no auth required)
  async getGalleryInfo(slug: string, token?: string): Promise<GalleryInfo> {
    const params = token ? { token } : {};
    const response = await api.get<GalleryInfo>(`/gallery/${slug}/info`, { params });
    const data = response.data;
    return {
      ...data,
      requires_password: normalizeRequirePassword((data as any)?.requires_password, true),
    };
  },

  // Get gallery photos (requires auth)
  async getGalleryPhotos(
    slug: string,
    filter?: 'liked' | 'favorited' | 'commented' | 'rated' | 'all',
    guestId?: string
  ): Promise<GalleryData> {
    const params: any = {};
    if (filter && filter !== 'all') {
      params.filter = filter;
      if (guestId) {
        params.guest_id = guestId;
      }
    }
    const response = await api.get<GalleryData>(`/gallery/${slug}/photos`, { params });
    const data = response.data;
    const normalizedEvent = data?.event
      ? {
          ...data.event,
          require_password: normalizeRequirePassword((data.event as any)?.require_password, true),
        }
      : data.event;
    return {
      ...data,
      event: normalizedEvent,
    };
  },

  // Download single photo
  async downloadPhoto(slug: string, photoId: number, filename: string): Promise<void> {
    try {
      const response = await api.get(`/gallery/${slug}/download/${photoId}`, {
        responseType: 'blob',
      });
      const url = window.URL.createObjectURL(asTypedBlob(response));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Safari (iPhone included) can still be reading the blob after click()
      // returns; freeing it at once cancels the save. A minute is plenty.
      setTimeout(() => window.URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      // Fallback: use the view endpoint if direct download fails (e.g., missing original)
      try {
        const response = await api.get(`/gallery/${slug}/photo/${photoId}`, {
          responseType: 'blob',
        });
        const url = window.URL.createObjectURL(asTypedBlob(response));
        const link = document.createElement('a');
        link.href = url;
        link.setAttribute('download', filename);
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => window.URL.revokeObjectURL(url), 60_000);
      } catch (fallbackErr) {
        throw fallbackErr;
      }
    }
  },

  // Download all photos as ZIP
  async downloadAllPhotos(slug: string): Promise<void> {
    // Hand the URL to the browser rather than buffering the archive ourselves.
    //
    // This used to fetch the whole zip with responseType: 'blob' and save it
    // from an object URL, which fails on a phone in two different ways. iOS
    // Safari has a per-tab memory ceiling far below the size of a real gallery,
    // so a ~500MB archive never completes at all. And the Blob was built with
    // no MIME type, so Android's download manager could not confirm the bytes
    // matched the .zip name and appended .txt to it.
    //
    // A direct request streams to disk with no ceiling, and the server's own
    // Content-Type and Content-Disposition decide the type and the filename.
    // The gallery token rides along as a SameSite=Lax cookie, which is sent on
    // a top-level request like this one, so it stays authenticated without the
    // Authorization header the axios client would normally add.
    const link = document.createElement('a');
    link.href = buildResourceUrl(`/api/gallery/${encodeURIComponent(slug)}/download-all`);
    // Name it explicitly rather than leaving the attribute empty. An empty
    // download attribute asks the browser to fall back to Content-Disposition,
    // but the URL path ends in /download-all with no extension, and Opera
    // preferred to derive a name from that and then append .txt to it. Stating
    // the name removes the guess. The server still sends the same filename in
    // Content-Disposition, so nothing disagrees.
    link.setAttribute('download', `${slug}.zip`);
    document.body.appendChild(link);
    link.click();
    link.remove();
  },

  // The whole gallery as ~1GB parts, or [] when it cannot be split
  async getDownloadParts(slug: string): Promise<DownloadPart[]> {
    const response = await api.get<{ parts: DownloadPart[] }>(`/gallery/${encodeURIComponent(slug)}/download-parts`);
    return response.data.parts || [];
  },

  // One part, handed to the browser the same way as downloadAllPhotos. The
  // server answers Range requests for it, so the browser can resume it.
  downloadPart(slug: string, index: number, total: number): void {
    const link = document.createElement('a');
    link.href = buildResourceUrl(`/api/gallery/${encodeURIComponent(slug)}/download-all/part/${index}`);
    link.setAttribute('download', `${slug}-part-${index}-of-${total}.zip`);
    document.body.appendChild(link);
    link.click();
    link.remove();
  },

  // Download selected photos as ZIP
  async downloadSelectedPhotos(slug: string, photoIds: number[]): Promise<void> {
    // Same reasoning as downloadAllPhotos: let the browser download it, so the
    // ZIP streams straight into the Downloads folder with a live progress bar
    // (the server sends its exact size) instead of being held in page memory
    // until the last byte arrives. The ids travel in a POST body, so this is a
    // plain form rather than a link; the gallery cookie authenticates it just
    // like the download-all link. It posts into a hidden frame so an error
    // response can never replace the gallery page.
    const frameName = 'gallery-download-frame';
    let frame = document.querySelector<HTMLIFrameElement>(`iframe[name="${frameName}"]`);
    if (!frame) {
      frame = document.createElement('iframe');
      frame.name = frameName;
      frame.style.display = 'none';
      frame.setAttribute('aria-hidden', 'true');
      document.body.appendChild(frame);
    }

    const form = document.createElement('form');
    form.method = 'POST';
    form.action = buildResourceUrl(`/api/gallery/${encodeURIComponent(slug)}/download-selected`);
    form.target = frameName;
    form.style.display = 'none';

    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'photo_ids';
    input.value = photoIds.join(',');
    form.appendChild(input);

    document.body.appendChild(form);
    form.submit();
    form.remove();
  },

  // Get gallery statistics
  async getGalleryStats(slug: string): Promise<GalleryStats> {
    const response = await api.get<GalleryStats>(`/gallery/${slug}/stats`);
    return response.data;
  },

  async resolveIdentifier(identifier: string): Promise<ResolvedGalleryIdentifier> {
    const response = await api.get<ResolvedGalleryIdentifier>(`/gallery/resolve/${identifier}`);
    return response.data;
  },
};
