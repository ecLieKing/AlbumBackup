import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const port = Number(process.argv[2] ?? 9333);
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

let pages;
for (let attempt = 0; attempt < 30; attempt += 1) {
  try {
    pages = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json());
    if (pages.length) break;
  } catch { /* 等待 Electron 调试端口 */ }
  await sleep(250);
}

const page = pages?.find((item) => item.type === 'page');
if (!page) throw new Error('未找到 Electron 调试页面');
const socket = new WebSocket(page.webSocketDebuggerUrl);
let nextId = 0;
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });

function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    const handler = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) return;
      socket.removeEventListener('message', handler);
      if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result);
    };
    socket.addEventListener('message', handler);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

const artifactDirectory = path.join(os.tmpdir(), 'local-album-backup-check');
await mkdir(artifactDirectory, { recursive: true });
const screenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
await writeFile(path.join(artifactDirectory, 'nav-icons.png'), Buffer.from(screenshot.data, 'base64'));
// BrowserWindow 的受支持最小宽度是 980px，按真实最小窗口尺寸验收。
await call('Emulation.setDeviceMetricsOverride', { width: 980, height: 700, deviceScaleFactor: 1, mobile: false });
const narrowScreenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
await writeFile(path.join(artifactDirectory, 'nav-icons-narrow.png'), Buffer.from(narrowScreenshot.data, 'base64'));
await call('Emulation.clearDeviceMetricsOverride');
await call('Runtime.evaluate', { expression: "document.querySelectorAll('.nav-item')[3]?.click()" });
await sleep(500);
const settingsScreenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
await writeFile(path.join(artifactDirectory, 'migration-settings.png'), Buffer.from(settingsScreenshot.data, 'base64'));
await call('Runtime.evaluate', { expression: "document.querySelectorAll('.nav-item')[1]?.click()" });
await sleep(12_000);
// 连续滚动并触发哨兵加载，确认图库不再停在旧版的 300 项上限。
for (let index = 0; index < 4; index += 1) {
  await call('Runtime.evaluate', { expression: "document.querySelector('.library-loader')?.scrollIntoView({ block: 'end' })" });
  await sleep(1_500);
}
const expression = `JSON.stringify({
  cards: document.querySelectorAll('.media-card').length,
  images: [...document.querySelectorAll('.media-card img')].slice(0, 20).map((image) => ({
    complete: image.complete,
    width: image.naturalWidth,
    height: image.naturalHeight,
    src: image.src
  })),
  fallbacks: document.querySelectorAll('.thumb-unavailable').length,
  previewElements: document.querySelectorAll('.preview-card,.preview-stage,.preview-backdrop').length,
  summary: document.querySelector('.library-summary')?.textContent
})`;
const result = await call('Runtime.evaluate', { expression, returnByValue: true });
console.log(result.result.value);
socket.close();
