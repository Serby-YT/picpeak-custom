import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, FolderOpen, Image, Loader2, Upload, X } from 'lucide-react';
import axios from 'axios';
import { clsx } from 'clsx';
import { toast } from 'react-toastify';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Button } from '../common';
import { api } from '../../config/api';
import { categoriesService } from '../../services/categories.service';
import { settingsService } from '../../services/settings.service';
import { photosService } from '../../services/photos.service';
import { extensionsToMimeTypes, extensionsToAcceptString } from '../../utils/fileTypes';
import {
  messageOf,
  runUploads,
  type ConflictChoice,
  type FailedFile,
  type FileStatus,
  type SendBatch,
} from '../../utils/uploadQueue';
import { findUploadRoute, type UploadRoute } from '../../utils/uploadRoute';

interface PhotoUploadProps {
  eventId: number;
  /** allDone is false when some files failed and are still selected for another try */
  onUploadComplete?: (allDone: boolean) => void;
}

// No byte moving for this long means the connection is dead, not slow
const STALL_TIMEOUT_MS = 45000;

const keyOf = (file: File) => `${file.webkitRelativePath || file.name}:${file.size}:${file.lastModified}`;

/**
 * Upload photos and films to a gallery.
 *
 * Everything chosen is first compared with what the gallery has, by name and
 * size, so after a failed upload the same folder can simply be chosen again:
 * only what is missing goes up.
 */
