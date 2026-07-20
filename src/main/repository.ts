import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Layout, RepositoryStatus } from '../shared/types.js';
import { RepositoryDatabase } from './database.js';
import { atomicWriteJson, pathExists } from './utils.js';

const execFileAsync = promisify(execFile);
const REPOSITORY_NAME = 'BackupRepository';
const FORMAT_VERSION = 1;

interface Manifest { magic: 'LOCAL_ALBUM_BACKUP'; version: number; repositoryId: string; createdAt: string; layout: Layout }
interface Settings { repositoryPath: string | null }

export class RepositoryService {
  private root: string | null = null;
  private manifest: Manifest | null = null;
  private database: RepositoryDatabase | null = null;
  private readonly settingsFile: string;

  constructor(appDataPath: string) { this.settingsFile = path.join(appDataPath, 'settings.json'); }

  get path(): string { if (!this.root) throw new Error('尚未打开备份仓库'); return this.root; }
  get layout(): Layout { if (!this.manifest) throw new Error('尚未打开备份仓库'); return this.manifest.layout; }
  get repositoryId(): string { if (!this.manifest) throw new Error('尚未打开备份仓库'); return this.manifest.repositoryId; }
  get db(): RepositoryDatabase { if (!this.database) throw new Error('尚未打开备份仓库'); return this.database; }

  async initialize(): Promise<RepositoryStatus> {
    const settings = await this.readSettings();
    if (!settings.repositoryPath) return this.emptyStatus(null);
    try { return await this.open(settings.repositoryPath); }
    catch (error) { this.close(); return this.emptyStatus(error instanceof Error ? error.message : String(error)); }
  }

  async create(parent: string, layout: Layout): Promise<RepositoryStatus> {
    await this.validateLocalPath(parent);
    const root = path.join(parent, REPOSITORY_NAME);
    if (await pathExists(root)) {
      const manifestPath = path.join(root, '.album-backup', 'manifest.json');
      if (await pathExists(manifestPath)) throw new Error('该位置已存在备份仓库，请使用“选择现有仓库”打开');
      throw new Error('所选目录下已存在普通 BackupRepository 文件夹，为保护数据不会覆盖');
    }
    try {
      await fs.mkdir(path.join(root, '.album-backup', 'staging'), { recursive: true });
      await fs.mkdir(path.join(root, '.album-backup', 'thumbnails'), { recursive: true });
      await fs.mkdir(path.join(root, '.album-backup', 'backups'), { recursive: true });
      await fs.mkdir(path.join(root, layout === 'flat' ? 'Media' : 'Devices'), { recursive: true });
      await this.testHardLinkSupport(root);
      const manifest: Manifest = { magic: 'LOCAL_ALBUM_BACKUP', version: FORMAT_VERSION, repositoryId: randomUUID(), createdAt: new Date().toISOString(), layout };
      await atomicWriteJson(path.join(root, '.album-backup', 'manifest.json'), manifest);
      try { await execFileAsync('attrib.exe', ['+H', path.join(root, '.album-backup')], { windowsHide: true }); } catch { /* 隐藏属性失败不影响数据安全 */ }
      return this.open(root);
    } catch (error) {
      // root 是本次调用刚创建的固定子目录，失败时清理以免留下无法再次创建的半成品。
      await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      throw error;
    }
  }

  async open(root: string): Promise<RepositoryStatus> {
    await this.validateLocalPath(root);
    const manifestPath = path.join(root, '.album-backup', 'manifest.json');
    const parsed = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Partial<Manifest>;
    if (parsed.magic !== 'LOCAL_ALBUM_BACKUP' || parsed.version !== FORMAT_VERSION || !parsed.repositoryId || (parsed.layout !== 'flat' && parsed.layout !== 'by-device')) {
      throw new Error('所选文件夹不是有效或兼容的备份仓库');
    }
    await this.testHardLinkSupport(root);
    this.close();
    const database = new RepositoryDatabase(path.join(root, '.album-backup', 'catalog.sqlite'));
    const integrity = database.integrityCheck();
    if (integrity !== 'ok') { database.close(); throw new Error(`仓库数据库完整性检查失败：${integrity}`); }
    this.root = path.resolve(root);
    this.manifest = parsed as Manifest;
    this.database = database;
    await atomicWriteJson(this.settingsFile, { repositoryPath: this.root } satisfies Settings);
    const pending = database.pendingLayoutOperation();
    return { available: true, path: this.root, layout: this.manifest.layout, error: null, recoveryOperationId: pending?.id ?? null };
  }

