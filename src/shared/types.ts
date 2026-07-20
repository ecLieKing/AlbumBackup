export type Transport = 'PTP' | 'MTP' | 'WPD_UNKNOWN';
export type Layout = 'flat' | 'by-device';
export type MediaType = 'image' | 'video';
export type TaskStatus = 'pending' | 'running' | 'cancelling' | 'paused' | 'completed' | 'cancelled' | 'failed';
export type CancelPhase = 'enumerating' | 'transferring' | 'idle';
export type MigrationPhase = 'inventorying' | 'copying' | 'verifying' | 'switching' | 'paused' | 'awaiting-source-decision' | 'completed' | 'failed';

export interface CancelResult {
  accepted: boolean;
  phase: CancelPhase;
}

export interface RepositoryStatus {
  available: boolean;
  path: string | null;
  layout: Layout | null;
  error: string | null;
  recoveryOperationId: number | null;
}

export interface MigrationProgress {
  operationId: string;
  phase: MigrationPhase;
  sourcePath: string;
  targetPath: string;
  currentPath: string;
  completedFiles: number;
  totalFiles: number;
  copiedBytes: number;
  totalBytes: number;
  message: string;
  error: string | null;
}

export interface PortableDevice {
  id: string;
  stableId: string;
  shortId: string;
  name: string;
  manufacturer: string;
  model: string;
  transport: Transport;
  transportDetail: string;
}

export interface DeviceFolder {
  objectId: string;
  persistentId: string;
  name: string;
  path: string;
  storageId: string;
  hasChildren: boolean;
  selected: boolean;
}

export interface MediaObject {
  objectId: string;
  persistentId: string;
  name: string;
  relativePath: string;
  size: number;
  capturedAt: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  mediaType: MediaType;
  extension: string;
}

export interface MediaItem {
  id: number;
  originalName: string;
  relativePath: string;
  mediaType: MediaType;
  extension: string;
  size: number;
  capturedAt: string | null;
  devices: Array<{ id: number; name: string; shortId: string }>;
  missing: boolean;
  thumbnailUrl: string;
}

export interface BackupProgress {
  taskId: string;
  status: TaskStatus;
  currentFile: string;
  completedFiles: number;
  totalFiles: number;
  copiedBytes: number;
  totalBytes: number;
  skippedFiles: number;
  failedFiles: number;
  message: string;
}

export interface HealthIssue {
  id: string;
  kind: 'missing' | 'modified' | 'unknown' | 'link' | 'database';
  relativePath: string;
  message: string;
  repairable: boolean;
}

export interface MediaQuery {
  deviceId?: number;
  mediaType?: MediaType;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface AlbumBackupApi {
  repository: {
    status(): Promise<RepositoryStatus>;
    chooseExisting(): Promise<RepositoryStatus>;
    create(layout: Layout): Promise<RepositoryStatus>;
    migrationStatus(): Promise<MigrationProgress | null>;
    startMigration(): Promise<MigrationProgress | null>;
    pauseMigration(operationId: string): Promise<MigrationProgress>;
    resumeMigration(operationId: string): Promise<MigrationProgress>;
    abandonMigration(operationId: string): Promise<MigrationProgress | null>;
    resolveMigratedSource(operationId: string, action: 'keep' | 'delete'): Promise<MigrationProgress | null>;
    onMigrationProgress(listener: (progress: MigrationProgress | null) => void): () => void;
  };
  devices: {
    list(): Promise<PortableDevice[]>;
    folders(deviceId: string): Promise<DeviceFolder[]>;
  };
  backup: {
    start(deviceId: string, folderIds: string[]): Promise<{ taskId: string }>;
    cancel(taskId: string): Promise<CancelResult>;
    onProgress(listener: (progress: BackupProgress) => void): () => void;
  };
  media: {
    query(query: MediaQuery): Promise<MediaItem[]>;
    count(query: MediaQuery): Promise<number>;
    devices(): Promise<Array<{ id: number; name: string; shortId: string }>>;
    openExternal(mediaId: number): Promise<void>;
  };
  layout: {
    convert(layout: Layout): Promise<void>;
    recover(action: 'resume' | 'rollback'): Promise<void>;
  };
  health: {
    scan(full: boolean): Promise<HealthIssue[]>;
    repair(issueId: string): Promise<void>;
  };
}
