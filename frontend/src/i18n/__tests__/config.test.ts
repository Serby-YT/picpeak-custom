import { afterAll, describe, expect, it } from 'vitest';
import i18n from '../config';

describe('languages', () => {
  afterAll(() => i18n.changeLanguage('en'));

  it('fetches German when it is asked for, also as de-AT', async () => {
    await i18n.changeLanguage('de-AT');
    expect(i18n.t('gallery.downloadAll')).toBe('Alle herunterladen');
  });

  it('shows English to everyone else', async () => {
    await i18n.changeLanguage('ro-RO');
    expect(i18n.t('gallery.downloadAll')).toBe('Download All');
    expect(i18n.t('gallery.selectionReady', { count: 1 })).toBe('1 photo ready');
    expect(i18n.t('gallery.selectionReady', { count: 8 })).toBe('8 photos ready');
  });
});