  async revalidate(): Promise<void> {
    if (!this.root) throw new Error('尚未选择备份仓库');
    if (!(await pathExists(path.join(this.root, '.album-backup', 'manifest.json')))) {
      this.close(); throw new Error('备份仓库已不存在，请重新选择或创建');
    }
  }

  async updateLayout(layout: Layout): Promise<void> {
    if (!this.manifest || !this.root) throw new Error('尚未打开仓库');
    this.manifest.layout = layout;
    await atomicWriteJson(path.join(this.root, '.album-backup', 'manifest.json'), this.manifest);
  }

  async backupDatabase(): Promise<void> {
    if (!this.root || !this.database) return;
    this.database.db.exec('PRAGMA wal_checkpoint(FULL)');
    const backupDir = path.join(this.root, '.album-backup', 'backups');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(backupDir, `catalog-${stamp}.sqlite`);
    this.database.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    const files = (await fs.readdir(backupDir)).filter((name) => /^catalog-.*\.sqlite$/.test(name)).sort().reverse();
    for (const old of files.slice(3)) await fs.unlink(path.join(backupDir, old));
  }

  checkpoint(): void { this.db.checkpoint(); }

  close(): void {
    try { this.database?.close(); } catch { /* 关闭阶段忽略重复关闭 */ }
    this.database = null; this.root = null; this.manifest = null;
  }

  status(error: string | null = null): RepositoryStatus {
    if (!this.root || !this.manifest || !this.database) return this.emptyStatus(error);
    return { available: true, path: this.root, layout: this.manifest.layout, error, recoveryOperationId: this.database.pendingLayoutOperation()?.id ?? null };
  }

  private emptyStatus(error: string | null): RepositoryStatus { return { available: false, path: null, layout: null, error, recoveryOperationId: null }; }

  private async readSettings(): Promise<Settings> {
    try { return JSON.parse(await fs.readFile(this.settingsFile, 'utf8')) as Settings; } catch { return { repositoryPath: null }; }
  }

  async validateLocalPath(target: string): Promise<void> {
    if (!path.isAbsolute(target)) throw new Error('仓库路径必须是绝对路径');
    if (target.startsWith('\\\\')) throw new Error('为保证数据库可靠性，不支持网络共享路径');
    const root = path.parse(path.resolve(target)).root.toLocaleLowerCase('en-US');
    if (root.startsWith('\\\\')) throw new Error('为保证数据库可靠性，不支持网络驱动器');
    if (/^[a-z]:\\$/i.test(root)) {
      const environment = { ...process.env, ALBUM_BACKUP_DRIVE_ROOT: root };
      const command = '[int]([System.IO.DriveInfo]::new($env:ALBUM_BACKUP_DRIVE_ROOT).DriveType)';
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, env: environment });
      if (stdout.trim() === '4') throw new Error('为保证 SQLite 和断线恢复可靠性，不支持映射网络驱动器');
    }
  }

  async testHardLinkSupport(root: string): Promise<void> {
    const testDir = path.join(root, '.album-backup');
    await fs.mkdir(testDir, { recursive: true });
    const source = path.join(testDir, `.hardlink-${randomUUID()}.tmp`);
    const link = `${source}.link`;
    try {
      await fs.writeFile(source, 'hardlink-test', { flag: 'wx' });
      await fs.link(source, link);
      const [a, b] = await Promise.all([fs.stat(source, { bigint: true }), fs.stat(link, { bigint: true })]);
      if (a.ino !== b.ino) throw new Error('硬链接文件标识不一致');
    } catch (error) {
      throw new Error(`所选位置不支持可靠硬链接：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await fs.rm(link, { force: true }).catch(() => undefined);
      await fs.rm(source, { force: true }).catch(() => undefined);
    }
  }
}
