import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const post = vi.hoisted(() => vi.fn());
vi.mock('../../../config/api', () => ({ api: { post, get: vi.fn() } }));
const directPost = vi.hoisted(() => vi.fn());
vi.mock('axios', async (original) => ({ ...(await original<any>()), default: { post: directPost } }));
vi.mock('../../../services/categories.service', () => ({ categoriesService: { getEventCategories: async () => [] } }));
vi.mock('../../../services/settings.service', () => ({
  settingsService: { getAllSettings: async () => ({ general_allowed_file_types: 'jpg,jpeg,png' }) },
}));

import i18n from '../../../i18n/config';
import { PhotoUpload } from '../PhotoUpload';

const photo = (name: string) => new File([name], name, { type: 'image/jpeg', lastModified: 1 });
const sentNames = () =>
  post.mock.calls.filter(([url]) => url.endsWith('/upload')).flatMap(([, form]) => (form as FormData).getAll('photos').map((f) => (f as File).name));

describe('choosing the same folder again', () => {
  const onUploadComplete = vi.fn();
  let statuses: Record<string, string>;
  let refuse: string[];
  let ticket: { url: string | null; ticket?: string };

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    onUploadComplete.mockReset();
    post.mockReset();
    directPost.mockReset();
    ticket = { url: null };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    refuse = [];
    statuses = { 'a.jpg': 'present', 'b.jpg': 'damaged', 'c.jpg': 'new', 'd.jpg': 'different' };
    post.mockImplementation(async (url: string, body: any) => {
      if (url.endsWith('/upload-ticket')) return { data: ticket };
      if (url.endsWith('/check-existing')) return { data: { statuses: body.files.map((f: any) => statuses[f.name]) } };
      return { data: { skipped: [], errors: refuse.map((filename) => ({ filename, error: 'Invalid image file' })) } };
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PhotoUpload eventId={7} onUploadComplete={onUploadComplete} />
      </QueryClientProvider>
    );
    await waitFor(() => expect(screen.getByTestId('upload-files').getAttribute('accept')).toBe('image/jpeg,image/png'));
  });

  const choose = (...names: string[]) =>
    fireEvent.change(screen.getByTestId('upload-folder'), { target: { files: names.map(photo) } });

  it('sends only what is missing or damaged', async () => {
    choose('a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', '._a.jpg');
    expect(await screen.findByText('1 is already in the gallery')).toBeTruthy();
    fireEvent.click(screen.getByText('Upload 2 files'));
    await waitFor(() => expect(onUploadComplete).toHaveBeenCalledWith(true));
    expect(sentNames().sort()).toEqual(['b.jpg', 'c.jpg']);
  });

  it('asks about a different file with a known name', async () => {
    choose('d.jpg');
    const choice = await screen.findByLabelText(/has the name of a photo/);
    expect(screen.getByText('Nothing to upload').closest('button')!.disabled).toBe(true);
    fireEvent.change(choice, { target: { value: 'replace' } });
    fireEvent.click(screen.getByText('Upload 1 file'));
    await waitFor(() => expect(onUploadComplete).toHaveBeenCalled());
    const form = post.mock.calls.find(([url]) => url.endsWith('/upload'))![1] as FormData;
    expect(form.get('on_conflict')).toBe('replace');
  });

  it('sends both photos when two folders hold the same name', async () => {
    const twins = [photo('c.jpg'), new File(['other camera'], 'c.jpg', { type: 'image/jpeg', lastModified: 2 })];
    fireEvent.change(screen.getByTestId('upload-folder'), { target: { files: twins } });
    fireEvent.click(await screen.findByText('Upload 2 files'));
    await waitFor(() => expect(onUploadComplete).toHaveBeenCalledWith(true));
    const forms = post.mock.calls.filter(([url]) => url.endsWith('/upload')).map(([, form]) => form as FormData);
    expect(forms.flatMap((f) => f.getAll('photos'))).toHaveLength(2);
    expect(forms.every((f) => f.get('on_conflict') === 'add')).toBe(true);
  });

  it('keeps a failed file selected, with the reason', async () => {
    refuse = ['c.jpg'];
    choose('b.jpg', 'c.jpg');
    fireEvent.click(await screen.findByText('Upload 2 files'));
    expect(await screen.findByText('c.jpg: Invalid image file')).toBeTruthy();
    expect(onUploadComplete).toHaveBeenCalledWith(false);
    expect(await screen.findByText('Try 1 file again')).toBeTruthy();
  });

  describe('at home, next to the server', () => {
    const upload = async () => {
      ticket = { url: 'https://home.example:8448', ticket: 'T' };
      choose('b.jpg', 'c.jpg');
      fireEvent.click(await screen.findByText('Upload 2 files'));
      await waitFor(() => expect(onUploadComplete).toHaveBeenCalledWith(true), { timeout: 5000 });
    };

    it('sends photos straight to the private address, with the ticket', async () => {
      directPost.mockResolvedValue({ data: { skipped: [], errors: [] } });
      await upload();
      expect(directPost.mock.calls[0][0]).toBe('https://home.example:8448/api/admin/events/7/upload');
      expect(directPost.mock.calls[0][2]).toMatchObject({ headers: { Authorization: 'Bearer T' }, withCredentials: false });
      expect(sentNames()).toEqual([]);
    });

    it.each([['the connection ends', {}], ['the ticket ran out', { response: { status: 401 } }]])(
      'carries on over the internet when %s', async (_why, error) => {
        directPost.mockRejectedValue(error);
        await upload();
        expect(sentNames().sort()).toEqual(['b.jpg', 'c.jpg']);
      }
    );

    it('uses the internet when the private address does not answer', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unreachable'); }));
      await upload();
      expect(directPost).not.toHaveBeenCalled();
      expect(sentNames()).toHaveLength(2);
    });
  });
});
