import { afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MigrationService, type FileTimeEntry } from './migration.js';
import { RepositoryService } from './repository.js';
import { sha256File } from './utils.js';

const execFileAsync = promisify(execFile);
const temporary: string[] = [];
afterEach(async () => { for (const item of temporary.splice(0)) await fs.rm(item, { recursive: true, force: true, maxRetries: 3 }); });

async function setWindowsTimes(entries: FileTimeEntry[]): Promise<void> {
  const script = `$items=ConvertFrom-Json $env:ALBUM_TIME_ITEMS; foreach($item in $items){ $target=Get-Item -LiteralPath ([string]$item.path) -Force; $target.CreationTimeUtc=[DateTime]::Parse([string]$item.createdAt).ToUniversalTime(); $target.LastWriteTimeUtc=[DateTime]::Parse([string]$item.modifiedAt).ToUniversalTime() }`;
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, env: { ...process.env, ALBUM_TIME_ITEMS: JSON.stringify(entries) } });
}

async function waitForPhase(service: MigrationService, phase: string, timeout = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const status = service.status();
    if (status?.phase === phase) return status;
    if (status?.phase === 'failed') throw new Error(status.message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待迁移状态超时：${phase}`);
}

async function createSource(root: string) {
  const sourceParent = path.join(root, 'source'); const settings = path.join(root, 'settings');
  await fs.mkdir(sourceParent, { recursive: true }); await fs.mkdir(settings, { recursive: true });
  const repository = new RepositoryService(settings); await repository.create(sourceParent, 'by-device');
  const first = repository.db.upsertDevice({ id: 'a', stableId: 'a', shortId: 'aaaa1111', name: '设备甲', manufacturer: '', model: '', transport: 'PTP', transportDetail: '' }, '设备甲_aaaa1111');
  const second = repository.db.upsertDevice({ id: 'b', stableId: 'b', shortId: 'bbbb2222', name: '设备乙', manufacturer: '', model: '', transport: 'MTP', transportDetail: '' }, '设备乙_bbbb2222');
  const content = Buffer.from('same-photo-content'); const media = repository.db.insertMedia({ sha256: await import('node:crypto').then(({ createHash }) => createHash('sha256').update(content).digest('hex')), size: content.length, originalName: '照片.jpg', extension: '.jpg', mediaType: 'image', capturedAt: '2022-03-04T05:06:07Z' });
  const firstRelative = 'Devices/设备甲_aaaa1111/照片.jpg'; const secondRelative = 'Devices/设备乙_bbbb2222/照片.jpg';
  const firstPath = path.join(repository.path, ...firstRelative.split('/')); const secondPath = path.join(repository.path, ...secondRelative.split('/'));
  await fs.mkdir(path.dirname(firstPath), { recursive: true }); await fs.mkdir(path.dirname(secondPath), { recursive: true });
  await fs.writeFile(firstPath, content); await fs.link(firstPath, secondPath);
  const date = '2020-01-02T03:04:05.123Z'; await setWindowsTimes([{ path: firstPath, createdAt: date, modifiedAt: date, directory: false }]);
  repository.db.addSource(first.id, media.id, 'p1', 'DCIM/照片.jpg', content.length, date, date, date); repository.db.addSource(second.id, media.id, 'p2', 'DCIM/照片.jpg', content.length, date, date, date);
  repository.db.addPath(media.id, first.id, firstRelative); repository.db.addPath(media.id, second.id, secondRelative);
  await fs.writeFile(path.join(repository.path, '说明.txt'), 'unknown but preserved');
  await fs.writeFile(path.join(repository.path, '.album-backup', 'thumbnails', 'old-cache.jpg'), 'cache');
  return { repository, settings, firstPath, firstRelative, secondRelative };
}

describe('仓库迁移', () => {
  it('保留内容、日期和硬链接，跳过缩略图缓存并切换仓库', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'album-migration-')); temporary.push(root);
    const { repository, settings, firstPath, firstRelative, secondRelative } = await createSource(root);
    const sourceRoot = repository.path; const sourceDate = await fs.stat(firstPath); const targetParent = path.join(root, 'target'); await fs.mkdir(targetParent);
    const state = path.join(settings, 'migration-state.json'); const service = new MigrationService(repository, state, setWindowsTimes, () => undefined);
    const started = await service.start(targetParent); expect(started.phase).toBe('inventorying');
    const completed = await waitForPhase(service, 'awaiting-source-decision'); expect(completed.targetPath).toBe(repository.path);
    const firstTarget = path.join(repository.path, ...firstRelative.split('/')); const secondTarget = path.join(repository.path, ...secondRelative.split('/'));
    const [firstStat, secondStat] = await Promise.all([fs.stat(firstTarget, { bigint: true }), fs.stat(secondTarget, { bigint: true })]);
    expect(firstStat.ino).toBe(secondStat.ino); expect(await sha256File(firstTarget)).toBe(await sha256File(firstPath));
    expect(Math.abs(Number(firstStat.birthtimeMs) - sourceDate.birthtimeMs)).toBeLessThanOrEqual(2);
    expect(Math.abs(Number(firstStat.mtimeMs) - sourceDate.mtimeMs)).toBeLessThanOrEqual(2);
    expect(await fs.readFile(path.join(repository.path, '说明.txt'), 'utf8')).toBe('unknown but preserved');
    expect(await fs.readdir(path.join(repository.path, '.album-backup', 'thumbnails'))).toEqual([]);
    await service.resolveSource(completed.operationId, 'keep'); expect(service.status()).toBeNull(); expect(await fs.stat(sourceRoot)).toBeTruthy();
    repository.close();
  }, 60_000);

  it('暂停后可由新服务实例读取日志并继续', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'album-migration-resume-')); temporary.push(root);
    const { repository, settings } = await createSource(root); const targetParent = path.join(root, 'target'); await fs.mkdir(targetParent);
    for (let index = 0; index < 100; index += 1) await fs.writeFile(path.join(repository.path, `extra-${index}.bin`), Buffer.alloc(4096, index));
    const state = path.join(settings, 'migration-state.json'); let pauseRequested = false; let first!: MigrationService;
    first = new MigrationService(repository, state, setWindowsTimes, (progress) => {
      if (!pauseRequested && progress?.phase === 'copying' && progress.completedFiles >= 5) { pauseRequested = true; void first.pause(progress.operationId); }
    });
    const started = await first.start(targetParent); const paused = await waitForPhase(first, 'paused');
    expect(paused.completedFiles).toBeGreaterThanOrEqual(5); expect(paused.completedFiles).toBeLessThan(paused.totalFiles);
    const resumedService = new MigrationService(repository, state, setWindowsTimes, () => undefined); expect((await resumedService.initialize())?.phase).toBe('paused');
    await resumedService.resume(started.operationId); const completed = await waitForPhase(resumedService, 'awaiting-source-decision', 60_000);
    expect(completed.completedFiles).toBe(completed.totalFiles); await resumedService.resolveSource(completed.operationId, 'keep'); repository.close();
  }, 90_000);

  it('拒绝覆盖现有仓库，并可在切换后安全删除原仓库', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'album-migration-delete-')); temporary.push(root);
    const { repository, settings } = await createSource(root); const sourceRoot = repository.path; const targetParent = path.join(root, 'target'); await fs.mkdir(path.join(targetParent, 'BackupRepository'), { recursive: true });
    const state = path.join(settings, 'migration-state.json'); const service = new MigrationService(repository, state, setWindowsTimes, () => undefined);
    await expect(service.start(targetParent)).rejects.toThrow('已存在 BackupRepository');
    await fs.rm(path.join(targetParent, 'BackupRepository'), { recursive: true, force: true });
    const started = await service.start(targetParent); const completed = await waitForPhase(service, 'awaiting-source-decision');
    expect(completed.operationId).toBe(started.operationId); await service.resolveSource(completed.operationId, 'delete');
    await expect(fs.access(sourceRoot)).rejects.toThrow(); expect(repository.path).toBe(path.join(targetParent, 'BackupRepository')); repository.close();
  }, 60_000);
});
