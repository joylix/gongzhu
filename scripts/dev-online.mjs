/**
 * 一条命令同时启动联机服务端与 Vite 前端。
 *
 * 用法：npm run dev:online
 * 单独启动前端仍可用 npm run dev。
 */

import { spawn } from 'node:child_process';

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const children = [];
let shuttingDown = false;

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM');
  }
  process.exit(code);
}

function start(args, label) {
  const child = spawn(npm, args, {
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  });
  children.push(child);
  child.on('error', (error) => {
    console.error(`[${label}] 启动失败：${error.message}`);
    shutdown(1);
  });
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    if (signal) {
      console.error(`[${label}] 被信号 ${signal} 终止`);
      shutdown(1);
      return;
    }
    if (code !== 0) {
      console.error(`[${label}] 退出，代码 ${code}`);
      shutdown(code ?? 1);
    }
  });
  return child;
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

start(['run', 'server'], 'server');
start(['run', 'dev'], 'web');

console.log('联机开发模式：前端与 WebSocket 服务端同时启动。');
console.log('前端地址以 Vite 输出为准；服务端默认 ws://127.0.0.1:8787/ws。');
