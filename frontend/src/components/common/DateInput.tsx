import React, { useEffect, useId, useRef, useState } from 'react';
import { clsx } from 'clsx';
import { Calendar } from 'lucide-react';
import { displayToIso, isoToDisplay } from '../../utils/dateLocale';

interface DateInputProps {
  /** yyyy-MM-dd, or '' when empty */
  value: string;
  /** Called with yyyy-MM-dd, or '' when cleared */
  onChange: (iso: string) => void;
  label?: string;
  error?: string;
  min?: string;
  max?: string;
  id?: string;
  className?: string;
  disabled?: boolean;
}

/**
 * Date field that always reads and types as dd/mm/yyyy, whatever language the
 * browser is set to. A native <input type="date"> follows the browser's locale
 * (mm/dd/yyyy on an English Mac), so it stays hidden and only supplies the
 * calendar popup behind the icon.
 */
export const DateInput: React.FC<DateInputProps> = ({
  value,
  onChange,
  label,
  error,
  min,
  max,
  id,
  className,
  disabled,
}) => {
  const autoId = useId();
  const inputId = id || `date-${autoId}`;
  const pickerRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(() => isoToDisplay(value));

  // Follow outside changes (form reset, picker, loaded data)
  useEffect(() => {
    if (displayToIso(text) !== value) setText(isoToDisplay(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const handleText = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value.replace(/[^\d/.\-\s]/g, '');
    setText(next);
    if (next.trim() === '') {
      onChange('');
      return;
    }
    const iso = displayToIso(next);
    if (iso) onChange(iso);
  };

  const handleBlur = () => {
    const iso = displayToIso(text);
    // Tidy "5/3/26" into "05/03/2026"; put back the last good value if unreadable
    setText(iso ? isoToDisplay(iso) : text.trim() === '' ? '' : isoToDisplay(value));
  };

  const openPicker = () => {
    const el = pickerRef.current;
    if (!el || disabled) return;
    try {
      if (typeof el.showPicker === 'function') {
        el.showPicker();
        return;
      }
    } catch {
      /* fall through */
    }
    el.focus();
    el.click();
  };

  return (
    <div className="w-full">
      {label && (
        <label
          htmlFor={inputId}
          className="block text-sm font-medium text-neutral-700 dark:text-neutral-300 mb-1.5"
        >
          {label}
        </label>
      )}
      <div className="relative">
        <button
          type="button"
          onClick={openPicker}
          disabled={disabled}
          aria-label="Open calendar"
          className="absolute inset-y-0 left-0 pl-3 pr-1 flex items-center text-neutral-500 dark:text-neutral-400 hover:text-neutral-800 dark:hover:text-neutral-200"
        >
          <Calendar className="w-5 h-5" />
        </button>
        <input
          id={inputId}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          placeholder="dd/mm/yyyy"
          value={text}
          onChange={handleText}
          onBlur={handleBlur}
          disabled={disabled}
          className={clsx('input pl-10', error && 'border-red-500 focus-visible:ring-red-500', className)}
          aria-invalid={error ? 'true' : 'false'}
          aria-describedby={error ? `${inputId}-error` : undefined}
        />
        <input
          ref={pickerRef}
          type="date"
          tabIndex={-1}
          aria-hidden="true"
          value={value}
          min={min}
          max={max}
          onChange={(e) => onChange(e.target.value)}
          className="absolute left-0 bottom-0 w-px h-px opacity-0 pointer-events-none"
        />
      </div>
      {error && (
        <p id={`${inputId}-error`} className="mt-1.5 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
};
