import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { BackupProgress, MediaObject, PortableDevice } from '../shared/types.js';
import { RepositoryService } from './repository.js';
import { WpdClient } from './wpd-client.js';
import { LayoutService } from './layout.js';
import { appendHashToName, extensionForName, fromRepositoryPath, pathExists, resolveInside, sanitizeFileName, sanitizeFolderName, setReadonly, sha256File, toRepositoryPath } from './utils.js';

interface ActiveTask { id: string; controller: AbortController; progress: BackupProgress }

export class BackupService {
  private active: ActiveTask | null = null;
  get isBusy(): boolean { return this.active !== null; }
  constructor(
    private readonly repository: RepositoryService,
    private readonly wpd: WpdClient,
    private readonly layout: LayoutService,
    private readonly emitProgress: (progress: BackupProgress) => void,
  ) {}

  async start(deviceId: string, folderIds: string[]): Promise<{ taskId: string }> {
    if (this.active) throw new Error('已有备份任务正在运行');
    if (this.layout.isBusy || this.repository.db.pendingLayoutOperation()) throw new Error('布局转换或恢复期间不能备份');
    if (!folderIds.length) throw new Error('请至少选择一个备份文件夹');
    await this.repository.revalidate();
    const devices = await this.wpd.listDevices();
    const device = devices.find((item) => item.id === deviceId);
    if (!device) throw new Error('所选手机已断开连接');
    const deviceRow = this.repository.db.upsertDevice(device, sanitizeFolderName(device.name, device.shortId));
    const taskId = randomUUID();
    const progress: BackupProgress = { taskId, status: 'pending', currentFile: '', completedFiles: 0, totalFiles: 0, copiedBytes: 0, totalBytes: 0, skippedFiles: 0, failedFiles: 0, message: '正在扫描媒体文件…' };
    this.active = { id: taskId, controller: new AbortController(), progress };
    this.repository.db.createBackupRun(taskId, deviceRow.id);
    void this.run(this.active, device, deviceRow.id, folderIds);
    return { taskId };
  }

  async cancel(taskId: string): Promise<void> {
    const task = this.active;
    if (!task || task.id !== taskId || task.controller.signal.aborted) return;
    task.progress.status = 'cancelling';
    task.progress.message = '正在取消备份并释放手机连接…';
    task.progress.currentFile = '';
    this.emitProgress({ ...task.progress });
    task.controller.abort();
    await this.wpd.cancel(taskId).catch(() => undefined);
    // 不再终止辅助进程，避免安卓驱动把手机从资源管理器注销。
    // 极少数驱动取消较慢时只更新提示，原生层会持续通过 WPD Cancel() 正常收尾。
    const reminder = setTimeout(() => {
      if (this.active?.id !== taskId || this.active.progress.status !== 'cancelling') return;
      this.active.progress.message = '手机驱动正在结束当前读取，请保持 USB 连接…';
      this.emitProgress({ ...this.active.progress });
    }, 5_000);
    reminder.unref();
  }

  private async run(task: ActiveTask, device: PortableDevice, databaseDeviceId: number, folderIds: string[]): Promise<void> {
    const update = (patch: Partial<BackupProgress>) => { Object.assign(task.progress, patch); this.emitProgress({ ...task.progress }); };
    try {
      update({ status: 'running', message: '正在枚举所选文件夹…' });
      const objects = await this.wpd.enumerateMedia(device.id, folderIds, task.id);
      update({ totalFiles: objects.length, totalBytes: objects.reduce((sum, item) => sum + Math.max(0, item.size), 0), message: objects.length ? '开始备份' : '所选目录中没有支持的媒体文件' });
      for (const object of objects) {
        if (task.controller.signal.aborted) throw new DOMException('操作已取消', 'AbortError');
        update({ currentFile: object.name, message: `正在处理 ${object.name}` });
        try {
          const known = this.repository.db.findKnownSource(databaseDeviceId, object.persistentId, object.relativePath, object.size, object.modifiedAt);
          if (known !== null && await this.hasExistingPath(known)) {
            update({ completedFiles: task.progress.completedFiles + 1, skippedFiles: task.progress.skippedFiles + 1, copiedBytes: task.progress.copiedBytes + Math.max(0, object.size) });
            continue;
          }
          await this.importObject(task, device, databaseDeviceId, object);
          update({ completedFiles: task.progress.completedFiles + 1, copiedBytes: task.progress.copiedBytes + Math.max(0, object.size) });
        } catch (error) {
          if (task.controller.signal.aborted) throw error;
          update({ completedFiles: task.progress.completedFiles + 1, failedFiles: task.progress.failedFiles + 1, message: `${object.name} 失败：${error instanceof Error ? error.message : String(error)}` });
        }
      }
      await this.repository.backupDatabase();
      const message = task.progress.failedFiles ? `备份完成，${task.progress.failedFiles} 个文件失败` : '备份完成，所有文件均已安全校验';
      update({ status: 'completed', currentFile: '', message });
      this.repository.db.finishBackupRun(task.id, 'completed', message);
    } catch (error) {
      const cancelled = task.controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
      const message = cancelled ? '备份已取消，已完成文件不受影响' : `备份中止：${error instanceof Error ? error.message : String(error)}`;
      update({ status: cancelled ? 'cancelled' : 'failed', message });
      this.repository.db.finishBackupRun(task.id, cancelled ? 'cancelled' : 'failed', message);
    } finally {
      await this.cleanTaskStaging(task.id);
      if (this.active?.id === task.id) this.active = null;
    }
  }

