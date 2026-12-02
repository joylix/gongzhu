/**
 * 测试环境补丁。
 *
 * Node 26 自带一个实验性的 `localStorage` 全局 getter，但在未提供
 * `--localstorage-file` 时返回 `undefined`。它会让 happy-dom 的
 * `Storage` 无法挂到全局，导致依赖 `localStorage` 的测试在 Node 26 下失败。
 * 这里只在全局缺失时补上 happy-dom 的实现，不改变浏览器行为。
 */

import { Window } from 'happy-dom';

const storageNames = ['localStorage', 'sessionStorage'] as const;
const storageHost = new Window();

for (const name of storageNames) {
  if (typeof window === 'undefined') continue;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  // 不读取 Node 的 getter，避免触发“localStorage is not available”实验警告。
  if (descriptor && 'value' in descriptor && descriptor.value) continue;
  const browserStorage = storageHost[name];
  if (!browserStorage) continue;
  Object.defineProperty(globalThis, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: browserStorage,
  });
}
