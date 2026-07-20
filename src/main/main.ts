import { app, BrowserWindow, dialog, ipcMain, protocol, screen, shell } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Layout, MediaQuery } from '../shared/types.js';
import { BackupService } from './backup.js';
import { HealthService } from './health.js';
import { LayoutService } from './layout.js';
import { MigrationService } from './migration.js';
import { serveMedia } from './media-protocol.js';
import { RepositoryService } from './repository.js';
import { fromRepositoryPath, resolveInside } from './utils.js';
import { resolveWpdHelperPath, WpdClient } from './wpd-client.js';

protocol.registerSchemesAsPrivileged([{ scheme: 'album-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);

if (!app.isPackaged && process.env.ALBUM_BACKUP_USER_DATA) app.setPath('userData', path.resolve(process.env.ALBUM_BACKUP_USER_DATA));

let mainWindow: BrowserWindow | null = null;
let repository: RepositoryService;
let wpd: WpdClient;
let layout: LayoutService;
let backup: BackupService;
let health: HealthService;
let migration: MigrationService;

function assertLayout(value: unknown): asserts value is Layout {
  if (value !== 'flat' && value !== 'by-device') throw new Error('无效的仓库布局');
}

async function createWindow(): Promise<void> {
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  mainWindow = new BrowserWindow({
    width: Math.min(1280, workArea.width - 32), height: Math.min(820, workArea.height - 32),
    minWidth: Math.min(980, workArea.width - 32), minHeight: Math.min(680, workArea.height - 32),
    center: true, backgroundColor: '#f5f7f4',
    title: '本地相册备份', show: false,
    icon: path.join(app.getAppPath(), 'assets', 'app.ico'),
    webPreferences: { preload: path.join(app.getAppPath(), 'dist', 'main', 'preload', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.removeMenu();
  await mainWindow.loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    // 仅开发验收使用 Electron 自身截图，避免 Windows DPI 缩放造成外部截图裁切。
    if (!app.isPackaged && process.env.ALBUM_BACKUP_SCREENSHOT) {
      const target = path.resolve(process.env.ALBUM_BACKUP_SCREENSHOT);
      setTimeout(() => void mainWindow?.webContents.capturePage().then((image) => fs.writeFile(target, image.toPNG())), 2_000);
    }
  });
}

function registerIpc(): void {
  const assertWritable = () => { if (migration.isWriteLocked) throw new Error('仓库迁移期间只能浏览照片库'); };
  ipcMain.handle('repository:status', () => repository.status());
  ipcMain.handle('repository:choose-existing', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, { title: '选择现有 BackupRepository', properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return repository.status();
    return migration.isWriteLocked ? migration.reopenSource(result.filePaths[0]) : repository.open(result.filePaths[0]);
  });
  ipcMain.handle('repository:create', async (_event, selectedLayout: unknown) => {
    assertWritable();
    assertLayout(selectedLayout);
    const result = await dialog.showOpenDialog(mainWindow!, { title: '选择 BackupRepository 的父目录', properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths[0]) return repository.status();
    return repository.create(result.filePaths[0], selectedLayout);
  });
  ipcMain.handle('repository:migration-status', () => migration.status());
  ipcMain.handle('repository:migration-start', async () => {
    if (backup.isBusy || layout.isBusy || health.isBusy) throw new Error('请等待当前备份、布局或健康任务结束后再迁移');
    const result = await dialog.showOpenDialog(mainWindow!, { title: '选择新 BackupRepository 的父目录', properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths[0]) return migration.status();
    return migration.start(result.filePaths[0]);
  });
  ipcMain.handle('repository:migration-pause', (_event, operationId: unknown) => {
    if (typeof operationId !== 'string') throw new Error('无效迁移任务编号');
    return migration.pause(operationId);
  });
  ipcMain.handle('repository:migration-resume', (_event, operationId: unknown) => {
    if (typeof operationId !== 'string') throw new Error('无效迁移任务编号');
    return migration.resume(operationId);
  });
  ipcMain.handle('repository:migration-abandon', async (_event, operationId: unknown) => {
    if (typeof operationId !== 'string') throw new Error('无效迁移任务编号');
    const confirmation = await dialog.showMessageBox(mainWindow!, { type: 'warning', title: '放弃仓库迁移', message: '确定放弃迁移并删除目标临时副本吗？', detail: '原仓库不会受到影响。只有本次迁移已完成的临时文件会被清理。', buttons: ['返回', '放弃并清理'], defaultId: 0, cancelId: 0, noLink: true });
    return confirmation.response === 1 ? migration.abandon(operationId) : migration.status();
  });
  ipcMain.handle('repository:migration-resolve-source', async (_event, operationId: unknown, action: unknown) => {
    if (typeof operationId !== 'string' || (action !== 'keep' && action !== 'delete')) throw new Error('无效的原仓库处理参数');
    if (action === 'delete') {
      const current = migration.status();
      const confirmation = await dialog.showMessageBox(mainWindow!, { type: 'warning', title: '删除原仓库', message: '确定永久删除原仓库吗？', detail: current?.sourcePath ?? '', buttons: ['保留原仓库', '永久删除'], defaultId: 0, cancelId: 0, noLink: true });
      if (confirmation.response !== 1) return migration.status();
    }
    return migration.resolveSource(operationId, action);
  });
  ipcMain.handle('devices:list', () => wpd.listDevices());
  ipcMain.handle('devices:folders', (_event, deviceId: unknown) => {
    if (typeof deviceId !== 'string' || !deviceId) throw new Error('无效设备编号');
    return wpd.listFolders(deviceId);
  });
  ipcMain.handle('backup:start', (_event, deviceId: unknown, folderIds: unknown) => {
    assertWritable();
    if (typeof deviceId !== 'string' || !Array.isArray(folderIds) || !folderIds.every((id) => typeof id === 'string')) throw new Error('无效备份参数');
    return backup.start(deviceId, folderIds);
  });
  ipcMain.handle('backup:cancel', (_event, taskId: unknown) => {
    if (typeof taskId !== 'string') throw new Error('无效任务编号');
    return backup.cancel(taskId);
  });
  ipcMain.handle('media:query', (_event, query: MediaQuery) => repository.db.queryMedia(query ?? {}));
  ipcMain.handle('media:count', (_event, query: MediaQuery) => repository.db.countMedia(query ?? {}));
  ipcMain.handle('media:devices', () => repository.db.listDevices());
  ipcMain.handle('media:open-external', async (_event, mediaId: unknown) => {
    if (!Number.isSafeInteger(mediaId)) throw new Error('无效媒体编号');
    const stored = repository.db.pathsForMedia(Number(mediaId))[0];
    if (!stored) throw new Error('媒体实体已丢失');
    const absolute = resolveInside(repository.path, fromRepositoryPath(stored.relativePath));
    await fs.access(absolute);
    const message = await shell.openPath(absolute); if (message) throw new Error(message);
  });
  ipcMain.handle('layout:convert', async (_event, selectedLayout: unknown) => { assertWritable(); assertLayout(selectedLayout); await layout.convert(selectedLayout); });
  ipcMain.handle('layout:recover', async (_event, action: unknown) => {
    assertWritable();
    if (action !== 'resume' && action !== 'rollback') throw new Error('无效恢复操作');
    await layout.recover(action);
  });
  ipcMain.handle('health:scan', (_event, full: unknown) => { assertWritable(); return health.scan(full === true); });
  ipcMain.handle('health:repair', (_event, issueId: unknown) => {
    assertWritable();
    if (typeof issueId !== 'string') throw new Error('无效问题编号');
    return health.repair(issueId);
  });
}

async function bootstrap(): Promise<void> {
  repository = new RepositoryService(app.getPath('userData'));
  await repository.initialize();
  wpd = new WpdClient(resolveWpdHelperPath(app.getAppPath(), app.isPackaged, process.resourcesPath));
  wpd.on('error', (error) => console.error('WPD RPC 错误：', error));
  wpd.on('log', (message) => console.info('WPD：', message));
  await wpd.start();
  layout = new LayoutService(repository);
  health = new HealthService(repository);
  backup = new BackupService(repository, wpd, layout, (progress) => mainWindow?.webContents.send('backup:progress', progress));
  migration = new MigrationService(repository, path.join(app.getPath('userData'), 'migration-state.json'), (entries) => wpd.setFileTimes(entries), (progress) => mainWindow?.webContents.send('repository:migration-progress', progress));
  await migration.initialize();
  protocol.handle('album-media', (request) => serveMedia(request, repository));
  registerIpc();
  await createWindow();
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  app.whenReady().then(bootstrap).catch((error) => { dialog.showErrorBox('启动失败', error instanceof Error ? error.message : String(error)); app.quit(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { migration?.stop(); wpd?.stop(); repository?.close(); });
}
