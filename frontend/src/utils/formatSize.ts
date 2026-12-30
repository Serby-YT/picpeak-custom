// Decimal units, the way phones and browsers' download lists count, so the total
// here matches the size the browser shows while downloading
export const formatSize = (bytes: number): string => {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
};
