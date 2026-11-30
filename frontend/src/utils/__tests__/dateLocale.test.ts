import { describe, it, expect } from 'vitest';
import { displayToIso, isoToDisplay, formatDate, setDateFormatSetting } from '../dateLocale';

describe('dateLocale', () => {
  it('shows ISO dates as dd/mm/yyyy', () => {
    expect(isoToDisplay('2026-11-29')).toBe('29/11/2026');
    expect(isoToDisplay('2026-11-29T10:00:00Z')).toBe('29/11/2026');
    expect(isoToDisplay('')).toBe('');
  });

  it('reads typed dd/mm/yyyy (and short forms) as ISO', () => {
    expect(displayToIso('29/11/2026')).toBe('2026-11-29');
    expect(displayToIso('5/3/26')).toBe('2026-03-05');
    expect(displayToIso('05.03.2026')).toBe('2026-03-05');
  });

  it('rejects impossible or partial dates', () => {
    expect(displayToIso('31/02/2026')).toBeNull();
    expect(displayToIso('13/13/2026')).toBeNull();
    expect(displayToIso('29/11')).toBeNull();
  });

  it('formats day-first by default', () => {
    setDateFormatSetting({ format: 'dd/MM/yyyy', locale: 'en-GB' });
    const d = new Date(2026, 10, 29, 14, 30);
    expect(formatDate(d)).toBe('29/11/2026');
    expect(formatDate(d, 'PP')).toBe('29 Nov 2026');
    expect(formatDate(d, 'p')).toBe('14:30');
    expect(formatDate('not a date')).toBe('');
  });
});
