import { Router } from 'express';
import type { Scheduler } from '../core/scheduler.js';
import type { WisburgService } from '../mcp/wisburg.js';
import { buildReport, renderHtml, renderMarkdown, bjFileStamp } from '../core/report.js';
import { TtlCache } from '../core/cache.js';
import { charged, flagOf, intOf, oneOf, type Guard } from './http.js';

const RESEARCH_TTL = 180_000;

/**
 * 一键导出市场日报。
 *
 * 行情/日历/快讯/资讯全部取自调度器内存快照，**生成报告不消耗任何金十额度**。
 * 只有 ?research=1 才会额外打 2 次智堡调用（并带 3 分钟缓存）。
 */
export function createReportRouter(scheduler: Scheduler, wisburg: WisburgService | null, guard: Guard): Router {
  const router = Router();
  const cache = new TtlCache();

  router.get('/report', async (req, res) => {
    const format = oneOf(req.query.format, ['html', 'md', 'markdown', 'json'], 'html', 'format');
    const scheme = oneOf(req.query.scheme, ['cn', 'western'], 'cn', 'scheme');
    const data = buildReport(scheduler, {
      flashLimit: intOf(req.query.flash, 40, 1, 200),
      newsLimit: intOf(req.query.news, 10, 0, 50),
      minStar: intOf(req.query.star, 0, 0, 5),
    });

    if (flagOf(req.query.research) && wisburg) {
      const cached = <T>(key: string, load: () => Promise<T>) =>
        cache.wrap(key, RESEARCH_TTL, () => charged(guard, req, load));
      // 智堡拿不到不影响报告主体，但要在报告里写明少了哪一块
      const [feed, daily] = await Promise.allSettled([
        cached('feed', () => wisburg.listFeed({ first: 8 })),
        cached('daily', () => wisburg.listMarketDaily({ first: 3 })),
      ]);
      data.research = {
        feed: feed.status === 'fulfilled' ? feed.value.items : [],
        daily: daily.status === 'fulfilled' ? daily.value.items : [],
        missing: [
          ...(daily.status === 'rejected' ? ['市场日报'] : []),
          ...(feed.status === 'rejected' ? ['投研资讯流'] : []),
        ],
      };
    }

    const stamp = bjFileStamp();
    const disposition = flagOf(req.query.download) ? 'attachment' : 'inline';
    const attach = (ext: string) =>
      // filename* 用 RFC 5987 编码，中文文件名在各浏览器才不会乱码
      `${disposition}; filename="market-report-${stamp}.${ext}"; filename*=UTF-8''${encodeURIComponent(`市场日报-${stamp}`)}.${ext}`;

    if (format === 'json') {
      res.setHeader('Content-Disposition', attach('json'));
      return res.json({ ok: true, data });
    }
    if (format === 'html') {
      res.type('text/html; charset=utf-8').setHeader('Content-Disposition', attach('html'));
      return res.send(renderHtml(data, scheme));
    }
    res.type('text/markdown; charset=utf-8').setHeader('Content-Disposition', attach('md'));
    return res.send(renderMarkdown(data));
  });

  return router;
}
