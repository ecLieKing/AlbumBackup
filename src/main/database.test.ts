import { afterEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RepositoryDatabase } from './database.js';

const temporary: string[] = [];
afterEach(async () => { for (const item of temporary.splice(0)) await fs.rm(item, { recursive: true, force: true, maxRetries: 3 }); });

describe('仓库数据库', () => {
  it('保存全局唯一内容以及每台设备的独立来源日期', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'album-db-')); temporary.push(directory);
    const db = new RepositoryDatabase(path.join(directory, 'catalog.sqlite'));
    const first = db.upsertDevice({ id: 'a', stableId: 'stable-a', shortId: 'aaaa1111', name: '手机甲', manufacturer: 'A', model: '1', transport: 'PTP', transportDetail: 'PTP: 1.00' }, '手机甲_aaaa1111');
    const second = db.upsertDevice({ id: 'b', stableId: 'stable-b', shortId: 'bbbb2222', name: '手机乙', manufacturer: 'B', model: '2', transport: 'MTP', transportDetail: 'MTP' }, '手机乙_bbbb2222');
    const media = db.insertMedia({ sha256: 'f'.repeat(64), size: 42, originalName: '照片.jpg', extension: '.jpg', mediaType: 'image', capturedAt: '2024-01-02T03:04:05Z' });
    db.addSource(first.id, media.id, 'p1', 'DCIM/照片.jpg', 42, '2024-01-02T03:04:05Z', '2024-01-02T03:04:06Z', '2024-01-02T03:04:07Z');
    db.addSource(second.id, media.id, 'p2', 'Pictures/照片.jpg', 42, '2023-02-03T04:05:06Z', '2023-02-03T04:05:07Z', '2023-02-03T04:05:08Z');
    db.addPath(media.id, null, 'Media/照片.jpg');
    expect(db.findMedia('f'.repeat(64), 42)?.id).toBe(media.id);
    expect(db.listDeviceRowsForMedia(media.id)).toHaveLength(2);
    expect(db.findKnownSource(first.id, 'p1', 'DCIM/照片.jpg', 42, '2024-01-02T03:04:07Z')).toBe(media.id);
    expect(db.queryMedia({})[0]?.devices).toHaveLength(2);
    expect(db.countMedia({})).toBe(1);
    expect(db.integrityCheck()).toBe('ok');
    db.close();
  });

  it('通过分页返回超过 300 项的完整照片库', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'album-pages-')); temporary.push(directory);
    const db = new RepositoryDatabase(path.join(directory, 'catalog.sqlite'));
    db.db.exec('BEGIN IMMEDIATE');
    try {
      for (let index = 0; index < 650; index += 1) {
        const hash = index.toString(16).padStart(64, '0');
        const media = db.insertMedia({ sha256: hash, size: index + 1, originalName: `照片-${index}.jpg`, extension: '.jpg', mediaType: 'image', capturedAt: null });
        db.addPath(media.id, null, `Media/照片-${index}.jpg`);
      }
      db.db.exec('COMMIT');
    } catch (error) { db.db.exec('ROLLBACK'); throw error; }
    const ids = new Set<number>();
    for (let offset = 0; offset < 650; offset += 120) for (const item of db.queryMedia({ limit: 120, offset })) ids.add(item.id);
    expect(db.countMedia({})).toBe(650);
    expect(ids.size).toBe(650);
    expect(db.queryMedia({ limit: 1 })[0]?.thumbnailUrl).toMatch(/^album-media:\/\/media\/\d+\/thumbnail$/);
    db.close();
  });
});
