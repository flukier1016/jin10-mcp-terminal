import http from 'node:http';

/** 把一个 express 应用挂到随机端口；测试结束自动关闭并掐断残留连接。 */
export async function listen(t, app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

/** 打开一条 SSE 连接，边收边解析。events 会持续增长，until(条件) 等到条件成立为止。 */
export async function openStream(url, headers = {}) {
  const ac = new AbortController();
  const res = await fetch(url, { signal: ac.signal, headers });
  const events = [];
  const waiting = new Set();
  const reading = (async () => {
    let buffer = '';
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const frames = buffer.split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (data) events.push(JSON.parse(data));
      }
      for (const check of waiting) check();
    }
  })().catch(() => undefined);
  return {
    res,
    events,
    of: (type) => events.filter((e) => e.type === type),
    until: (condition, ms = 3_000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待超时，已收到 ${events.map((e) => e.type).join(' ')}`)), ms);
      const check = () => {
        if (!condition(events)) return;
        clearTimeout(timer);
        waiting.delete(check);
        resolve(events);
      };
      waiting.add(check);
      check();
    }),
    async close() {
      ac.abort();
      await reading;
    },
  };
}

export const until = async (check, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 5));
  }
};
