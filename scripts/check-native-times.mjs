import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WpdClient } = require('../dist/main/main/wpd-client.js');
const directory = await mkdtemp(path.join(os.tmpdir(), 'album-native-time-'));
const file = path.join(directory, '日期测试.txt');
const expected = '2019-02-03T04:05:06.789Z';
const client = new WpdClient(path.resolve('dist/native/wpd-helper.exe'));
try {
  await writeFile(file, 'time-test'); await client.start();
  await client.setFileTimes([{ path: file, createdAt: expected, modifiedAt: expected, directory: false }]);
  const result = await stat(file); const expectedMs = Date.parse(expected);
  if (Math.abs(result.birthtimeMs - expectedMs) > 2 || Math.abs(result.mtimeMs - expectedMs) > 2) throw new Error(`日期恢复不一致：${result.birthtime.toISOString()} / ${result.mtime.toISOString()}`);
  console.log(JSON.stringify({ creationTime: result.birthtime.toISOString(), modifiedTime: result.mtime.toISOString(), expected }));
} finally {
  client.stop(); await rm(directory, { recursive: true, force: true });
}