  private async importObject(task: ActiveTask, device: PortableDevice, deviceId: number, object: MediaObject): Promise<void> {
    const staging = path.join(this.repository.path, '.album-backup', 'staging', `${task.id}-${randomUUID()}.partial`);
    try {
      const transfer = await this.wpd.transfer(device.id, object.objectId, staging, task.id);
      if (task.controller.signal.aborted) throw new DOMException('操作已取消', 'AbortError');
      const stat = await fs.stat(staging);
      if (transfer.bytesWritten !== stat.size || (object.size > 0 && object.size !== stat.size)) throw new Error('传输大小与手机报告不一致');
      const hash = await sha256File(staging, task.controller.signal);
      let media = this.repository.db.findMedia(hash, stat.size);
      if (media) {
        await fs.unlink(staging);
        this.repository.db.addSource(deviceId, media.id, object.persistentId, object.relativePath, object.size, object.capturedAt, object.createdAt, object.modifiedAt);
        if (this.repository.layout === 'by-device' && !this.repository.db.pathsForMedia(media.id).some((entry) => entry.deviceId === deviceId)) {
          const source = await this.firstExistingPath(media.id);
          const folder = this.repository.db.getDeviceByStableId(device.stableId)!.folderName;
          const relative = await this.allocatePath(path.join('Devices', folder), object.name, hash, media.id);
          const destination = resolveInside(this.repository.path, fromRepositoryPath(relative));
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.link(source, destination); await setReadonly(destination, true);
          this.repository.db.addPath(media.id, deviceId, relative);
        }
        return;
      }
      media = this.repository.db.insertMedia({ sha256: hash, size: stat.size, originalName: sanitizeFileName(object.name), extension: extensionForName(object.name), mediaType: object.mediaType, capturedAt: object.capturedAt ?? object.createdAt ?? object.modifiedAt });
      const folder = this.repository.layout === 'flat' ? 'Media' : path.join('Devices', this.repository.db.getDeviceByStableId(device.stableId)!.folderName);
      const relative = await this.allocatePath(folder, object.name, hash, media.id);
      const destination = resolveInside(this.repository.path, fromRepositoryPath(relative));
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.rename(staging, destination); await setReadonly(destination, true);
      this.repository.db.addSource(deviceId, media.id, object.persistentId, object.relativePath, object.size, object.capturedAt, object.createdAt, object.modifiedAt);
      this.repository.db.addPath(media.id, this.repository.layout === 'flat' ? null : deviceId, relative);
    } finally { await fs.rm(staging, { force: true }).catch(() => undefined); }
  }

  private async allocatePath(folder: string, originalName: string, hash: string, mediaId: number): Promise<string> {
    const safe = sanitizeFileName(originalName);
    let candidate = toRepositoryPath(path.join(folder, safe)); let length = 8;
    while ((this.repository.db.pathOwner(candidate) ?? mediaId) !== mediaId || await pathExists(resolveInside(this.repository.path, fromRepositoryPath(candidate)))) {
      if (this.repository.db.pathOwner(candidate) === mediaId) return candidate;
      candidate = toRepositoryPath(path.join(folder, appendHashToName(safe, hash, length))); length = Math.min(64, length + 4);
    }
    return candidate;
  }

  private async firstExistingPath(mediaId: number): Promise<string> {
    for (const entry of this.repository.db.pathsForMedia(mediaId)) {
      const absolute = resolveInside(this.repository.path, fromRepositoryPath(entry.relativePath));
      if (await pathExists(absolute)) return absolute;
    }
    throw new Error('重复内容的仓库实体已丢失');
  }

  private async hasExistingPath(mediaId: number): Promise<boolean> {
    try { await this.firstExistingPath(mediaId); return true; } catch { return false; }
  }

  private async cleanTaskStaging(taskId: string): Promise<void> {
    const directory = path.join(this.repository.path, '.album-backup', 'staging');
    const entries = await fs.readdir(directory).catch(() => []);
    for (const entry of entries) if (entry.startsWith(`${taskId}-`) && entry.endsWith('.partial')) await fs.rm(path.join(directory, entry), { force: true });
  }
}
