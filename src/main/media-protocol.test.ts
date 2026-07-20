import { describe, expect, it } from 'vitest';
import { parseMediaUrl } from './media-protocol.js';

describe('媒体协议地址', () => {
  it('只解析固定 media 主机下的缩略图地址', () => {
    expect(parseMediaUrl('album-media://media/42/thumbnail')).toEqual({ mediaId: 42, action: 'thumbnail' });
    expect(parseMediaUrl('album-media://media/42/original/IMG_001.jpg')).toBeNull();
  });

  it('拒绝数字主机、非法编号和未知动作', () => {
    expect(parseMediaUrl('album-media://42/thumbnail')).toBeNull();
    expect(parseMediaUrl('album-media://media/0/thumbnail')).toBeNull();
    expect(parseMediaUrl('album-media://media/1/delete')).toBeNull();
    expect(parseMediaUrl('album-media://media/1/thumbnail/extra')).toBeNull();
    expect(parseMediaUrl('album-media://media/1/original')).toBeNull();
    expect(parseMediaUrl('https://media/1/thumbnail')).toBeNull();
  });
});
