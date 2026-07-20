import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { Layout, MediaItem, MediaQuery, MediaType, PortableDevice } from '../shared/types.js';

export interface StoredMedia {
  id: number;
  sha256: string;
  size: number;
  originalName: string;
  extension: string;
  mediaType: MediaType;
  capturedAt: string | null;
}

export interface StoredPath {
  id: number;
  mediaId: number;
  deviceId: number | null;
  relativePath: string;
}

export interface DeviceRow {
  id: number;
  stableId: string;
  shortId: string;
  name: string;
  folderName: string;
}

export interface LayoutSnapshotItem {
  mediaId: number;
  originalPaths: Array<{ deviceId: number | null; relativePath: string }>;
  targetPaths: Array<{ deviceId: number | null; relativePath: string }>;
}

export interface RepositorySummary { devices: number; media: number; sources: number; paths: number; runs: number }

export class RepositoryDatabase {
  readonly db: DatabaseSync;

  constructor(databasePath: string) {
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS schema_info(version INTEGER NOT NULL);
      INSERT INTO schema_info(version) SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM schema_info);
      CREATE TABLE IF NOT EXISTS devices(
        id INTEGER PRIMARY KEY,
        stable_id TEXT NOT NULL UNIQUE,
        short_id TEXT NOT NULL,
        name TEXT NOT NULL,
        folder_name TEXT NOT NULL,
        manufacturer TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        last_transport TEXT NOT NULL DEFAULT 'WPD_UNKNOWN',
        last_seen TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS media(
        id INTEGER PRIMARY KEY,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        original_name TEXT NOT NULL,
        extension TEXT NOT NULL,
        media_type TEXT NOT NULL CHECK(media_type IN ('image','video')),
        captured_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE(sha256, size)
      );
      CREATE TABLE IF NOT EXISTS sources(
        id INTEGER PRIMARY KEY,
        device_id INTEGER NOT NULL REFERENCES devices(id),
        media_id INTEGER NOT NULL REFERENCES media(id),
        persistent_id TEXT NOT NULL,
        source_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        captured_at TEXT,
        created_at TEXT,
        modified_at TEXT,
        last_seen TEXT NOT NULL,
        UNIQUE(device_id, persistent_id, source_path)
      );
      CREATE TABLE IF NOT EXISTS media_paths(
        id INTEGER PRIMARY KEY,
        media_id INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
        device_id INTEGER REFERENCES devices(id),
        relative_path TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS backup_runs(
        id INTEGER PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE,
        device_id INTEGER NOT NULL REFERENCES devices(id),
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        message TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS layout_operations(
        id INTEGER PRIMARY KEY,
        source_layout TEXT NOT NULL,
        target_layout TEXT NOT NULL,
        status TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sources_device ON sources(device_id);
      CREATE INDEX IF NOT EXISTS idx_paths_media ON media_paths(media_id);
      CREATE INDEX IF NOT EXISTS idx_media_type_date ON media(media_type, captured_at DESC);
    `);
  }

  close(): void { this.db.close(); }

  integrityCheck(): string {
    return String((this.db.prepare('PRAGMA integrity_check').get() as Record<string, unknown>)?.integrity_check ?? 'unknown');
  }

  summary(): RepositorySummary {
    const count = (table: string) => Number((this.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number }).total);
    return { devices: count('devices'), media: count('media'), sources: count('sources'), paths: count('media_paths'), runs: count('backup_runs') };
  }

  checkpoint(): void { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }

  upsertDevice(device: PortableDevice, folderName: string): DeviceRow {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO devices(stable_id,short_id,name,folder_name,manufacturer,model,last_transport,last_seen)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(stable_id) DO UPDATE SET
      name=excluded.name,manufacturer=excluded.manufacturer,model=excluded.model,
      last_transport=excluded.last_transport,last_seen=excluded.last_seen`).run(
      device.stableId, device.shortId, device.name, folderName, device.manufacturer, device.model, device.transport, now,
    );
    return this.getDeviceByStableId(device.stableId)!;
  }

  getDeviceByStableId(stableId: string): DeviceRow | null {
    const row = this.db.prepare('SELECT id,stable_id,short_id,name,folder_name FROM devices WHERE stable_id=?').get(stableId) as Record<string, unknown> | undefined;
    return row ? { id: Number(row.id), stableId: String(row.stable_id), shortId: String(row.short_id), name: String(row.name), folderName: String(row.folder_name) } : null;
  }

  listDevices(): Array<{ id: number; name: string; shortId: string }> {
    return (this.db.prepare('SELECT id,name,short_id FROM devices ORDER BY name').all() as Record<string, unknown>[])
      .map((row) => ({ id: Number(row.id), name: String(row.name), shortId: String(row.short_id) }));
  }

  listDeviceRowsForMedia(mediaId: number): DeviceRow[] {
    return (this.db.prepare(`SELECT DISTINCT d.id,d.stable_id,d.short_id,d.name,d.folder_name
      FROM devices d JOIN sources s ON s.device_id=d.id WHERE s.media_id=? ORDER BY d.id`).all(mediaId) as Record<string, unknown>[])
      .map((row) => ({ id: Number(row.id), stableId: String(row.stable_id), shortId: String(row.short_id), name: String(row.name), folderName: String(row.folder_name) }));
  }

  findKnownSource(deviceId: number, persistentId: string, sourcePath: string, size: number, modifiedAt: string | null): number | null {
    const row = this.db.prepare(`SELECT media_id FROM sources WHERE device_id=? AND persistent_id=? AND source_path=?
      AND size=? AND COALESCE(modified_at,'')=COALESCE(?,'')`).get(deviceId, persistentId, sourcePath, size, modifiedAt) as Record<string, unknown> | undefined;
    return row ? Number(row.media_id) : null;
  }

  findMedia(sha256: string, size: number): StoredMedia | null {
    const row = this.db.prepare('SELECT * FROM media WHERE sha256=? AND size=?').get(sha256, size) as Record<string, unknown> | undefined;
    return row ? this.mapMedia(row) : null;
  }

  insertMedia(media: Omit<StoredMedia, 'id'>): StoredMedia {
    const result = this.db.prepare(`INSERT INTO media(sha256,size,original_name,extension,media_type,captured_at,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(media.sha256, media.size, media.originalName, media.extension, media.mediaType, media.capturedAt, new Date().toISOString());
    return { ...media, id: Number(result.lastInsertRowid) };
  }

  addSource(deviceId: number, mediaId: number, persistentId: string, sourcePath: string, size: number, capturedAt: string | null, createdAt: string | null, modifiedAt: string | null): void {
    this.db.prepare(`INSERT INTO sources(device_id,media_id,persistent_id,source_path,size,captured_at,created_at,modified_at,last_seen)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(device_id,persistent_id,source_path) DO UPDATE SET
      media_id=excluded.media_id,size=excluded.size,captured_at=excluded.captured_at,created_at=excluded.created_at,
      modified_at=excluded.modified_at,last_seen=excluded.last_seen`).run(
      deviceId, mediaId, persistentId, sourcePath, size, capturedAt, createdAt, modifiedAt, new Date().toISOString(),
    );
  }

  addPath(mediaId: number, deviceId: number | null, relativePath: string): void {
    this.db.prepare('INSERT OR IGNORE INTO media_paths(media_id,device_id,relative_path) VALUES(?,?,?)').run(mediaId, deviceId, relativePath);
  }

  replacePaths(mediaId: number, paths: Array<{ deviceId: number | null; relativePath: string }>): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM media_paths WHERE media_id=?').run(mediaId);
      const insert = this.db.prepare('INSERT INTO media_paths(media_id,device_id,relative_path) VALUES(?,?,?)');
      for (const item of paths) insert.run(mediaId, item.deviceId, item.relativePath);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  pathsForMedia(mediaId: number): StoredPath[] {
    return (this.db.prepare('SELECT id,media_id,device_id,relative_path FROM media_paths WHERE media_id=? ORDER BY id').all(mediaId) as Record<string, unknown>[])
      .map((row) => ({ id: Number(row.id), mediaId: Number(row.media_id), deviceId: row.device_id === null ? null : Number(row.device_id), relativePath: String(row.relative_path) }));
  }

  allMedia(): StoredMedia[] {
    return (this.db.prepare('SELECT * FROM media ORDER BY id').all() as Record<string, unknown>[]).map((row) => this.mapMedia(row));
  }

  queryMedia(query: MediaQuery): MediaItem[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (query.deviceId !== undefined) { clauses.push('EXISTS(SELECT 1 FROM sources s WHERE s.media_id=m.id AND s.device_id=?)'); params.push(query.deviceId); }
    if (query.mediaType) { clauses.push('m.media_type=?'); params.push(query.mediaType); }
    if (query.search) { clauses.push('m.original_name LIKE ? ESCAPE \'\\\''); params.push(`%${query.search.replace(/[\\%_]/g, '\\$&')}%`); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(query.limit ?? 120, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);
    const rows = this.db.prepare(`SELECT m.*,p.relative_path FROM media m
      LEFT JOIN media_paths p ON p.id=(SELECT MIN(p2.id) FROM media_paths p2 WHERE p2.media_id=m.id)
      ${where} ORDER BY COALESCE(m.captured_at,m.created_at) DESC,m.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as Record<string, unknown>[];
    const deviceMap = new Map<number, Array<{ id: number; name: string; shortId: string }>>();
    const mediaIds = rows.map((row) => Number(row.id));
    if (mediaIds.length) {
      const placeholders = mediaIds.map(() => '?').join(',');
      const associations = this.db.prepare(`SELECT DISTINCT s.media_id,d.id,d.name,d.short_id
        FROM sources s JOIN devices d ON d.id=s.device_id WHERE s.media_id IN (${placeholders}) ORDER BY d.name`).all(...mediaIds) as Record<string, unknown>[];
      for (const association of associations) {
        const mediaId = Number(association.media_id);
        const list = deviceMap.get(mediaId) ?? [];
        list.push({ id: Number(association.id), name: String(association.name), shortId: String(association.short_id) });
        deviceMap.set(mediaId, list);
      }
    }
    return rows.map((row) => {
      const mediaId = Number(row.id);
      const relativePath = row.relative_path ? String(row.relative_path) : '';
      return {
        id: mediaId, originalName: String(row.original_name), relativePath,
        mediaType: String(row.media_type) as MediaType, extension: String(row.extension), size: Number(row.size),
        capturedAt: row.captured_at ? String(row.captured_at) : null, devices: deviceMap.get(mediaId) ?? [],
        missing: !relativePath,
          thumbnailUrl: `album-media://media/${mediaId}/thumbnail`,
      };
    });
  }

  countMedia(query: MediaQuery): number {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (query.deviceId !== undefined) { clauses.push('EXISTS(SELECT 1 FROM sources s WHERE s.media_id=m.id AND s.device_id=?)'); params.push(query.deviceId); }
    if (query.mediaType) { clauses.push('m.media_type=?'); params.push(query.mediaType); }
    if (query.search) { clauses.push('m.original_name LIKE ? ESCAPE \'\\\''); params.push(`%${query.search.replace(/[\\%_]/g, '\\$&')}%`); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const row = this.db.prepare(`SELECT COUNT(*) AS total FROM media m ${where}`).get(...params) as Record<string, unknown>;
    return Number(row.total);
  }

  getMedia(mediaId: number): StoredMedia | null {
    const row = this.db.prepare('SELECT * FROM media WHERE id=?').get(mediaId) as Record<string, unknown> | undefined;
    return row ? this.mapMedia(row) : null;
  }

  createBackupRun(taskId: string, deviceId: number): void {
    this.db.prepare('INSERT INTO backup_runs(task_id,device_id,status,started_at) VALUES(?,?,?,?)').run(taskId, deviceId, 'running', new Date().toISOString());
  }

  finishBackupRun(taskId: string, status: string, message: string): void {
    this.db.prepare('UPDATE backup_runs SET status=?,finished_at=?,message=? WHERE task_id=?').run(status, new Date().toISOString(), message, taskId);
  }

  createLayoutOperation(source: Layout, target: Layout, snapshot: LayoutSnapshotItem[]): number {
    const now = new Date().toISOString();
    const result = this.db.prepare(`INSERT INTO layout_operations(source_layout,target_layout,status,snapshot_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?)`).run(source, target, 'running', JSON.stringify(snapshot), now, now);
    return Number(result.lastInsertRowid);
  }

  pendingLayoutOperation(): { id: number; source: Layout; target: Layout; status: string; snapshot: LayoutSnapshotItem[] } | null {
    const row = this.db.prepare(`SELECT * FROM layout_operations WHERE status IN ('running','failed') ORDER BY id DESC LIMIT 1`).get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return { id: Number(row.id), source: String(row.source_layout) as Layout, target: String(row.target_layout) as Layout, status: String(row.status), snapshot: JSON.parse(String(row.snapshot_json)) as LayoutSnapshotItem[] };
  }

  finishLayoutOperation(id: number, status: 'completed' | 'rolled_back' | 'failed'): void {
    this.db.prepare('UPDATE layout_operations SET status=?,updated_at=? WHERE id=?').run(status, new Date().toISOString(), id);
  }

  pathOwner(relativePath: string): number | null {
    const row = this.db.prepare('SELECT media_id FROM media_paths WHERE relative_path=?').get(relativePath) as Record<string, unknown> | undefined;
    return row ? Number(row.media_id) : null;
  }

  private mapMedia(row: Record<string, unknown>): StoredMedia {
    return { id: Number(row.id), sha256: String(row.sha256), size: Number(row.size), originalName: String(row.original_name), extension: String(row.extension), mediaType: String(row.media_type) as MediaType, capturedAt: row.captured_at ? String(row.captured_at) : null };
  }
}
