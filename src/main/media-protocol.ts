import { nativeImage } from 'electron';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fromRepositoryPath, resolveInside } from './utils.js';
import type { StoredMedia } from './database.js';
import { RepositoryService } from './repository.js';

const DIRECT_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const thumbnailJobs = new Map<number, Promise<Buffer>>();
let activeThumbnailJobs = 0;
const thumbnailWaiters: Array<() => void> = [];

async function acquireThumbnailSlot(): Promise<void> {
  if (activeThumbnailJobs < 2) { activeThumbnailJobs += 1; return; }
  await new Promise<void>((resolve) => thumbnailWaiters.push(resolve));
  activeThumbnailJobs += 1;
}

function releaseThumbnailSlot(): void {
  activeThumbnailJobs -= 1;
  thumbnailWaiters.shift()?.();
}

function decodeStillImage(source: string): Buffer | null {
  const image = nativeImage.createFromPath(source);
  if (image.isEmpty()) return null;
  const size = image.getSize();
  if (size.width <= 0 || size.height <= 0) return null;
  const ratio = Math.min(480 / size.width, 360 / size.height, 1);
  const resized = ratio < 1 ? image.resize({ width: Math.max(1, Math.round(size.width * ratio)), height: Math.max(1, Math.round(size.height * ratio)), quality: 'good' }) : image;
  return resized.toJPEG(82);
}

async function decodeShellThumbnail(source: string): Promise<Buffer | null> {
  const image = await nativeImage.createThumbnailFromPath(source, { width: 480, height: 360 });
  return image.isEmpty() ? null : image.toJPEG(82);
}

async function tryThumbnailDecoder(
  name: string,
  decoder: () => Buffer | null | Promise<Buffer | null>,
  failures: string[],
): Promise<Buffer | null> {
  try {
    const result = await decoder();
    if (!result) failures.push(`${name}：未返回图像`);
    return result;
  } catch (error) {
    failures.push(`${name}：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function createThumbnail(repository: RepositoryService, media: StoredMedia, source: string): Promise<Buffer> {
  const mediaId = media.id;
  const cacheDirectory = path.join(repository.path, '.album-backup', 'thumbnails');
  const cached = path.join(cacheDirectory, `${mediaId}-${media.sha256.slice(0, 12)}.jpg`);
  try { return await fs.readFile(cached); } catch { /* 首次访问时生成 */ }
  const existing = thumbnailJobs.get(mediaId);
  if (existing) return existing;
  const job = (async () => {
    await acquireThumbnailSlot();
    try {
      try { return await fs.readFile(cached); } catch { /* 另一个进程尚未生成 */ }
      const failures: string[] = [];
      const directlySupported = DIRECT_IMAGE_EXTENSIONS.has(media.extension);
      const electronDecoder = () => decodeStillImage(source);
      const shellDecoder = () => decodeShellThumbnail(source);
      let data = await tryThumbnailDecoder(directlySupported ? 'Electron' : 'Windows Shell', directlySupported ? electronDecoder : shellDecoder, failures);
      if (!data) data = await tryThumbnailDecoder(directlySupported ? 'Windows Shell' : 'Electron', directlySupported ? shellDecoder : electronDecoder, failures);
      if (!data) throw new Error(`系统无法生成缩略图（${failures.join('；')}）`);
      await fs.mkdir(cacheDirectory, { recursive: true });
      const temporary = `${cached}.${randomUUID()}.tmp`;
      await fs.writeFile(temporary, data, { flag: 'wx' });
      await fs.rename(temporary, cached).catch(async (error) => { await fs.rm(temporary, { force: true }); throw error; });
      return data;
    } finally { releaseThumbnailSlot(); }
  })();
  thumbnailJobs.set(mediaId, job);
  try { return await job; } finally { thumbnailJobs.delete(mediaId); }
}

export interface ParsedMediaUrl { mediaId: number; action: 'thumbnail' }

export function parseMediaUrl(input: string): ParsedMediaUrl | null {
  try {
    const url = new URL(input);
    if (url.protocol !== 'album-media:' || url.hostname !== 'media') return null;
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length !== 2) return null;
    const mediaId = Number(segments[0]); const action = segments[1];
    if (!Number.isSafeInteger(mediaId) || mediaId <= 0 || action !== 'thumbnail') return null;
    return { mediaId, action };
  } catch { return null; }
}

function placeholder(mediaType: 'image' | 'video', extension: string): Response {
  const label = extension.replace(/^\./, '').toLocaleUpperCase() || (mediaType === 'video' ? 'VIDEO' : 'IMAGE');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><rect width="100%" height="100%" fill="#e7ebe7"/><circle cx="240" cy="165" r="42" fill="#d2ddd4"/><text x="240" y="173" text-anchor="middle" font-family="Segoe UI" font-size="14" fill="#607066">${label}</text><text x="240" y="235" text-anchor="middle" font-family="Microsoft YaHei" font-size="13" fill="#7d8981">系统无法生成预览</text></svg>`;
  return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'private, max-age=60', 'Access-Control-Allow-Origin': '*' } });
}

export async function serveMedia(request: Request, repository: RepositoryService): Promise<Response> {
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('不支持的请求方法', { status: 405, headers: { Allow: 'GET, HEAD' } });
    // 直接读取已打开仓库，避免每个缩略图请求都额外查询布局恢复表。
    const repositoryRoot = repository.path;
    const parsed = parseMediaUrl(request.url);
    if (!parsed) return new Response('无效媒体地址', { status: 400 });
    const { mediaId } = parsed;
    const stored = repository.db.pathsForMedia(mediaId)[0];
    const media = repository.db.getMedia(mediaId);
    if (!stored || !media) return new Response('媒体不存在', { status: 404 });
    const absolute = resolveInside(repositoryRoot, fromRepositoryPath(stored.relativePath));
    try {
      const data = await createThumbnail(repository, media, absolute);
      const body = new Uint8Array(data.length); body.set(data);
      const headers = { 'Content-Type': 'image/jpeg', 'Content-Length': String(data.length), 'Cache-Control': 'private, max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*' };
      return new Response(request.method === 'HEAD' ? null : body, { headers });
    } catch (error) {
      console.warn(`缩略图生成失败 media=${mediaId} format=${media.extension} path=${stored.relativePath}:`, error);
      return placeholder(media.mediaType, media.extension);
    }
  } catch (error) {
    console.warn('媒体协议响应失败：', error);
    return new Response('媒体文件不可用', { status: 404 });
  }
}
