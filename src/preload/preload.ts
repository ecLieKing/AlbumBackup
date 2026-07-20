import { contextBridge, ipcRenderer } from 'electron';
import type { AlbumBackupApi, BackupProgress, Layout, MediaQuery, MigrationProgress } from '../shared/types.js';

const api: AlbumBackupApi = {
  repository: {
    status: () => ipcRenderer.invoke('repository:status'),
    chooseExisting: () => ipcRenderer.invoke('repository:choose-existing'),
    create: (layout: Layout) => ipcRenderer.invoke('repository:create', layout),
    migrationStatus: () => ipcRenderer.invoke('repository:migration-status'),
    startMigration: () => ipcRenderer.invoke('repository:migration-start'),
    pauseMigration: (operationId: string) => ipcRenderer.invoke('repository:migration-pause', operationId),
    resumeMigration: (operationId: string) => ipcRenderer.invoke('repository:migration-resume', operationId),
    abandonMigration: (operationId: string) => ipcRenderer.invoke('repository:migration-abandon', operationId),
    resolveMigratedSource: (operationId: string, action: 'keep' | 'delete') => ipcRenderer.invoke('repository:migration-resolve-source', operationId, action),
    onMigrationProgress: (listener: (progress: MigrationProgress | null) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, progress: MigrationProgress | null) => listener(progress);
      ipcRenderer.on('repository:migration-progress', wrapped);
      return () => ipcRenderer.removeListener('repository:migration-progress', wrapped);
    },
  },
  devices: {
    list: () => ipcRenderer.invoke('devices:list'),
    folders: (deviceId: string) => ipcRenderer.invoke('devices:folders', deviceId),
  },
  backup: {
    start: (deviceId: string, folderIds: string[]) => ipcRenderer.invoke('backup:start', deviceId, folderIds),
    cancel: (taskId: string) => ipcRenderer.invoke('backup:cancel', taskId),
    onProgress: (listener: (progress: BackupProgress) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, progress: BackupProgress) => listener(progress);
      ipcRenderer.on('backup:progress', wrapped);
      return () => ipcRenderer.removeListener('backup:progress', wrapped);
    },
  },
  media: {
    query: (query: MediaQuery) => ipcRenderer.invoke('media:query', query),
    count: (query: MediaQuery) => ipcRenderer.invoke('media:count', query),
    devices: () => ipcRenderer.invoke('media:devices'),
    openExternal: (mediaId: number) => ipcRenderer.invoke('media:open-external', mediaId),
  },
  layout: {
    convert: (layout: Layout) => ipcRenderer.invoke('layout:convert', layout),
    recover: (action: 'resume' | 'rollback') => ipcRenderer.invoke('layout:recover', action),
  },
  health: {
    scan: (full: boolean) => ipcRenderer.invoke('health:scan', full),
    repair: (issueId: string) => ipcRenderer.invoke('health:repair', issueId),
  },
};

contextBridge.exposeInMainWorld('albumBackup', api);