export const PhotoUpload: React.FC<PhotoUploadProps> = ({ eventId, onUploadComplete }) => {
  const { t } = useTranslation();
  const [files, setFiles] = useState<File[]>([]);
  const [statuses, setStatuses] = useState<Record<string, FileStatus>>({});
  const [isChecking, setIsChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [conflict, setConflict] = useState<ConflictChoice>('skip');
  const [isUploading, setIsUploading] = useState(false);
  const [sentBytes, setSentBytes] = useState(0);
  const [plannedBytes, setPlannedBytes] = useState(0);
  const [plannedCount, setPlannedCount] = useState(0);
  const [isDirect, setIsDirect] = useState(false);
  const [failed, setFailed] = useState<FailedFile[]>([]);
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const checkRound = useRef(0);

  const { data: categories = [] } = useQuery({
    queryKey: ['event-categories', eventId],
    queryFn: () => categoriesService.getEventCategories(eventId),
  });

  const { data: settings } = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => settingsService.getAllSettings(),
  });

  const allowedMimeTypes = useMemo(
    () => extensionsToMimeTypes(settings?.general_allowed_file_types),
    [settings?.general_allowed_file_types]
  );
  const acceptString = useMemo(
    () => extensionsToAcceptString(settings?.general_allowed_file_types),
    [settings?.general_allowed_file_types]
  );

  // React has no name for this attribute
  useEffect(() => {
    folderInputRef.current?.setAttribute('webkitdirectory', '');
  }, []);

  // Closing the tab half way is the one thing no retry can fix
  useEffect(() => {
    if (!isUploading) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isUploading]);

  const compare = async (list: File[]) => {
    const round = ++checkRound.current;
    setIsChecking(true);
    setCheckFailed(false);
    try {
      const { data } = await api.post<{ statuses: FileStatus[] }>(`/admin/photos/${eventId}/check-existing`, {
        files: list.map((f) => ({ name: f.name, size: f.size })),
      });
      if (round !== checkRound.current) return;
      setStatuses(Object.fromEntries(list.map((f, i) => [keyOf(f), data.statuses[i]])));
    } catch {
      // Not fatal: the server compares again as each photo arrives
      if (round === checkRound.current) setCheckFailed(true);
    } finally {
      if (round === checkRound.current) setIsChecking(false);
    }
  };

  const updateFiles = (list: File[]) => {
    setFiles(list);
    if (list.length > 0) {
      compare(list);
    } else {
      checkRound.current += 1;
      setStatuses({});
      setIsChecking(false);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const known = new Set(files.map(keyOf));
    const picked = Array.from(e.target.files || []).filter(
      // "._SRB_0001.jpg" are macOS's own leftovers on memory cards, not photos
      (f) => allowedMimeTypes.includes(f.type) && !f.name.startsWith('.') && !known.has(keyOf(f))
    );
    // Lets the same folder be chosen again
    e.target.value = '';
    if (picked.length === 0) {
      toast.info(t('upload.nothingToAdd'));
      return;
    }
    setFailed([]);
    updateFiles([...files, ...picked]);
  };

  const groups = useMemo(() => {
    const by = { new: [] as File[], present: [] as File[], damaged: [] as File[], different: [] as File[] };
    files.forEach((f) => by[statuses[keyOf(f)] ?? 'new'].push(f));
    return by;
  }, [files, statuses]);

  const toSend = useMemo(
    () => [...groups.damaged, ...groups.new, ...(conflict === 'skip' ? [] : groups.different)],
    [groups, conflict]
  );

  // The choice is only for files the window asked about. Two folders can each hold
  // an IMG_0001.jpg that the gallery does not have; both must go in.
  const choiceFor = (file: File): ConflictChoice => {
    const name = file.name.normalize('NFC');
    const asked = statuses[keyOf(file)] === 'different'
      && files.filter((f) => f.name.normalize('NFC') === name).length === 1;
    return asked ? conflict : 'add';
  };

  const sendBatch = (choice: ConflictChoice, route: UploadRoute): SendBatch => async (batch, onBytes) => {
    const formData = new FormData();
    // Fields first: the server reads the form in order
    formData.append('on_conflict', choice);
    if (selectedCategoryId) formData.append('category_id', selectedCategoryId.toString());
    batch.forEach((file) => formData.append('photos', file, file.name));

    const controller = new AbortController();
    let lastProgressAt = Date.now();
    let delivered = false;
    const watchdog = setInterval(() => {
      if (!delivered && Date.now() - lastProgressAt > STALL_TIMEOUT_MS) controller.abort();
    }, 5000);
    const wasDirect = route.direct;
    const { url, ...way } = route.target(eventId);
    try {
      // Plain axios for the private address: api would answer an expired ticket by
      // sending the admin to the login page in the middle of an upload
      const { data } = await (wasDirect ? axios : api).post(url, formData, {
        ...way,
        signal: controller.signal,
        onUploadProgress: (e) => {
          lastProgressAt = Date.now();
          delivered = Boolean(e.total && e.loaded >= e.total);
          onBytes(e.loaded);
        },
      });
      return { errors: data.errors ?? [], skipped: data.skipped?.length ?? 0 };
    } catch (error) {
      // Left the house, or the ticket ran out: the next try goes over the internet
      const status = (error as { response?: { status?: number } }).response?.status;
      if (wasDirect && (!status || status === 401 || status === 403)) {
        route.giveUpDirect();
        setIsDirect(false);
        throw new Error('Direct connection lost');
      }
      throw error;
    } finally {
      clearInterval(watchdog);
    }
  };

  const handleUpload = async () => {
    if (toSend.length === 0 || isUploading) return;
    setIsUploading(true);
    setFailed([]);
    setSentBytes(0);
    setPlannedCount(toSend.length);
    setPlannedBytes(toSend.reduce((sum, f) => sum + f.size, 0));

    // A film over the proxy's size limit goes up in pieces, after the rest
    const films = toSend.filter((f) => photosService.shouldUseChunkedUpload(f.size));
    const small = toSend.filter((f) => !photosService.shouldUseChunkedUpload(f.size));
    const problems: FailedFile[] = [];

    try {
      const weigh = (list: File[]) => list.reduce((sum, f) => sum + f.size, 0);
      const plain = small.filter((f) => choiceFor(f) === 'add');
      const asked = small.filter((f) => choiceFor(f) !== 'add');
      const route = await findUploadRoute(eventId);
      setIsDirect(route.direct);
      const first = await runUploads(plain, sendBatch('add', route), { onProgress: setSentBytes });
      const second = await runUploads(asked, sendBatch(conflict, route), {
        onProgress: (bytes) => setSentBytes(weigh(plain) + bytes),
      });
      problems.push(...first.failed, ...second.failed);

      let done = weigh(small);
      for (const film of films) {
        try {
          let stored = false;
          if (route.direct) {
            // No size limit on the private address: in one go
            try {
              const result = await sendBatch(choiceFor(film), route)([film], (bytes) => setSentBytes(done + Math.min(bytes, film.size)));
              if (result.errors.length > 0) throw new Error(result.errors[0].error);
              stored = true;
            } catch (error) {
              // 400: the stricter check of whole files; in pieces it may still pass
              const status = (error as { response?: { status?: number } }).response?.status;
              if (route.direct && status !== 400) throw error;
            }
          }
          if (!stored) {
            const photos = await photosService.uploadLargeFile(
              eventId,
              film,
              selectedCategoryId,
              (percent) => setSentBytes(done + (film.size * percent) / 100),
              choiceFor(film)
            );
            if (photos.length === 0) throw new Error(t('upload.notReadable'));
          }
        } catch (error) {
          problems.push({ file: film, reason: messageOf(error) });
        }
        done += film.size;
      }

      const uploaded = toSend.length - problems.length;
      setFailed(problems);
      // What failed stays selected, so trying again is one click
      updateFiles(problems.map((p) => p.file));
      if (problems.length === 0) {
        toast.success(t('upload.uploadedCount', { count: uploaded }));
      } else {
        toast.warning(t('upload.uploadedSome', { uploaded, failed: problems.length }), { autoClose: false });
      }
      onUploadComplete?.(problems.length === 0);
    } finally {
      setIsUploading(false);
    }
  };

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  };

  const percent = plannedBytes > 0 ? Math.min(100, Math.round((sentBytes / plannedBytes) * 100)) : 0;
  const checked = files.length > 0 && !isChecking && !checkFailed;

  return (
    <div className="space-y-4">
      {/* Category Selection */}
      <div>
        <label htmlFor="upload-category" className="block text-sm font-medium text-neutral-700 dark:text-neutral-300 mb-2">
          {t('upload.photoCategory')}
        </label>
        <select
          id="upload-category"
          value={selectedCategoryId || ''}
          disabled={isUploading}
          onChange={(e) => setSelectedCategoryId(e.target.value ? Number(e.target.value) : null)}
          className="w-full px-3 py-2 border border-neutral-300 dark:border-neutral-600 rounded-lg bg-white dark:bg-neutral-800 text-neutral-900 dark:text-neutral-100 focus:ring-2 focus:ring-primary-500"
        >
          <option value="">{t('upload.noCategory')}</option>
          {categories.map((category) => (
            <option key={category.id} value={category.id}>
              {category.name} {!category.is_global && t('upload.eventSpecific')}
            </option>
          ))}
        </select>
      </div>

      {/* File Input Area */}
      <div
        className={clsx(
          'border-2 border-dashed rounded-lg p-6 text-center transition-colors',
          files.length > 0 ? 'border-primary-400 bg-primary-50/30 dark:bg-primary-900/20' : 'border-neutral-300 dark:border-neutral-600'
        )}
      >
        <Upload className="w-10 h-10 mx-auto text-neutral-400 dark:text-neutral-500 mb-3" />
        <div className="flex flex-col sm:flex-row justify-center gap-2 mb-3">
          <Button variant="outline" className="min-h-[44px]" disabled={isUploading} onClick={() => fileInputRef.current?.click()} leftIcon={<Image className="w-4 h-4" />}>
            {t('upload.choosePhotos')}
          </Button>
          <Button variant="outline" className="min-h-[44px]" disabled={isUploading} onClick={() => folderInputRef.current?.click()} leftIcon={<FolderOpen className="w-4 h-4" />}>
            {t('upload.chooseFolder')}
          </Button>
        </div>
        <p className="text-sm text-neutral-500 dark:text-neutral-400">{t('upload.reuploadHint')}</p>
        <input ref={fileInputRef} type="file" multiple accept={acceptString} onChange={handleFileSelect} className="hidden" data-testid="upload-files" />
        <input ref={folderInputRef} type="file" multiple onChange={handleFileSelect} className="hidden" data-testid="upload-folder" />
      </div>

      {/* What the comparison found */}
      {files.length > 0 && !isUploading && (
        <div className="rounded-lg border border-neutral-200 dark:border-neutral-700 p-4 text-sm space-y-2 text-neutral-700 dark:text-neutral-300" aria-live="polite">
          <div className="flex items-center justify-between gap-3">
            <p className="font-medium">{t('upload.selectedCount', { count: files.length })}</p>
            <button type="button" onClick={() => { setFailed([]); updateFiles([]); }} className="min-h-[44px] px-2 underline text-neutral-500 dark:text-neutral-400">
              {t('upload.clearSelection')}
            </button>
          </div>
          {isChecking && (
            <p className="flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> {t('upload.comparing')}
            </p>
          )}
          {checkFailed && <p>{t('upload.compareFailed')}</p>}
          {checked && (
            <ul className="space-y-1">
              {groups.present.length > 0 && (
                <li className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-green-600 shrink-0" /> {t('upload.alreadyThere', { count: groups.present.length })}
                </li>
              )}
              {groups.damaged.length > 0 && (
                <li className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" /> {t('upload.toRestore', { count: groups.damaged.length })}
                </li>
              )}
              {groups.new.length > 0 && (
                <li className="flex items-center gap-2">
                  <Upload className="w-4 h-4 shrink-0" /> {t('upload.toAdd', { count: groups.new.length })}
                </li>
              )}
            </ul>
          )}
          {checked && groups.different.length > 0 && (
            <div className="pt-2 border-t border-neutral-200 dark:border-neutral-700">
              <label htmlFor="upload-conflict" className="block mb-2">
                {t('upload.differentFiles', { count: groups.different.length })}{' '}
                <span className="text-neutral-500 dark:text-neutral-400">
                  ({groups.different.slice(0, 3).map((f) => f.name).join(', ')}{groups.different.length > 3 ? '…' : ''})
                </span>
              </label>
              <select
                id="upload-conflict"
                value={conflict}
                onChange={(e) => setConflict(e.target.value as ConflictChoice)}
                className="w-full px-3 py-2 min-h-[44px] border border-neutral-300 dark:border-neutral-600 rounded-lg bg-white dark:bg-neutral-800"
              >
                <option value="skip">{t('upload.conflictSkip')}</option>
                <option value="replace">{t('upload.conflictReplace')}</option>
                <option value="add">{t('upload.conflictAdd')}</option>
              </select>
            </div>
          )}
        </div>
      )}

      {/* Failed files, with the reason */}
      {failed.length > 0 && !isUploading && (
        <div className="rounded-lg border border-red-300 dark:border-red-800 p-4 text-sm">
          <p className="font-medium text-red-700 dark:text-red-400 mb-1">{t('upload.failedCount', { count: failed.length })}</p>
          <ul className="max-h-40 overflow-y-auto text-neutral-600 dark:text-neutral-400">
            {failed.map(({ file, reason }) => (
              <li key={keyOf(file)} className="flex items-center justify-between gap-2">
                <span className="truncate">{file.name}: {reason}</span>
                <button
                  type="button"
                  onClick={() => {
                    setFailed((prev) => prev.filter((p) => p.file !== file));
                    updateFiles(files.filter((f) => f !== file));
                  }}
                  className="w-11 h-11 shrink-0 inline-flex items-center justify-center"
                  aria-label={t('upload.removeFile', { name: file.name })}
                >
                  <X className="w-4 h-4" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Upload Button */}
      {!isUploading && (
        <div className="flex justify-end">
          <Button
            variant="primary"
            className="min-h-[44px]"
            onClick={handleUpload}
            disabled={toSend.length === 0 || isChecking}
            leftIcon={<Upload className="w-4 h-4" />}
          >
            {checked && toSend.length === 0
              ? t('upload.nothingMissing')
              : failed.length > 0
                ? t('upload.tryAgainCount', { count: toSend.length })
                : t('upload.uploadCount', { count: toSend.length })}
          </Button>
        </div>
      )}

      {/* Progress Bar */}
      {isUploading && (
        <div className="mt-4">
          <div className="flex justify-between text-sm text-neutral-600 dark:text-neutral-400 mb-1">
            <span>
              {t('upload.uploadingCount', { count: plannedCount })} · {formatFileSize(Math.min(sentBytes, plannedBytes))} / {formatFileSize(plannedBytes)}
            </span>
            <span className="tabular-nums">{percent}%</span>
          </div>
          <div className="w-full bg-neutral-200 dark:bg-neutral-700 rounded-full h-2">
            <div className="bg-primary-600 h-2 rounded-full transition-all duration-300" style={{ width: `${percent}%` }} />
          </div>
          <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-1">{isDirect ? `${t('upload.directRoute')} ` : ''}{t('upload.keepOpen')}</p>
        </div>
      )}
    </div>
  );
};

PhotoUpload.displayName = 'PhotoUpload';
