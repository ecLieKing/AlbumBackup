import { describe, expect, it, vi } from 'vitest';
import type { BackupProgress } from '../shared/types.js';
import { BackupService } from './backup.js';
import type { LayoutService } from './layout.js';
import type { RepositoryService } from './repository.js';
import type { WpdClient } from './wpd-client.js';

describe('备份取消反馈', () => {
  it('立即发布取消状态，驱动较慢时只更新提示而不重启 WPD 进程', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(async () => ({ accepted: true, phase: 'transferring' as const }));
    const emitted: BackupProgress[] = [];
    const service = new BackupService({} as RepositoryService, { cancel } as unknown as WpdClient, {} as LayoutService, (progress) => emitted.push(progress));
    const progress: BackupProgress = { taskId: 'task-1', status: 'running', currentFile: 'IMG.jpg', completedFiles: 2, totalFiles: 10, copiedBytes: 20, totalBytes: 100, skippedFiles: 0, failedFiles: 0, message: '备份中' };
    (service as unknown as { active: { id: string; controller: AbortController; progress: BackupProgress } | null }).active = { id: 'task-1', controller: new AbortController(), progress };
    const operation = service.cancel('task-1');
    expect(emitted[0]?.status).toBe('cancelling');
    expect(emitted[0]?.message).toContain('释放手机连接');
    await operation; await vi.advanceTimersByTimeAsync(5_000);
    expect(cancel).toHaveBeenCalledWith('task-1');
    expect(emitted.at(-1)?.message).toContain('保持 USB 连接');
    vi.useRealTimers();
  });
});
