import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { appendHashToName, mediaTypeForName, resolveInside, sanitizeFileName } from './utils.js';

describe('仓库路径安全', () => {
  it('清理路径穿越、非法字符和保留名', () => {
    expect(sanitizeFileName('../../CON.jpg')).toBe('_CON.jpg');
    expect(sanitizeFileName('a<b>:c?.jpg')).toBe('a_b__c_.jpg');
    expect(sanitizeFileName('照片. ')).toBe('照片');
  });

  it('拒绝逃离仓库的相对路径', () => {
    const root = path.resolve('C:\\BackupRepository');
    expect(resolveInside(root, 'Media/photo.jpg')).toContain('BackupRepository');
    expect(() => resolveInside(root, '..\\secret.jpg')).toThrow('超出备份仓库');
    expect(() => resolveInside(root, 'C:\\secret.jpg')).toThrow('绝对仓库路径');
  });

  it('识别媒体扩展名并生成稳定冲突名', () => {
    expect(mediaTypeForName('IMG.HEIC')).toBe('image');
    expect(mediaTypeForName('clip.MP4')).toBe('video');
    expect(mediaTypeForName('note.txt')).toBeNull();
    expect(appendHashToName('IMG.jpg', '1234567890abcdef')).toBe('IMG__12345678.jpg');
  });
});
