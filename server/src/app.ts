import path from 'node:path';
import compression from 'compression';
import express, { type Express, type RequestHandler } from 'express';

import { config } from './config.js';
import type { StreamBus } from './core/bus.js';
import { VisitorLimiter } from './core/limiter.js';
import type { QuotaLedger } from './core/quota.js';
import type { Scheduler } from './core/scheduler.js';
import { securityHeaders } from './core/security.js';
import type { ResearchMatrix } from './matrix/store.js';
import type { Jin10Service } from './mcp/jin10.js';
import type { WisburgService } from './mcp/wisburg.js';
import { createApiRouter } from './routes/api.js';
import { HttpError, errorHandler, guardWith, notFound } from './routes/http.js';
import { createMatrixRouter } from './routes/matrix.js';
import { createReportRouter } from './routes/report.js';
import { createResearchRouter } from './routes/research.js';
import { createStreamRouter } from './routes/stream.js';
import { createTopicRouter } from './routes/topic.js';

export interface AppDeps {
  jin10: Jin10Service;
  ledger: QuotaLedger;
  scheduler: Scheduler;
  bus: StreamBus;
  /** 打不开时为 null：研究矩阵停用，行情照常。 */
  matrix: ResearchMatrix | null;
  wisburg: { service: WisburgService; ledger: QuotaLedger } | null;
  /** 前端构建产物目录。 */
  webDist: string;
  log: (msg: string) => void;
}

/** 组装 HTTP 层。不监听端口、不连上游，测试里可以直接挂上假的数据源。 */
export function createApp({ jin10, ledger, scheduler, bus, matrix, wisburg, webDist, log }: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.proxyHops);
  app.use(securityHeaders);

  // SSE 必须绕过压缩，否则事件会被 gzip 缓冲住失去实时性
  app.use(
    compression({
      filter: (req, res) => (req.path.startsWith('/api/stream') ? false : compression.filter(req, res)),
    }),
  );
  if (config.corsOrigins.length) app.use(cors(config.corsOrigins));
  app.use(express.json({ limit: '64kb' }));

  // 一个访客一天最多用掉手动查询额度的三分之一。两个上游各算各的账，主题页两边都查，两边都算
  const limiterFor = (budget: number) => new VisitorLimiter({ perDay: Math.max(1, Math.ceil(budget / 3)) });
  const jin10Limit = limiterFor(ledger.budget * (config.quota.onDemandRatio || 1));
  const wisburgLimit = limiterFor(wisburg?.ledger.budget ?? 0);
  const guard = guardWith(jin10Limit);
  const wisburgGuard = guardWith(wisburgLimit);
  const topicGuard = wisburg ? guardWith(jin10Limit, wisburgLimit) : guard;

  // 行情类接口的内容时刻在变，默认不许任何中间层缓存；需要缓存的路由自己改写
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', createStreamRouter(bus, scheduler, guard));
  app.use('/api', createReportRouter(scheduler, wisburg?.service ?? null, wisburgGuard));
  app.use('/api', createTopicRouter(jin10, wisburg?.service ?? null, scheduler, topicGuard));
  app.use(
    '/api/matrix',
    createMatrixRouter(matrix, {
      publicContent: config.matrix.publicContent,
      adminToken: config.matrix.adminToken,
    }),
  );
  app.use(
    '/api/research',
    wisburg
      ? createResearchRouter(wisburg.service, wisburg.ledger, wisburgGuard)
      : () => {
          throw new HttpError(410, 'retired', '智堡实时连接已关闭；历史缓存请使用 /api/matrix');
        },
  );
  app.use('/api', createApiRouter({ jin10, scheduler, guard, log, wisburg: wisburg !== null, matrix: matrix !== null }));
  app.use('/api', () => {
    throw notFound('没有这个接口');
  });

  // 生产环境由同一进程托管前端构建产物，Railway 上只需要一个服务
  app.use('/assets', express.static(path.join(webDist, 'assets'), { maxAge: '1y', immutable: true, index: false }));
  // 发新版后旧页面会来要已经不存在的脚本；回首页内容会被当成脚本执行而报错，不如老实说没有
  app.use('/assets', (_req, res) => void res.status(404).type('text/plain').send('文件不存在'));
  app.use(
    express.static(webDist, {
      maxAge: '1h',
      index: false,
      // 页面本身每次都要核对，否则发新版后会拿着旧页面去找已经不存在的脚本
      setHeaders: (res, file) => void (file.endsWith('.html') && res.setHeader('Cache-Control', 'no-cache')),
    }),
  );
  app.get(/.*/, (_req, res) => {
    // 写成相对 root 的形式：给绝对路径的话，部署目录里只要有一层以点开头，整个首页就会是 404
    res.sendFile('index.html', { root: webDist }, (err) => {
      if (err && !res.headersSent) res.status(404).type('text/plain').send('前端尚未构建，请先执行 npm run build');
    });
  });

  app.use(errorHandler(log));
  return app;
}

/** 前后端分开部署时的跨域许可。同源部署不配置，浏览器自然会拦住别的网站。 */
function cors(origins: string[]): RequestHandler {
  const allowAll = origins.includes('*');
  return (req, res, next) => {
    // 响应随来源变化，没带来源的请求也要声明，否则共享缓存会把不带许可的那份发给所有人
    if (!allowAll) res.vary('Origin');
    const origin = req.headers.origin?.replace(/\/+$/, '');
    const allowed = allowAll ? '*' : origin && origins.includes(origin) ? origin : '';
    if (allowed) {
      res.setHeader('Access-Control-Allow-Origin', allowed);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    }
    if (req.method === 'OPTIONS') return void res.sendStatus(allowed ? 204 : 403);
    next();
  };
}
