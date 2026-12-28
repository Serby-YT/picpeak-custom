import { api } from '../config/api';

/**
 * Which way photos travel to the server.
 *
 * Next to the server, the internet is a detour: out through the provider, to
 * Cloudflare and back into the same house. The server also has a private
 * address (Tailscale), and the browser simply tries whether it answers. When it
 * does not, or stops doing so, photos take the normal way.
 */
export interface UploadRoute {
  readonly direct: boolean;
  /** Address and extra headers for this moment's way in */
  target: (eventId: number) => { url: string; headers?: Record<string, string>; withCredentials?: boolean };
  /** The private address stopped answering; carry on over the internet */
  giveUpDirect: () => void;
}

const PROBE_MS = 2000;

export const findUploadRoute = async (eventId: number): Promise<UploadRoute> => {
  let base: string | null = null;
  let ticket = '';
  try {
    const { data } = await api.post<{ url: string | null; ticket?: string }>(`/admin/photos/${eventId}/upload-ticket`);
    if (data.url && data.ticket) {
      const answer = await fetch(`${data.url}/api/public/settings`, {
        signal: AbortSignal.timeout(PROBE_MS),
        credentials: 'omit',
        cache: 'no-store',
      });
      if (answer.ok) {
        base = data.url;
        ticket = data.ticket;
      }
    }
  } catch {
    // Not at home, no Tailscale, or nothing set up: the normal way it is
  }

  return {
    get direct() {
      return base !== null;
    },
    target: (id) =>
      base
        ? {
            url: `${base}/api/admin/events/${id}/upload`,
            headers: { Authorization: `Bearer ${ticket}` },
            withCredentials: false,
          }
        : { url: `/admin/events/${id}/upload` },
    giveUpDirect: () => {
      base = null;
    },
  };
};
