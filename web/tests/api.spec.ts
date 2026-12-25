import { describe, expect, it, vi } from 'vitest';
import { ApiError, api, matrix, research, setScope, topics } from '../src/lib/api';
import { advance, apiError, coverage, freezeTime, stubApi } from './support';

const failure = async (request: Promise<unknown>): Promise<ApiError> => {
  const error = await request.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
};

const html = (status: number) => new Response('<html>502 Bad Gateway</html>', { status });

describe('接口返回', () => {
  it('成功时拆掉信封，只给数据', async () => {
    stubApi(() => [{ code: 'XAUUSD', name: '现货黄金' }]);
    expect(await api.codes()).toEqual([{ code: 'XAUUSD', name: '现货黄金' }]);
  });

  it('服务端报错时带出原话和类别', async () => {
    stubApi(() => apiError(504, '数据源响应超时，请稍后再试', 'timeout'));
    expect(await failure(api.flash())).toMatchObject({ message: '数据源响应超时，请稍后再试', kind: 'timeout' });
  });

  it('状态码是 200 但信封里说失败，同样算失败', async () => {
    stubApi(() => apiError(200, '今日额度已用完', 'rate_limit'));
    expect((await failure(api.flash())).kind).toBe('rate_limit');
  });

  it('错误信封里没写原因时，至少给出状态码', async () => {
    stubApi(() => Response.json({ ok: false }, { status: 503 }));
    expect((await failure(api.flash())).message).toContain('503');
  });

  it.each([
    ['普通查询', () => api.flash()],
    ['切换范围', () => setScope('core')],
  ])('%s遇到反向代理返回的网页错误页，也归成同一种错误', async (_name, request) => {
    stubApi(() => html(502));
    const error = await failure(request());
    expect(error.kind).toBe('parse');
    expect(error.message).toContain('502');
  });

  it('主动取消的请求立刻结束', async () => {
    stubApi(() => new Promise(() => undefined));
    const ac = new AbortController();
    const request = api.flash(undefined, ac.signal);
    ac.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  });

  const outcome = (request: Promise<unknown>) => {
    const seen = { kind: 'pending', message: '' };
    void request.catch((e: ApiError) => Object.assign(seen, { kind: e.kind, message: e.message }));
    return seen;
  };

  it.each([
    ['普通查询', 25_000, () => api.flash()],
    ['切换范围', 25_000, () => setScope('core')],
    ['主题要问好几处，多等一会儿', 60_000, () => topics.feed('gold')],
    ['公司名单也是', 60_000, () => topics.companies()],
  ])('一直没有回应就算失败，不让页面永远转圈：%s', async (_name, limit, request) => {
    freezeTime();
    stubApi(() => new Promise(() => undefined));
    const result = outcome(request());
    await advance(limit - 1);
    expect(result.kind).toBe('pending');
    await advance(1);
    expect(result).toEqual({ kind: 'timeout', message: '等了太久没有回应，请稍后重试' });
  });

  it('说了有内容、正文却一直不来，也算超时，不说成“解析失败”', async () => {
    freezeTime();
    // 真的 fetch 被取消时，读到一半的正文会跟着报错
    stubApi((_url, init) => {
      const body = new ReadableStream({
        start: (stream) => init!.signal!.addEventListener('abort', () => stream.error(new Error('aborted'))),
      });
      return new Response(body);
    });
    const result = outcome(api.flash());
    await advance(25_000);
    expect(result.kind).toBe('timeout');
  });

  it('按时回来的，之后不再有动静', async () => {
    freezeTime();
    stubApi(() => []);
    await api.codes();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('请求地址', () => {
  const pathOf = async (request: () => Promise<unknown>): Promise<string> => {
    const calls = stubApi(() => null);
    await request();
    return `${calls[0]!.pathname}${calls[0]!.search}`;
  };

  it('没给的参数不出现在地址里', async () => {
    expect(await pathOf(() => api.flash())).toBe('/api/flash');
    expect(await pathOf(() => api.flash('1753243200000'))).toBe('/api/flash?cursor=1753243200000');
    expect(await pathOf(() => api.searchNews('黄金', ''))).toBe(`/api/news/search?keyword=${encodeURIComponent('黄金')}`);
    expect(await pathOf(() => matrix.search({ q: '', limit: 30, offset: 0 }))).toBe('/api/matrix/search?limit=30&offset=0');
  });

  it('矩阵检索把公司、期限和地区作为单独的条件', async () => {
    const calls = stubApi(() => ({ items: [], total: 0 }));
    await matrix.search({ company: '英伟达', horizon: '短期', region: '美国' });
    expect(Object.fromEntries(calls[0]!.searchParams)).toEqual({ company: '英伟达', horizon: '短期', region: '美国' });
  });

  it('路径里的特殊字符会转义', async () => {
    expect(await pathOf(() => api.kline('A/B', 50))).toBe('/api/kline/A%2FB?count=50');
    expect(await pathOf(() => matrix.document('report:1'))).toBe('/api/matrix/document/report%3A1');
    expect(await pathOf(() => topics.feed('custom', 'AT&T'))).toBe('/api/topic/custom?q=AT%26T');
    expect(await pathOf(() => research.report('ib', '7#1'))).toBe('/api/research/report/ib/7%231');
  });

  it('切换范围用 POST 提交', async () => {
    const seen: RequestInit[] = [];
    stubApi((_url, init) => {
      seen.push(init!);
      return coverage({ scope: 'core' });
    });
    expect((await setScope('core')).scope).toBe('core');
    expect(seen[0]).toMatchObject({ method: 'POST', body: '{"scope":"core"}' });
  });

  it('前后端分开部署时，请求发到配置的地址', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.example.com/');
    vi.resetModules();
    const { apiUrl } = await import('../src/lib/runtime');
    expect(apiUrl('/flash')).toBe('https://api.example.com/api/flash');
    expect(apiUrl('flash')).toBe('https://api.example.com/api/flash');
  });
});
