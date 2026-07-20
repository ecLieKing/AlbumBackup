import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { CancelResult, DeviceFolder, MediaObject, PortableDevice } from '../shared/types.js';

interface RpcResponse { id?: number; event?: string; result?: unknown; error?: { message?: string }; data?: unknown }

export class WpdClient extends EventEmitter {
  private process: ChildProcessWithoutNullStreams | null = null;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(reason: Error): void; timer: NodeJS.Timeout }>();

  constructor(private readonly executablePath: string) { super(); }

  async start(): Promise<void> {
    if (this.process) return;
    const child = spawn(this.executablePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.process = child;
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    child.stderr.on('data', (chunk: Buffer) => this.emit('log', chunk.toString('utf8').trim()));
    child.once('error', (error) => {
      if (this.process !== child) return;
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
      this.pending.clear(); this.emit('error', error); this.process = null;
    });
    child.once('exit', (code) => {
      if (this.process !== child) return;
      const error = new Error(`WPD 辅助进程已退出（代码 ${code ?? '未知'}）`);
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
      this.pending.clear(); this.process = null;
    });
    await this.request('ping', {}, 10_000);
  }

  stop(): void { this.process?.kill(); this.process = null; }

  async restart(): Promise<void> {
    const child = this.process;
    if (child) {
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill();
      });
      if (this.process === child) this.process = null;
    }
    this.buffer = Buffer.alloc(0);
    await this.start();
  }

  async listDevices(): Promise<PortableDevice[]> {
    return await this.request('listDevices', {}) as PortableDevice[];
  }

  async listFolders(deviceId: string): Promise<DeviceFolder[]> {
    return await this.request('listFolders', { deviceId }, 60_000) as DeviceFolder[];
  }

  async enumerateMedia(deviceId: string, folderIds: string[], taskId: string): Promise<MediaObject[]> {
    return await this.request('enumerateMedia', { deviceId, folderIds, taskId }, 10 * 60_000) as MediaObject[];
  }

  async transfer(deviceId: string, objectId: string, targetPath: string, taskId: string): Promise<{ bytesWritten: number }> {
    return await this.request('transfer', { deviceId, objectId, targetPath, taskId }, 60 * 60_000) as { bytesWritten: number };
  }

  async cancel(taskId: string): Promise<CancelResult> {
    return await this.request('cancel', { taskId }, 10_000) as CancelResult;
  }

  async setFileTimes(entries: Array<{ path: string; createdAt: string; modifiedAt: string; directory: boolean }>): Promise<void> {
    if (!entries.length) return;
    await this.request('setFileTimes', { entries }, 60_000);
  }

  private request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    const child = this.process;
    if (!child) return Promise.reject(new Error('WPD 辅助进程尚未启动'));
    const id = this.nextId++;
    const body = Buffer.from(JSON.stringify({ id, method, params }), 'utf8');
    const header = Buffer.allocUnsafe(4); header.writeUInt32LE(body.length, 0);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`WPD 请求超时：${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(Buffer.concat([header, body]));
    });
  }

  private consume(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32LE(0);
      if (size > 64 * 1024 * 1024) { this.emit('error', new Error('WPD 响应超过安全上限')); this.stop(); return; }
      if (this.buffer.length < size + 4) return;
      const body = this.buffer.subarray(4, size + 4); this.buffer = this.buffer.subarray(size + 4);
      try {
        const message = JSON.parse(body.toString('utf8')) as RpcResponse;
        if (message.event) { this.emit(message.event, message.data); continue; }
        if (message.id === undefined) continue;
        const item = this.pending.get(message.id); if (!item) continue;
        clearTimeout(item.timer); this.pending.delete(message.id);
        if (message.error) item.reject(new Error(message.error.message ?? 'WPD 操作失败')); else item.resolve(message.result);
      } catch (error) { this.emit('error', error); }
    }
  }
}

export function resolveWpdHelperPath(appPath: string, isPackaged: boolean, resourcesPath: string): string {
  return isPackaged ? path.join(resourcesPath, 'native', 'wpd-helper.exe') : path.join(appPath, 'dist', 'native', 'wpd-helper.exe');
}
