/**
 * Leaving an app's built-in browser (Instagram, Facebook) for the real one.
 *
 * There is no official way out, only addresses the phone itself understands:
 * x-safari-https:// on an iPhone, intent:// on Android. An app may ignore them,
 * so whoever uses this must also offer "copy link" and say how to do it by hand.
 */
const DOWNLOAD_PARAM = 'download';

/** The gallery's own link, without Facebook's tracking tail, that opens on the download sheet. */
export const galleryDownloadLink = (loc: Pick<Location, 'origin' | 'pathname'> = window.location): string =>
  `${loc.origin}${loc.pathname}?${DOWNLOAD_PARAM}=all`;

export const externalBrowserHref = (url: string, ios: boolean): string => {
  const bare = url.replace(/^https?:\/\//, '');
  const scheme = url.startsWith('http://') ? 'http' : 'https';
  return ios
    ? `x-safari-${scheme}://${bare}`
    : `intent://${bare}#Intent;scheme=${scheme};action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end`;
};

export const wantsDownloadSheet = (search: string = window.location.search): boolean =>
  new URLSearchParams(search).get(DOWNLOAD_PARAM) === 'all';

/** Drop the marker, so a reload or a forwarded link opens the gallery normally. */
export const clearDownloadMarker = (): void => {
  const url = new URL(window.location.href);
  url.searchParams.delete(DOWNLOAD_PARAM);
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
};

export const copyText = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older in-app browsers have no clipboard API
    const field = document.createElement('textarea');
    field.value = text;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    field.remove();
    return ok;
  }
};
