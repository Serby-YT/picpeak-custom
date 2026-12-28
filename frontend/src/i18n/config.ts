import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';

import enTranslations from './locales/en.json';

// German travels only to those who read German
const germanOnDemand = {
  type: 'backend' as const,
  init() {},
  read(language: string, _namespace: string, done: (error: unknown, data: any) => void) {
    if (language !== 'de') {
      done(null, {});
      return;
    }
    import('./locales/de.json').then((m) => done(null, m.default), (error) => done(error, null));
  },
};

i18n
  .use(germanOnDemand)
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    fallbackLng: 'en',
    debug: false,
    
    resources: {
      en: {
        translation: enTranslations,
      },
    },
    partialBundledLanguages: true,
    supportedLngs: ['en', 'de'],
    nonExplicitSupportedLngs: true,
    
    interpolation: {
      escapeValue: false,
    },

    // Use v4 format for pluralization (_one/_other instead of _plural suffix)
    compatibilityJSON: 'v4',
    
    detection: {
      order: ['localStorage', 'cookie', 'navigator', 'htmlTag'],
      caches: ['localStorage', 'cookie'],
    },
  });

export default i18n;