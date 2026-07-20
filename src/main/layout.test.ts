import { afterEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LayoutService } from './layout.js';
import { RepositoryService } from './repository.js';

const temporary: string[] = [];
afterEach(async () => { for (const item of temporary.splice(0)) await fs.rm(item, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

describe('实体布局转换', () => {
  it('在分设备与平铺之间转换时保持同一硬链接数据', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'album-layout-')); temporary.push(root);
    const settings = path.join(root, 'settings'); await fs.mkdir(settings);
    const repository = new RepositoryService(settings);
    await repository.create(root, 'by-device');
    const deviceA = repository.db.upsertDevice({ id: 'a', stableId: 'a', shortId: 'aaaa1111', name: '设备甲', manufacturer: '', model: '', transport: 'PTP', transportDetail: '' }, '设备甲_aaaa1111');
    const deviceB = repository.db.upsertDevice({ id: 'b', stableId: 'b', shortId: 'bbbb2222', name: '设备乙', manufacturer: '', model: '', transport: 'MTP', transportDetail: '' }, '设备乙_bbbb2222');
    const media = repository.db.insertMedia({ sha256: 'a'.repeat(64), size: 12, originalName: '相同照片.jpg', extension: '.jpg', mediaType: 'image', capturedAt: '2020-01-01T00:00:00Z' });
    repository.db.addSource(deviceA.id, media.id, 'a1', 'DCIM/相同照片.jpg', 12, null, null, null);
    repository.db.addSource(deviceB.id, media.id, 'b1', 'DCIM/相同照片.jpg', 12, null, null, null);
    const aRelative = `Devices/${deviceA.folderName}/相同照片.jpg`; const bRelative = `Devices/${deviceB.folderName}/相同照片.jpg`;
    const aPath = path.join(repository.path, ...aRelative.split('/')); const bPath = path.join(repository.path, ...bRelative.split('/'));
    await fs.mkdir(path.dirname(aPath), { recursive: true }); await fs.mkdir(path.dirname(bPath), { recursive: true });
    await fs.writeFile(aPath, 'same-content'); await fs.link(aPath, bPath);
    repository.db.addPath(media.id, deviceA.id, aRelative); repository.db.addPath(media.id, deviceB.id, bRelative);
    const before = await fs.stat(aPath, { bigint: true }); expect((await fs.stat(bPath, { bigint: true })).ino).toBe(before.ino);
    const layout = new LayoutService(repository); await layout.convert('flat');
    expect(repository.layout).toBe('flat'); expect(repository.db.pathsForMedia(media.id)).toHaveLength(1);
    const flatPath = path.join(repository.path, ...repository.db.pathsForMedia(media.id)[0]!.relativePath.split('/'));
    expect((await fs.stat(flatPath, { bigint: true })).ino).toBe(before.ino);
    await layout.convert('by-device');
    const paths = repository.db.pathsForMedia(media.id); expect(paths).toHaveLength(2);
    const stats = await Promise.all(paths.map((entry) => fs.stat(path.join(repository.path, ...entry.relativePath.split('/')), { bigint: true })));
    expect(stats[0]!.ino).toBe(stats[1]!.ino);
    repository.close();
  });
});
