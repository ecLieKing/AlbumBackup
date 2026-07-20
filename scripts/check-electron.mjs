import { spawn } from 'node:child_process';
import path from 'node:path';

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
const packagedExecutable = process.argv[2] ? path.resolve(process.argv[2]) : null;
const executable = packagedExecutable ?? path.resolve('node_modules/electron/dist/electron.exe');
const arguments_ = packagedExecutable ? ['--remote-debugging-port=9333'] : ['.', '--remote-debugging-port=9333'];
const electron = spawn(executable, arguments_, { cwd: packagedExecutable ? path.dirname(packagedExecutable) : process.cwd(), windowsHide: true, env: environment, stdio: ['ignore', 'ignore', 'pipe'] });
let errors = '';
electron.stderr.on('data', (chunk) => { errors += chunk.toString('utf8'); });
try {
  await sleep(3_000);
  const check = spawn(process.execPath, ['scripts/check-preview.mjs', '9333'], { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; let checkErrors = '';
  check.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); }); check.stderr.on('data', (chunk) => { checkErrors += chunk.toString('utf8'); });
  const code = await new Promise((resolve) => check.once('exit', resolve));
  if (code !== 0) throw new Error(checkErrors || `验收脚本退出码 ${code}`);
  process.stdout.write(output);
} finally {
  electron.kill(); await sleep(500);
  if (errors.trim()) process.stderr.write(errors);
}
