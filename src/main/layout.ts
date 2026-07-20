import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Layout } from '../shared/types.js';
import type { LayoutSnapshotItem, StoredMedia } from './database.js';
import { RepositoryService } from './repository.js';
import { appendHashToName, fromRepositoryPath, pathExists, resolveInside, sanitizeFileName, setReadonly, toRepositoryPath } from './utils.js';

export class LayoutService {
  private busy = false;
  constructor(private readonly repository: RepositoryService) {}
  get isBusy(): boolean { return this.busy; }

  async convert(target: Layout): Promise<void> {
    await this.repository.revalidate();
    if (this.busy) throw new Error('已有布局操作正在执行');
    if (this.repository.layout === target) return;
    if (this.repository.db.pendingLayoutOperation()) throw new Error('存在未恢复的布局转换，请先继续或回滚');
    this.busy = true;
    try {
      await this.repository.backupDatabase();
      const snapshot = await this.buildSnapshot(target);
      const operationId = this.repository.db.createLayoutOperation(this.repository.layout, target, snapshot);
      try {
        await this.normalize(snapshot, true);
        await this.repository.updateLayout(target);
        this.repository.db.finishLayoutOperation(operationId, 'completed');
      } catch (error) {
        this.repository.db.finishLayoutOperation(operationId, 'failed');
        throw error;
      }
    } finally { this.busy = false; }
  }

  async recover(action: 'resume' | 'rollback'): Promise<void> {
    const operation = this.repository.db.pendingLayoutOperation();
    if (!operation) return;
    if (this.busy) throw new Error('布局恢复正在执行');
    this.busy = true;
    try {
      if (action === 'resume') {
        await this.normalize(operation.snapshot, true);
        await this.repository.updateLayout(operation.target);
        this.repository.db.finishLayoutOperation(operation.id, 'completed');
      } else {
        await this.normalize(operation.snapshot, false);
        await this.repository.updateLayout(operation.source);
        this.repository.db.finishLayoutOperation(operation.id, 'rolled_back');
      }
    } catch (error) {
      this.repository.db.finishLayoutOperation(operation.id, 'failed');
      throw error;
    } finally { this.busy = false; }
  }

  private async buildSnapshot(target: Layout): Promise<LayoutSnapshotItem[]> {
    const used = new Set<string>();
    const result: LayoutSnapshotItem[] = [];
    for (const media of this.repository.db.allMedia()) {
      const originalPaths = this.repository.db.pathsForMedia(media.id).map((item) => ({ deviceId: item.deviceId, relativePath: item.relativePath }));
      const targetPaths: LayoutSnapshotItem['targetPaths'] = [];
      if (target === 'flat') {
        targetPaths.push({ deviceId: null, relativePath: this.allocate('Media', media, used) });
      } else {
        const devices = this.repository.db.listDeviceRowsForMedia(media.id);
        for (const device of devices) targetPaths.push({ deviceId: device.id, relativePath: this.allocate(path.join('Devices', device.folderName), media, used) });
      }
      result.push({ mediaId: media.id, originalPaths, targetPaths });
    }
    return result;
  }

  private allocate(folder: string, media: StoredMedia, used: Set<string>): string {
    let name = sanitizeFileName(media.originalName);
    let candidate = toRepositoryPath(path.join(folder, name));
    let length = 8;
    while (used.has(candidate.toLocaleLowerCase('en-US')) || (this.repository.db.pathOwner(candidate) ?? media.id) !== media.id) {
      name = appendHashToName(sanitizeFileName(media.originalName), media.sha256, length);
      candidate = toRepositoryPath(path.join(folder, name)); length = Math.min(64, length + 4);
    }
    used.add(candidate.toLocaleLowerCase('en-US'));
    return candidate;
  }

  /** 将每个媒体归一化到目标路径集合。先建新链接再删旧链接，保证始终至少有一份数据。 */
  private async normalize(snapshot: LayoutSnapshotItem[], forward: boolean): Promise<void> {
    for (const item of snapshot) {
      const desired = forward ? item.targetPaths : item.originalPaths;
      const known = [...item.originalPaths, ...item.targetPaths, ...this.repository.db.pathsForMedia(item.mediaId).map((p) => ({ deviceId: p.deviceId, relativePath: p.relativePath }))];
      let source: string | null = null;
      for (const candidate of known) {
        const absolute = resolveInside(this.repository.path, fromRepositoryPath(candidate.relativePath));
        if (await pathExists(absolute)) { source = absolute; break; }
      }
      if (!source) throw new Error(`媒体 ${item.mediaId} 的所有实体路径均已丢失，无法转换布局`);
      for (const destination of desired) {
        const absolute = resolveInside(this.repository.path, fromRepositoryPath(destination.relativePath));
        if (!(await pathExists(absolute))) {
          await fs.mkdir(path.dirname(absolute), { recursive: true });
          await fs.link(source, absolute);
        }
      }
      const desiredSet = new Set(desired.map((entry) => entry.relativePath.toLocaleLowerCase('en-US')));
      for (const old of known) {
        if (desiredSet.has(old.relativePath.toLocaleLowerCase('en-US'))) continue;
        const absolute = resolveInside(this.repository.path, fromRepositoryPath(old.relativePath));
        if (await pathExists(absolute)) {
          await setReadonly(absolute, false).catch(() => undefined);
          await fs.unlink(absolute);
        }
      }
      for (const destination of desired) await setReadonly(resolveInside(this.repository.path, fromRepositoryPath(destination.relativePath)), true);
      this.repository.db.replacePaths(item.mediaId, desired);
    }
  }
}
