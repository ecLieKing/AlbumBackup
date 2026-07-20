import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';

const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;

export const SUPPORTED_EXTENSIONS = new Map<string, 'image' | 'video'>([
  ['.jpg', 'image'], ['.jpeg', 'image'], ['.png', 'image'], ['.gif', 'image'],
  ['.webp', 'image'], ['.heic', 'image'], ['.heif', 'image'],
  ['.mp4', 'video'], ['.mov', 'video'], ['.3gp', 'video'], ['.webm', 'video'],
]);

/** 清理来自手机的不可信文件名，避免路径穿越和 Windows 保留名。 */
export function sanitizeFileName(input: string, fallback = '未命名文件'): string {
  let name = path.win32.basename(input.normalize('NFC')).replace(INVALID_CHARS, '_').replace(/[ .]+$/g, '');
  if (!name || name === '.' || name === '..') name = fallback;
  if (RESERVED_NAMES.test(name)) name = `_${name}`;
  if (name.length > 180) {
    const ext = path.extname(name).slice(0, 20);
    name = `${name.slice(0, Math.max(1, 180 - ext.length))}${ext}`;
  }
  return name;
}

export function sanitizeFolderName(input: string, suffix: string): string {
  const clean = sanitizeFileName(input, '设备').replace(/\.[^.]*$/, '').slice(0, 80);
  return `${clean}_${suffix}`;
}

/** 将相对路径解析到仓库内；任何越界路径都会被拒绝。 */
export function resolveInside(root: string, relativePath: string): string {
  if (path.isAbsolute(relativePath)) throw new Error('不允许使用绝对仓库路径');
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(root, relativePath);
  const prefix = `${resolvedRoot}${path.sep}`.toLocaleLowerCase('en-US');
  if (resolved.toLocaleLowerCase('en-US') !== resolvedRoot.toLocaleLowerCase('en-US') &&
      !resolved.toLocaleLowerCase('en-US').startsWith(prefix)) {
    throw new Error('路径超出备份仓库');
  }
  return resolved;
}

export function toRepositoryPath(relativePath: string): string {
  return relativePath.split(path.sep).join('/');
}

export function fromRepositoryPath(relativePath: string): string {
  return relativePath.split('/').join(path.sep);
}

export async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  const stream = createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
  if (signal) signal.addEventListener('abort', () => stream.destroy(new Error('操作已取消')), { once: true });
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const handle = await fs.open(temporary, 'wx');
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, filePath);
}

export async function pathExists(filePath: string): Promise<boolean> {
  try { await fs.access(filePath); return true; } catch { return false; }
}

export async function setReadonly(filePath: string, readonly: boolean): Promise<void> {
  await fs.chmod(filePath, readonly ? 0o444 : 0o666);
}

export function mediaTypeForName(name: string): 'image' | 'video' | null {
  return SUPPORTED_EXTENSIONS.get(path.extname(name).toLocaleLowerCase('en-US')) ?? null;
}

export function extensionForName(name: string): string {
  return path.extname(name).toLocaleLowerCase('en-US');
}

export function appendHashToName(fileName: string, hash: string, length = 8): string {
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  return `${stem}__${hash.slice(0, length)}${ext}`;
}
