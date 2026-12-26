import fs from 'node:fs';

const boxes = new WeakMap();

/**
 * 测试收尾时先关掉还开着的库和子进程，再删临时目录。
 * node:test 的 after 按登记顺序执行；先登记删除的话，Windows 上文件还开着就会删失败，
 * 后面的关闭也不会再跑，子进程会一直占着，整个测试文件停住。
 */
export function cleanup(t) {
  const existing = boxes.get(t);
  if (existing) return existing;
  const stops = [];
  const dirs = [];
  const box = {
    stop(fn) { stops.push(fn); },
    dir(dir) { dirs.push(dir); return dir; },
  };
  boxes.set(t, box);
  t.after(async () => {
    for (const stop of stops) await stop();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return box;
}
