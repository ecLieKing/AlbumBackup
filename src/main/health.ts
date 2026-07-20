import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { HealthIssue } from '../shared/types.js';
import { RepositoryService } from './repository.js';
import { fromRepositoryPath, pathExists, resolveInside, setReadonly, sha256File, toRepositoryPath } from './utils.js';

interface StoredIssue extends HealthIssue { mediaId?: number }

export class HealthService {
  private issues = new Map<string, StoredIssue>();
  private busy = false;
  get isBusy(): boolean { return this.busy; }
  constructor(private readonly repository: RepositoryService) {}

  async scan(full: boolean): Promise<HealthIssue[]> {
    if (this.busy) throw new Error('仓库健康任务正在执行');
    this.busy = true;
    try {
    await this.repository.revalidate();
    this.issues.clear();
    const known = new Set<string>();
    for (const media of this.repository.db.allMedia()) {
      const paths = this.repository.db.pathsForMedia(media.id);
      const stats: Array<{ relative: string; ino: bigint }> = [];
      for (const entry of paths) {
        known.add(entry.relativePath.toLocaleLowerCase('en-US'));
        const absolute = resolveInside(this.repository.path, fromRepositoryPath(entry.relativePath));
        if (!(await pathExists(absolute))) {
          this.add({ id: `missing:${entry.id}`, kind: 'missing', relativePath: entry.relativePath, message: '仓库记录存在但文件已丢失', repairable: paths.length > 1, mediaId: media.id });
          continue;
        }
        const stat = await fs.stat(absolute, { bigint: true }); stats.push({ relative: entry.relativePath, ino: stat.ino });
        if (full) {
          const hash = await sha256File(absolute);
          if (hash !== media.sha256 || Number(stat.size) !== media.size) this.add({ id: `modified:${entry.id}`, kind: 'modified', relativePath: entry.relativePath, message: '文件内容或大小已被外部修改', repairable: paths.length > 1, mediaId: media.id });
        }
      }
      if (stats.length > 1 && new Set(stats.map((item) => item.ino.toString())).size > 1) {
        for (const item of stats.slice(1)) this.add({ id: `link:${media.id}:${item.relative}`, kind: 'link', relativePath: item.relative, message: '重复内容已不再共享同一硬链接实体', repairable: true, mediaId: media.id });
      }
    }
    for (const root of ['Media', 'Devices']) {
      const absolute = path.join(this.repository.path, root);
      if (await pathExists(absolute)) await this.findUnknown(absolute, known);
    }
    return [...this.issues.values()].map(({ mediaId: _mediaId, ...issue }) => issue);
    } finally { this.busy = false; }
  }

  async repair(issueId: string): Promise<void> {
    if (this.busy) throw new Error('仓库健康任务正在执行');
    this.busy = true;
    try {
    const issue = this.issues.get(issueId);
    if (!issue || !issue.repairable || issue.mediaId === undefined) throw new Error('该问题不能自动修复');
    const paths = this.repository.db.pathsForMedia(issue.mediaId);
    let source: string | null = null;
    for (const entry of paths) {
      if (entry.relativePath === issue.relativePath) continue;
      const candidate = resolveInside(this.repository.path, fromRepositoryPath(entry.relativePath));
      if (await pathExists(candidate)) { source = candidate; break; }
    }
    if (!source) throw new Error('找不到可用于修复的完整硬链接');
    const destination = resolveInside(this.repository.path, fromRepositoryPath(issue.relativePath));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    if (await pathExists(destination)) { await setReadonly(destination, false).catch(() => undefined); await fs.unlink(destination); }
    await fs.link(source, destination); await setReadonly(destination, true);
    this.issues.delete(issueId);
    } finally { this.busy = false; }
  }

  private add(issue: StoredIssue): void { this.issues.set(issue.id, issue); }

  private async findUnknown(directory: string, known: Set<string>): Promise<void> {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) { this.add({ id: `unknown:${absolute}`, kind: 'unknown', relativePath: path.relative(this.repository.path, absolute), message: '仓库中存在不受信任的链接', repairable: false }); continue; }
      if (entry.isDirectory()) { await this.findUnknown(absolute, known); continue; }
      const relative = toRepositoryPath(path.relative(this.repository.path, absolute));
      if (!known.has(relative.toLocaleLowerCase('en-US'))) this.add({ id: `unknown:${relative}`, kind: 'unknown', relativePath: relative, message: '发现未登记的外部文件，请移出仓库或重新导入', repairable: false });
    }
  }
}
