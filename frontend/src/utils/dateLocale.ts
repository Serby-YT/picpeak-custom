import i18n from 'i18next';
import { format as dateFnsFormat } from 'date-fns';
import { de, enGB, enUS } from 'date-fns/locale';
import type { Locale } from 'date-fns';

// One place that decides how every date in the app is written.
// English defaults to British order (29/11/2026, 29 Nov 2026, 24-hour clock).
// US order is used only if the admin date-format setting explicitly asks for it.
let settingLocaleTag = 'en-GB';

type DateFormatSetting = string | { format?: string; locale?: string } | null | undefined;

export const setDateFormatSetting = (setting: DateFormatSetting) => {
  if (!setting) return;
  if (typeof setting === 'string') {
    settingLocaleTag = /^MM[/.-]dd/i.test(setting) ? 'en-US' : 'en-GB';
  } else if (setting.locale) {
    settingLocaleTag = setting.locale;
  } else if (setting.format) {
    settingLocaleTag = /^MM[/.-]dd/i.test(setting.format) ? 'en-US' : 'en-GB';
  }
};

export const getDateLocale = (): Locale => {
  const lang = (i18n.language || 'en').toLowerCase();
  if (lang.startsWith('de')) return de;
  return settingLocaleTag === 'en-US' ? enUS : enGB;
};

const toDate = (value: Date | string | number): Date =>
  value instanceof Date ? value : new Date(value);

/**
 * Format a date with the app locale. date-fns tokens:
 * 'P' 29/11/2026 · 'PP' 29 Nov 2026 · 'PPP' 29 November 2026 · 'p' 14:30
 */
export const formatDate = (value: Date | string | number, formatStr = 'P'): string => {
  const date = toDate(value);
  if (isNaN(date.getTime())) return '';
  return dateFnsFormat(date, formatStr, { locale: getDateLocale() });
};

// yyyy-MM-dd (what the API and <input type="date"> use) <-> dd/MM/yyyy (what people read)
export const isoToDisplay = (iso: string): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
};

export const displayToIso = (text: string): string | null => {
  const m = /^\s*(\d{1,2})[/.\-\s](\d{1,2})[/.\-\s](\d{2}|\d{4})\s*$/.exec(text || '');
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  let year = Number(m[3]);
  if (m[3].length === 2) year += 2000;
  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};
