import { TOPICS, type TopicGroup } from '../core/topics.js';
import { ResearchMatrix } from './store.js';

/** 每类主题三种观点，措辞照研报的写法，好让抽取、标签和检索都走真实的流程。 */
const VIEWS: Record<TopicGroup, Array<[title: string, conclusion: string]>> = {
  commodity: [
    ['短期偏强，回调是布局机会', '库存回落、需求改善，{}短期仍有上行空间，建议逢低增持，跌破关键支撑再减仓。'],
    ['进入震荡，等待新的方向', '多空因素大致抵消，{}未来一个季度大概率区间震荡，维持中性，重点看库存和持仓。'],
    ['供给恢复，上方承压', '供给恢复快于需求，{}中长期价格承压，建议低配，等库存拐点出现再调整仓位。'],
  ],
  fx: [
    ['利差收窄，短期看多', '利差和资金流向都在改善，{}短期偏乐观，回调可以分批增持，注意央行表态的扰动。'],
    ['区间波动，先控制仓位', '方向性因素不足，{}本季度以区间波动为主，维持中性，用期权控制尾部风险。'],
    ['增长走弱，汇率承压', '增长动能回落而外部利率仍高，{}中长期面临下行压力，建议低配并做好对冲。'],
  ],
  rates: [
    ['宽松路径更清晰，利好久期', '通胀回落让政策空间变大，{}相关资产短期受益，建议增持中长端，留意供给节奏。'],
    ['按兵不动仍是基准情形', '数据还不足以支持转向，{}本季度大概率按兵不动，维持中性久期，等下一次会议。'],
    ['通胀粘性仍在，宽松推迟', '服务价格回落缓慢，{}中长期利率难以快速下行，债市承压，建议低配长端。'],
  ],
  equity: [
    ['盈利改善，估值仍有支撑', '盈利预期上调、资金回流，{}短期看多，建议超配盈利确定性高的方向。'],
    ['轮动加快，指数以震荡为主', '估值和盈利的力量大致相当，{}本季度以震荡为主，维持中性，重结构、轻指数。'],
    ['盈利下修，反弹宜减仓', '盈利预期仍在下调，{}中长期承压，建议减持高估值板块，等下修结束再回来。'],
  ],
  macro: [
    ['边际改善，受益方向在扩散', '高频数据边际改善，{}这条主线短期利好风险资产，建议增持受益最直接的方向。'],
    ['影响偏中性，等下一次数据', '正反两方面的影响接近，{}对市场的净影响有限，本季度维持中性判断。'],
    ['扰动加大，风险资产承压', '不确定性上升，{}中长期可能压制风险偏好，建议低配高波动资产，留足现金。'],
  ],
};
const SOURCES = ['report:ib', 'report:am', 'article', 'daily', 'report:company'];
const HOUR = 3_600_000;

/**
 * 演示用的研究库，只在内存里。
 *
 * 演示模式不能打开真实的库：页面标着 DEMO，给人看的却会是付费内容，打开时还会把旧库升级。
 */
export function demoMatrix(now = Date.now()): ResearchMatrix {
  const matrix = new ResearchMatrix(':memory:');
  TOPICS.forEach((topic, t) => {
    VIEWS[topic.group].forEach(([view, conclusion], v) => {
      const n = t * 3 + v;
      const id = String(n + 1);
      const source = SOURCES[n % SOURCES.length]!;
      const title = `${source === 'report:company' ? `示例公司${(n % 4) + 1}：` : ''}${topic.label}${view}（演示）`;
      const time = new Date(now - n * 7 * HOUR).toISOString();
      const key = matrix.upsertWisburgItem(source, { id, title, time, summary: '演示数据，内容是虚构的，不构成投资建议。' });
      if (n % 6 === 5) return; // 留几篇只有元数据的，和真实的库一样
      matrix.upsertDetail(key, {
        id,
        title,
        time,
        content: `## 结论\n${conclusion.replace('{}', topic.label)}\n\n## 说明\n演示数据，内容是虚构的，用来展示检索、筛选和二维矩阵，不构成投资建议。`,
        fields: {},
      });
    });
  });
  for (const source of SOURCES) {
    matrix.saveSyncState({ ...matrix.getSyncState(source), completed: true, pages: 1, calls: 1, lastSyncedAt: now });
  }
  return matrix;
}
