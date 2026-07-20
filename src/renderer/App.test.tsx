// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlbumBackupApi, MediaItem, RepositoryStatus } from '../shared/types';
import { App } from './App';

afterEach(() => { vi.restoreAllMocks(); });

describe('照片库打开行为', () => {
  it('单击缩略图直接调用系统默认应用，不创建内置预览', async () => {
    const repository: RepositoryStatus = { available: true, path: 'C:\\BackupRepository', layout: 'flat', error: null, recoveryOperationId: null };
    const media: MediaItem = { id: 7, originalName: '竖屏照片.jpg', relativePath: 'Media/竖屏照片.jpg', mediaType: 'image', extension: '.jpg', size: 42, capturedAt: '2024-01-01T00:00:00Z', devices: [], missing: false, thumbnailUrl: 'album-media://media/7/thumbnail' };
    const openExternal = vi.fn(async () => undefined);
    const api = {
      repository: {
        status: vi.fn(async () => repository), chooseExisting: vi.fn(), create: vi.fn(), migrationStatus: vi.fn(async () => null), startMigration: vi.fn(), pauseMigration: vi.fn(), resumeMigration: vi.fn(), abandonMigration: vi.fn(), resolveMigratedSource: vi.fn(), onMigrationProgress: vi.fn(() => () => undefined),
      },
      devices: { list: vi.fn(async () => []), folders: vi.fn(async () => []) },
      backup: { start: vi.fn(), cancel: vi.fn(), onProgress: vi.fn(() => () => undefined) },
      media: { query: vi.fn(async () => [media]), count: vi.fn(async () => 1), devices: vi.fn(async () => []), openExternal },
      layout: { convert: vi.fn(), recover: vi.fn() }, health: { scan: vi.fn(), repair: vi.fn() }, settings: {},
    } as unknown as AlbumBackupApi;
    Object.defineProperty(window, 'albumBackup', { value: api, configurable: true });
    const view = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '照片库' }));
    const card = await screen.findByRole('button', { name: '使用系统默认应用打开 竖屏照片.jpg' });
    fireEvent.click(card); await waitFor(() => expect(openExternal).toHaveBeenCalledWith(7));
    expect(view.container.querySelector('.preview-card')).not.toBeInTheDocument();
    expect(view.container.querySelector(`img[src="${media.thumbnailUrl}"]`)).toBeInTheDocument();
  });
});
