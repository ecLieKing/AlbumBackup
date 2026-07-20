import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { promisify } from 'node:util';
import type { MigrationProgress } from '../shared/types.js';
import type { RepositorySummary } from './database.js';
import { RepositoryDatabase } from './database.js';
import { RepositoryService } from './repository.js';
import { atomicWriteJson, pathExists, resolveInside, sha256File, toRepositoryPath } from './utils.js';

const execFileAsync = promisify(execFile);
const STATE_VERSION = 1;
const REPOSITORY_NAME = 'BackupRepository';
const RESERVED_WORK_DIRECTORY = '.album-backup/.migration-work';
const EXCLUDED_DIRECTORY_CONTENTS = new Set(['.album-backup/thumbnails', '.album-backup/staging', RESERVED_WORK_DIRECTORY]);
const EXCLUDED_FILES = new Set(['.album-backup/catalog.sqlite-wal', '.album-backup/catalog.sqlite-shm']);

interface InventoryFile {
  relativePath: string;
  size: number;
  createdAt: string;
  modifiedAt: string;
  modifiedMs: number;
  mode: number;
  groupKey: string;
  canonical: boolean;
}

interface InventoryDirectory {
  relativePath: string;
  createdAt: string;
  modifiedAt: string;
  mode: number;
}

interface CompletionEntry { relativePath: string; groupKey: string; sha256: string }

interface MigrationRecord {
  version: number;
  progress: MigrationProgress;
  sourceRepositoryId: string;
  sourceLayout: 'flat' | 'by-device';
  sourceSummary: RepositorySummary;
  targetParent: string;
  stagingPath: string;
  finalPath: string;
  files: InventoryFile[];
  directories: InventoryDirectory[];
}

export interface FileTimeEntry { path: string; createdAt: string; modifiedAt: string; directory: boolean }
export type FileTimeSetter = (entries: FileTimeEntry[]) => Promise<void>;

function asMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function normalize(value: string): string { return path.resolve(value).toLocaleLowerCase('en-US'); }
function isInside(root: string, candidate: string): boolean {
  const normalizedRoot = normalize(root); const normalizedCandidate = normalize(candidate);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`);
}

/** 负责仓库迁移、持久化续传和最终源仓库处理。渲染进程永远不能提供任意文件路径。 */
export class MigrationService {
  private record: MigrationRecord | null = null;
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;

  constructor(
    private readonly repository: RepositoryService,
    private readonly stateFile: string,
    private readonly setFileTimes: FileTimeSetter,
    private readonly emitProgress: (progress: MigrationProgress | null) => void,
  ) {}

  get isWriteLocked(): boolean {
    return this.record !== null && this.record.progress.phase !== 'awaiting-source-decision' && this.record.progress.phase !== 'completed';
  }

  async initialize(): Promise<MigrationProgress | null> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.stateFile, 'utf8')) as MigrationRecord;
      if (parsed.version !== STATE_VERSION || !parsed.progress?.operationId) throw new Error('迁移状态版本无效');
      if (path.basename(parsed.stagingPath) !== `.BackupRepository.migrating-${parsed.progress.operationId}` || normalize(path.dirname(parsed.stagingPath)) !== normalize(parsed.targetParent) || normalize(parsed.finalPath) !== normalize(path.join(parsed.targetParent, REPOSITORY_NAME))) throw new Error('迁移恢复路径验证失败');
      this.record = parsed;
      if (['inventorying', 'copying', 'verifying', 'switching'].includes(parsed.progress.phase)) {
        parsed.progress.phase = 'paused'; parsed.progress.message = '上次迁移意外中断，可以从已完成位置继续'; parsed.progress.error = null;
        await this.save();
      }
      return { ...parsed.progress };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('读取迁移恢复状态失败：', error);
      return null;
    }
  }

  status(): MigrationProgress | null { return this.record ? { ...this.record.progress } : null; }
  stop(): void { this.controller?.abort(); }

  async reopenSource(root: string) {
    const record = this.requireRecord();
    if (!this.isWriteLocked || normalize(root) !== normalize(record.progress.sourcePath)) throw new Error('迁移恢复期间只能重新选择原仓库');
    const status = await this.repository.open(root);
    if (this.repository.repositoryId !== record.sourceRepositoryId) { this.repository.close(); throw new Error('重新选择的原仓库身份不匹配'); }
    return status;
  }

  async start(targetParent: string): Promise<MigrationProgress> {
    if (this.record) throw new Error('已有迁移任务尚未处理');
    await this.repository.revalidate();
    if (this.repository.db.pendingLayoutOperation()) throw new Error('请先继续或回滚未完成的布局转换');
    await this.repository.validateLocalPath(targetParent);
    const actualParent = await fs.realpath(targetParent);
    if (normalize(actualParent) !== normalize(targetParent)) throw new Error('迁移目标不能是重解析点或目录链接');
    if (isInside(this.repository.path, targetParent)) throw new Error('迁移目标不能位于当前仓库内部');
    const operationId = randomUUID();
    const finalPath = path.join(targetParent, REPOSITORY_NAME);
    const stagingPath = path.join(targetParent, `.BackupRepository.migrating-${operationId}`);
    if (await pathExists(finalPath)) throw new Error('目标位置已存在 BackupRepository，请另选位置');
    if (await pathExists(stagingPath)) throw new Error('目标迁移临时目录已存在');
    await this.repository.backupDatabase();
    this.repository.checkpoint();
    await fs.mkdir(path.join(stagingPath, '.album-backup', '.migration-work'), { recursive: true });
    try { await this.repository.testHardLinkSupport(stagingPath); }
    catch (error) { await fs.rm(stagingPath, { recursive: true, force: true }); throw error; }
    const progress: MigrationProgress = {
      operationId, phase: 'inventorying', sourcePath: this.repository.path, targetPath: finalPath, currentPath: '',
      completedFiles: 0, totalFiles: 0, copiedBytes: 0, totalBytes: 0, message: '正在建立仓库文件清单…', error: null,
    };
    this.record = {
      version: STATE_VERSION, progress, sourceRepositoryId: this.repository.repositoryId, sourceLayout: this.repository.layout,
      sourceSummary: this.repository.db.summary(), targetParent, stagingPath, finalPath, files: [], directories: [],
    };
    await atomicWriteJson(this.markerPath(), { version: 1, operationId, sourceRepositoryId: this.record.sourceRepositoryId });
    await this.save(); this.emit(); this.launch();
    return { ...progress };
  }

  async pause(operationId: string): Promise<MigrationProgress> {
    const record = this.requireOperation(operationId);
    if (record.progress.phase === 'paused' || record.progress.phase === 'failed') return { ...record.progress };
    if (record.progress.phase === 'awaiting-source-decision') throw new Error('仓库已经迁移完成');
    this.controller?.abort();
    await this.running;
    return { ...this.requireOperation(operationId).progress };
  }

  async resume(operationId: string): Promise<MigrationProgress> {
    const record = this.requireOperation(operationId);
    if (!['paused', 'failed'].includes(record.progress.phase)) throw new Error('当前迁移状态不能继续');
    record.progress.error = null;
    record.progress.message = record.files.length ? '正在恢复迁移…' : '正在重新建立仓库文件清单…';
    record.progress.phase = record.files.length ? 'copying' : 'inventorying';
    await this.save(); this.emit(); this.launch();
    return { ...record.progress };
  }

  async abandon(operationId: string): Promise<null> {
    const record = this.requireOperation(operationId);
    if (record.progress.phase === 'awaiting-source-decision') throw new Error('迁移已经完成，不能放弃');
    if (this.running) await this.pause(operationId);
    await this.assertOperationMarker(record.stagingPath, operationId);
    await this.makeWritable(record.stagingPath);
    await fs.rm(record.stagingPath, { recursive: true, force: true, maxRetries: 3 });
    this.record = null; await fs.rm(this.stateFile, { force: true }); this.emitProgress(null);
    return null;
  }

  async resolveSource(operationId: string, action: 'keep' | 'delete'): Promise<null> {
    const record = this.requireOperation(operationId);
    if (record.progress.phase !== 'awaiting-source-decision') throw new Error('迁移尚未完成');
    if (action === 'delete') await this.deleteOriginal(record);
    this.record = null; await fs.rm(this.stateFile, { force: true }); this.emitProgress(null);
    return null;
  }

  private launch(): void {
    if (this.running) return;
    this.controller = new AbortController();
    this.running = this.run(this.controller.signal).finally(() => { this.controller = null; this.running = null; });
  }

  private async run(signal: AbortSignal): Promise<void> {
    try {
      const record = this.requireRecord();
      if (!(await pathExists(record.stagingPath)) && await pathExists(record.finalPath)) { await this.switchRepository(signal); return; }
      if (!record.files.length) await this.inventory(signal);
      await this.copyFiles(signal);
      await this.verify(signal);
      await this.switchRepository(signal);
    } catch (error) {
      const record = this.record; if (!record) return;
      if (signal.aborted) {
        record.progress.phase = 'paused'; record.progress.message = '迁移已暂停，已完成文件会在继续时复用'; record.progress.error = null;
      } else {
        record.progress.phase = 'failed'; record.progress.message = `迁移中止：${asMessage(error)}`; record.progress.error = asMessage(error);
      }
      record.progress.currentPath = '';
      await this.save().catch(() => undefined); this.emit();
    }
  }

  private async inventory(signal: AbortSignal): Promise<void> {
    const record = this.requireRecord(); const seenGroups = new Set<string>();
    const files: InventoryFile[] = []; const directories: InventoryDirectory[] = [];
    const walk = async (directory: string, relativeDirectory: string): Promise<void> => {
      if (signal.aborted) throw new DOMException('迁移已暂停', 'AbortError');
      const real = await fs.realpath(directory);
      if (normalize(real) !== normalize(directory)) throw new Error(`仓库包含重解析点：${relativeDirectory || '.'}`);
      const stat = await fs.stat(directory, { bigint: true });
      directories.push({ relativePath: toRepositoryPath(relativeDirectory), createdAt: stat.birthtime.toISOString(), modifiedAt: stat.mtime.toISOString(), mode: Number(stat.mode) });
      if (EXCLUDED_DIRECTORY_CONTENTS.has(toRepositoryPath(relativeDirectory))) return;
      const entries = (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      for (const entry of entries) {
        if (signal.aborted) throw new DOMException('迁移已暂停', 'AbortError');
        const absolute = path.join(directory, entry.name); const relative = path.join(relativeDirectory, entry.name); const repositoryRelative = toRepositoryPath(relative);
        if (entry.isSymbolicLink()) throw new Error(`仓库包含不受支持的目录链接：${repositoryRelative}`);
        if (entry.isDirectory()) { await walk(absolute, relative); continue; }
        if (!entry.isFile() || EXCLUDED_FILES.has(repositoryRelative)) continue;
        const actual = await fs.realpath(absolute);
        if (normalize(actual) !== normalize(absolute)) throw new Error(`仓库包含重解析文件：${repositoryRelative}`);
        const item = await fs.stat(absolute, { bigint: true }); const groupKey = `${item.dev}:${item.ino}`; const canonical = !seenGroups.has(groupKey);
        seenGroups.add(groupKey);
        files.push({ relativePath: repositoryRelative, size: Number(item.size), createdAt: item.birthtime.toISOString(), modifiedAt: item.mtime.toISOString(), modifiedMs: Number(item.mtimeMs), mode: Number(item.mode), groupKey, canonical });
        record.progress.currentPath = repositoryRelative;
        if (files.length % 200 === 0) { record.progress.message = `已登记 ${files.length} 个文件…`; this.emit(); }
      }
    };
    await walk(record.progress.sourcePath, '');
    record.files = files; record.directories = directories;
    record.progress.totalFiles = files.length;
    record.progress.totalBytes = files.filter((item) => item.canonical).reduce((sum, item) => sum + item.size, 0);
    const stats = await fs.statfs(record.targetParent, { bigint: true }); const free = stats.bavail * stats.bsize;
    const required = BigInt(record.progress.totalBytes) + 64n * 1024n * 1024n;
    if (free < required) throw new Error(`目标磁盘空间不足，至少还需 ${required - free} 字节`);
    record.progress.phase = 'copying'; record.progress.currentPath = ''; record.progress.message = '文件清单完成，开始复制…';
    await this.save(); this.emit();
  }

  private async copyFiles(signal: AbortSignal): Promise<void> {
    const record = this.requireRecord();
    await this.assertOperationMarker(record.stagingPath, record.progress.operationId);
    for (const directory of record.directories) {
      await fs.mkdir(resolveInside(record.stagingPath, directory.relativePath), { recursive: true });
    }
    await fs.mkdir(path.join(record.stagingPath, '.album-backup', 'thumbnails'), { recursive: true });
    await fs.mkdir(path.join(record.stagingPath, '.album-backup', 'staging'), { recursive: true });
    const completed = await this.readCompleted(); const groupSources = new Map<string, string>(); const groupHashes = new Map<string, string>();
    record.progress.completedFiles = 0; record.progress.copiedBytes = 0;
    const journal = await fs.open(this.completionPath(), 'a');
    try {
      for (const file of record.files) {
        if (signal.aborted) throw new DOMException('迁移已暂停', 'AbortError');
        const logged = completed.get(file.relativePath);
        if (logged && await this.validCompletedFile(file, groupSources)) {
          if (file.canonical) { record.progress.copiedBytes += file.size; groupHashes.set(file.groupKey, logged.sha256); }
          record.progress.completedFiles += 1; this.emit(); continue;
        }
        record.progress.currentPath = file.relativePath; record.progress.message = `正在迁移 ${file.relativePath}`; this.emit();
        const source = resolveInside(record.progress.sourcePath, file.relativePath); const destination = resolveInside(record.stagingPath, file.relativePath);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await this.removeDestination(destination);
        let hash = groupHashes.get(file.groupKey) ?? '';
        if (file.canonical) {
          const partial = `${destination}.${record.progress.operationId}.partial`;
          await fs.rm(partial, { force: true });
          try { hash = await this.copyAndHash(source, partial, signal, (bytes) => { record.progress.copiedBytes += bytes; this.emit(); }); await fs.rename(partial, destination); }
          catch (error) { await fs.rm(partial, { force: true }).catch(() => undefined); throw error; }
          groupSources.set(file.groupKey, destination); groupHashes.set(file.groupKey, hash);
        } else {
          const canonical = groupSources.get(file.groupKey);
          if (!canonical) throw new Error(`硬链接源尚未迁移：${file.relativePath}`);
          await fs.link(canonical, destination);
        }
        await fs.chmod(destination, file.mode).catch(() => undefined);
        const completion: CompletionEntry = { relativePath: file.relativePath, groupKey: file.groupKey, sha256: hash };
        await journal.appendFile(`${JSON.stringify(completion)}\n`, 'utf8'); await journal.sync(); completed.set(file.relativePath, completion);
        record.progress.completedFiles += 1; this.emit();
      }
    } finally { await journal.close(); }
  }

  private async verify(signal: AbortSignal): Promise<void> {
    const record = this.requireRecord(); record.progress.phase = 'verifying'; record.progress.currentPath = ''; record.progress.message = '正在恢复日期并校验全部文件…'; await this.save(); this.emit();
    const completed = await this.readCompleted();
    const timeEntries: FileTimeEntry[] = record.files.map((file) => ({ path: resolveInside(record.stagingPath, file.relativePath), createdAt: file.createdAt, modifiedAt: file.modifiedAt, directory: false }));
    const orderedDirectories = [...record.directories].sort((a, b) => b.relativePath.split('/').length - a.relativePath.split('/').length);
    timeEntries.push(...orderedDirectories.map((directory) => ({ path: resolveInside(record.stagingPath, directory.relativePath), createdAt: directory.createdAt, modifiedAt: directory.modifiedAt, directory: true })));
    for (let index = 0; index < timeEntries.length; index += 256) await this.setFileTimes(timeEntries.slice(index, index + 256));
    const canonicalStats = new Map<string, { dev: bigint; ino: bigint }>(); let verified = 0;
    for (const file of record.files) {
      if (signal.aborted) throw new DOMException('迁移已暂停', 'AbortError');
      const destination = resolveInside(record.stagingPath, file.relativePath); const stat = await fs.stat(destination, { bigint: true });
      if (Number(stat.size) !== file.size) throw new Error(`目标文件大小不一致：${file.relativePath}`);
      const expected = completed.get(file.relativePath); if (!expected?.sha256) throw new Error(`缺少完成日志：${file.relativePath}`);
      if (file.canonical) {
        const actualHash = await sha256File(destination, signal); if (actualHash !== expected.sha256) throw new Error(`SHA-256 校验失败：${file.relativePath}`);
        canonicalStats.set(file.groupKey, { dev: stat.dev, ino: stat.ino });
      } else {
        const canonical = canonicalStats.get(file.groupKey);
        if (!canonical || canonical.dev !== stat.dev || canonical.ino !== stat.ino) throw new Error(`目标硬链接关系不一致：${file.relativePath}`);
      }
      const source = await fs.stat(resolveInside(record.progress.sourcePath, file.relativePath));
      if (source.size !== file.size || Math.abs(source.mtimeMs - file.modifiedMs) > 2) throw new Error(`迁移期间源文件发生变化：${file.relativePath}`);
      if (Math.abs(Number(stat.birthtimeMs) - Date.parse(file.createdAt)) > 2 || Math.abs(Number(stat.mtimeMs) - Date.parse(file.modifiedAt)) > 2) throw new Error(`目标日期恢复失败：${file.relativePath}`);
      verified += 1; record.progress.completedFiles = verified; record.progress.currentPath = file.relativePath; this.emit();
    }
    const manifest = JSON.parse(await fs.readFile(path.join(record.stagingPath, '.album-backup', 'manifest.json'), 'utf8')) as { repositoryId?: string; layout?: string };
    if (manifest.repositoryId !== record.sourceRepositoryId || manifest.layout !== record.sourceLayout) throw new Error('目标仓库清单与源仓库不一致');
    const database = new RepositoryDatabase(path.join(record.stagingPath, '.album-backup', 'catalog.sqlite'));
    try {
      const integrity = database.integrityCheck(); if (integrity !== 'ok') throw new Error(`目标数据库完整性检查失败：${integrity}`);
      if (JSON.stringify(database.summary()) !== JSON.stringify(record.sourceSummary)) throw new Error('目标数据库记录数量与源仓库不一致');
    } finally { database.close(); }
    await fs.rm(path.join(record.stagingPath, '.album-backup', 'catalog.sqlite-wal'), { force: true });
    await fs.rm(path.join(record.stagingPath, '.album-backup', 'catalog.sqlite-shm'), { force: true });
    for (let index = 0; index < timeEntries.length; index += 256) await this.setFileTimes(timeEntries.slice(index, index + 256));
  }

  private async switchRepository(signal: AbortSignal): Promise<void> {
    const record = this.requireRecord(); if (signal.aborted) throw new DOMException('迁移已暂停', 'AbortError');
    record.progress.phase = 'switching'; record.progress.currentPath = ''; record.progress.message = '校验完成，正在切换到新仓库…'; await this.save(); this.emit();
    if (await pathExists(record.stagingPath)) {
      if (await pathExists(record.finalPath)) throw new Error('目标位置意外出现 BackupRepository，已停止切换');
      await fs.rename(record.stagingPath, record.finalPath);
    } else {
      try { await this.assertOperationMarker(record.finalPath, record.progress.operationId); }
      catch {
        const manifest = JSON.parse(await fs.readFile(path.join(record.finalPath, '.album-backup', 'manifest.json'), 'utf8')) as { repositoryId?: string };
        if (manifest.repositoryId !== record.sourceRepositoryId) throw new Error('已重命名的目标仓库身份验证失败');
      }
    }
    await this.repository.open(record.finalPath);
    const work = path.join(record.finalPath, ...RESERVED_WORK_DIRECTORY.split('/'));
    await fs.rm(work, { recursive: true, force: true });
    try { await execFileAsync('attrib.exe', ['+H', path.join(record.finalPath, '.album-backup')], { windowsHide: true }); } catch { /* 隐藏属性不影响迁移正确性 */ }
    const directories = [...record.directories].sort((a, b) => b.relativePath.split('/').length - a.relativePath.split('/').length);
    for (let index = 0; index < directories.length; index += 256) {
      await this.setFileTimes(directories.slice(index, index + 256).map((item) => ({ path: resolveInside(record.finalPath, item.relativePath), createdAt: item.createdAt, modifiedAt: item.modifiedAt, directory: true })));
    }
    record.progress.phase = 'awaiting-source-decision'; record.progress.currentPath = ''; record.progress.message = '迁移完成，请选择保留或删除原仓库'; record.progress.error = null;
    await this.save(); this.emit();
  }

  private async copyAndHash(source: string, target: string, signal: AbortSignal, onBytes: (bytes: number) => void): Promise<string> {
    const hash = createHash('sha256');
    const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) { hash.update(chunk); onBytes(chunk.length); callback(null, chunk); } });
    await pipeline(createReadStream(source, { highWaterMark: 4 * 1024 * 1024 }), meter, createWriteStream(target, { flags: 'wx' }), { signal });
    return hash.digest('hex');
  }

  private async validCompletedFile(file: InventoryFile, groupSources: Map<string, string>): Promise<boolean> {
    const destination = resolveInside(this.requireRecord().stagingPath, file.relativePath);
    try {
      const stat = await fs.stat(destination, { bigint: true }); if (Number(stat.size) !== file.size) return false;
      if (file.canonical) { groupSources.set(file.groupKey, destination); return true; }
      const canonical = groupSources.get(file.groupKey); if (!canonical) return false;
      const sourceStat = await fs.stat(canonical, { bigint: true }); return sourceStat.dev === stat.dev && sourceStat.ino === stat.ino;
    } catch { return false; }
  }

  private async removeDestination(destination: string): Promise<void> {
    if (!(await pathExists(destination))) return;
    await fs.chmod(destination, 0o666).catch(() => undefined); await fs.rm(destination, { force: true });
  }

  private async readCompleted(): Promise<Map<string, CompletionEntry>> {
    const result = new Map<string, CompletionEntry>();
    try {
      const content = await fs.readFile(this.completionPath(), 'utf8');
      for (const line of content.split(/\r?\n/)) {
        if (!line) continue;
        try { const item = JSON.parse(line) as CompletionEntry; if (item.relativePath && item.groupKey && item.sha256) result.set(item.relativePath, item); } catch { /* 忽略崩溃时未写完的最后一行 */ }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return result;
  }

  private async deleteOriginal(record: MigrationRecord): Promise<void> {
    if (normalize(this.repository.path) !== normalize(record.finalPath) || this.repository.repositoryId !== record.sourceRepositoryId) throw new Error('当前新仓库身份验证失败，不能删除原仓库');
    if (normalize(record.progress.sourcePath) === normalize(record.finalPath)) throw new Error('原仓库与当前仓库路径相同');
    if (!(await pathExists(record.progress.sourcePath))) return;
    const deleteMarker = path.join(record.progress.sourcePath, '.album-backup', '.migration-source-delete.json');
    if (!(await pathExists(deleteMarker))) {
      const manifest = JSON.parse(await fs.readFile(path.join(record.progress.sourcePath, '.album-backup', 'manifest.json'), 'utf8')) as { repositoryId?: string };
      if (manifest.repositoryId !== record.sourceRepositoryId) throw new Error('原仓库身份验证失败，拒绝删除');
      await atomicWriteJson(deleteMarker, { operationId: record.progress.operationId, repositoryId: record.sourceRepositoryId });
    } else {
      const marker = JSON.parse(await fs.readFile(deleteMarker, 'utf8')) as { operationId?: string };
      if (marker.operationId !== record.progress.operationId) throw new Error('原仓库删除标记不匹配');
    }
    await this.makeWritable(record.progress.sourcePath);
    await fs.rm(record.progress.sourcePath, { recursive: true, force: true, maxRetries: 3 });
  }

  private async makeWritable(directory: string): Promise<void> {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`原仓库包含目录链接，拒绝自动删除：${absolute}`);
      if (entry.isDirectory()) await this.makeWritable(absolute); else await fs.chmod(absolute, 0o666).catch(() => undefined);
    }
    await fs.chmod(directory, 0o777).catch(() => undefined);
  }

  private async assertOperationMarker(root: string, operationId: string): Promise<void> {
    const markerPath = path.join(root, ...RESERVED_WORK_DIRECTORY.split('/'), 'operation.json');
    const marker = JSON.parse(await fs.readFile(markerPath, 'utf8')) as { operationId?: string; sourceRepositoryId?: string };
    if (marker.operationId !== operationId || marker.sourceRepositoryId !== this.requireRecord().sourceRepositoryId) throw new Error('迁移临时目录身份验证失败');
  }

  private markerPath(): string { return path.join(this.requireRecord().stagingPath, ...RESERVED_WORK_DIRECTORY.split('/'), 'operation.json'); }
  private completionPath(): string { return path.join(this.requireRecord().stagingPath, ...RESERVED_WORK_DIRECTORY.split('/'), 'completed.jsonl'); }
  private requireRecord(): MigrationRecord { if (!this.record) throw new Error('没有待处理的迁移任务'); return this.record; }
  private requireOperation(operationId: string): MigrationRecord { const record = this.requireRecord(); if (record.progress.operationId !== operationId) throw new Error('迁移任务编号不匹配'); return record; }
  private async save(): Promise<void> { await atomicWriteJson(this.stateFile, this.requireRecord()); }
  private emit(): void { if (this.record) this.emitProgress({ ...this.record.progress }); }
}
