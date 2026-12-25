import { HTML_TAG } from '../core/html.js';
import { firstChars } from '../core/text.js';
import { FOREIGN, NOT_DATE, TOPICS, TOPIC_BY_KEY, extractCompanies, topicHits } from '../core/topics.js';

export interface MatrixTag {
  dimension: 'topic' | 'group' | 'company' | 'stance' | 'horizon' | 'region';
  value: string;
  score: number;
}

export interface MatrixAnalysis {
  conclusion: string;
  tags: MatrixTag[];
}

const CONCLUSION_HEADINGS = [
  '陈述总结',
  '结论',
  '核心结论',
  '投资结论',
  '评级与目标价',
  '核心观点',
  '投资要点',
  '主要观点',
  '摘要',
  'summary',
  'conclusion',
  'key takeaways',
] as const;

/** 这些小节不是观点，不能拿来充当结论。 */
const CAVEAT = '风险(?:提示|因素|揭示)(?:[及与和、].{2,6})?|免责声明|事实依据';
const CAVEAT_ALONE = new RegExp(`^((?:${CAVEAT})[：:]?)\\n+`, 'gm');
const CAVEAT_PART = new RegExp(`^(?:.{0,12}\\n)?(?:事实依据|(?:${CAVEAT})\\s*(?:[：:\\n]|$))`);

/** 结论的标题下面马上就是别的小节，说明结论那一节是空的。 */
const OTHER_SECTION = new RegExp(
  '^(?:#{1,6}\\s*)?(?:[\\d一二三四五六七八九十]+[、.]\\s*)?' +
    `(?:(?:${CAVEAT})\\s*(?:[：:]|$)|(?:风险|背景|正文|目录|附录|数据来源|参考(?:资料|文献)|risks?|disclaimer)\\s*[：:]?$)`,
  'i',
);

/** 比这还短的多半只是半句话或小标题。 */
const MIN_CONCLUSION = 18;
const MAX_CONCLUSION = 1_200;

/** 前面带着这些就是否定：“不看好”“并未下调”“难以改善”“no longer bullish”。“要不要”“会不会”是在问，不算。 */
const NOT =
  '(?:(?<![要能会该])不|未|没有?|无[法望需须意]|难[以言有见])(?:[太可能会曾再是有被予宜应该要必容见]|看到|出现|急于|建议|考虑|打算|计划|继续|持续|进一步|大幅|明显|显著){0,3}' +
  '|\\b(?:not|never|no longer)\\s(?:an?\\s)?';

/** 一种说法拆成两条：正着说的，和前面带否定的。 */
const saying = (source: string, flags = 'i') => ({
  said: new RegExp(`(?<!${NOT})(?:${source})`, flags),
  denied: new RegExp(`(?<=${NOT})(?:${source})`, flags),
});

/** 评级和看法。“由买入下调至中性”“看空转看多”“from Overweight”里的是原来的评级，不算；“增持转债”是买可转债，算。 */
const view = (source: string, flags?: string) =>
  saying(`(?<!(?:[由从自原]|from\\s)[“"「]?)(?:${source})(?!转(?!债))`, flags);

const english = (source: string) => `(?<![A-Za-z-])(?:${source})(?![A-Za-z-])`;

/** views 是看法，否定了就是反过来的看法；moves 是动作和变化，否定了只是没发生，两边都不算。 */
const STANCE = {
  bullish: {
    views: [
      ...['看多', '看好', '乐观', '买入(?!返售)', '增持', '超配', english('outperform|bullish')].map((s) => view(s)),
      // 减肥药的研报里到处是 obesity or overweight，说的是体重
      view(english('(?<!obes\\w{1,3}\\s(?:or|and)\\s)overweight(?!\\s(?:(?:or|and)\\sobes|adults|patients|people|individuals))')),
      // buy 是常用动词，只认大写开头的，或者后面写着 rating 的；Best Buy 是一家公司
      view('(?<![A-Za-z-]|Best\\s)(?:Buy|BUY|buy(?=[\\s-]rat))(?![A-Za-z]|[\\s-]?(?:[Ss]ide|[Bb]ack|[Nn]ow))', ''),
    ],
    moves: ['上调', '利好', '强劲', '改善', '上行', '突破', '增长', '受益', english('upgrad(?:es?|ed|ing)')].map((s) => saying(s)),
  },
  bearish: {
    views: [
      ...['看空', '悲观', '卖出(?!回购)', '减持', '低配', english('underweight|underperform|bearish')].map((s) => view(s)),
      view('(?<![A-Za-z-])(?:Sell|SELL|sell(?=[\\s-]rat))(?![A-Za-z]|[\\s-]?(?:[Ss]ide|[Oo]ff|[Tt]hrough|[Ii]n\\b))', ''),
    ],
    moves: ['下调', '利空', '疲弱', '恶化', '下行', '衰退', '收缩', '承压', english('downgrad(?:es?|ed|ing)')].map((s) => saying(s)),
  },
};

/** “法国兴业银行”“荷兰国际集团”“瑞士信贷”是写报告的机构，不是在谈那个国家。 */
const NOT_BANK = '(?!(?!储备)..(?:银行|集团|信贷)|银行(?!业)|信贷)';

/** 每个地区自己的叫法，加上能说明地区的主题；“目标价108美元”“当日股价”该不该算，由主题那边统一判断。 */
const REGIONS: Array<[name: string, words: RegExp, topics: string[]]> = [
  [
    '中国',
    // “扩大国内需求”说的是中国；“美国国内需求”“美国二季度国内消费”不是，“国内生产总值”只是 GDP 的全称，“其中国际业务”里没有中国
    new RegExp(`中国(?!际)|香港|[对访涉]华(?![尔为夏泰润晨东南西北中])|(?<!(?:${FOREIGN})[\\d一二三四第上下去今明本半全年季度月份初末的]*)国内(?!生产总值)`, 'g'),
    ['ashare', 'hk', 'cny', 'pboc'],
  ],
  // 华尔街见闻、华尔街日报是消息来源；“拉美国家”“南美国家”不是美国，“越南美国关系”是
  ['美国', /(?<!拉)(?:(?<![南北])美国|美国(?!家))|华尔街(?!见闻|日报)/g, ['fed', 'us', 'ust', 'usd']],
  ['欧洲', new RegExp(`欧洲|欧元区|欧[盟股债]|[东西南北]欧|英国|(?:德国|法国|意大利|西班牙|葡萄牙|荷兰|比利时|奥地利|瑞[士典]|挪威|丹麦|芬兰|波兰|希腊|爱尔兰)${NOT_BANK}`, 'g'), ['ecb', 'eur', 'gbp']],
  [
    '日本',
    // “9月30日本公司”“今日本周数据”“近日本币走强”说的都是某一天；“如今日本”“临近日本大选”才是日本
    new RegExp(`(?<!(?:(?<![\\dG])\\d{1,2}|(?<![迄至如现当])今|昨|(?<![最附临接靠逼])近)\\s?)日本|${NOT_DATE}日债`, 'g'),
    ['boj', 'jp', 'jpy'],
  ],
  ['亚太', new RegExp(`亚太|亚洲|东南亚|东盟|韩(?:国|股|元(?!首))|印度|印尼|越南|泰国|菲律宾|马来西亚|新西兰|澳大利亚|澳元|(?:澳洲|新加坡)${NOT_BANK}`, 'g'), []],
  ['全球', /全球|世界经济|跨资产/g, []],
];

/**
 * “中美”“日韩”这样连写时，一个字就是一个地区。
 * 每个字放在最前面时，前面不能是 before；放在最后面时，后面不能是 after，不然只是字撞在一起：
 * “其中美光”“完美日记”“今日中午”“中日均产量”。
 */
const SHORT_NAMES: Array<[char: string, region: string, before: string, after: string]> = [
  ['中', '中国', '(?<![其集盘年月期当之场程手高初空途心])', '(?=[关贸经双两会谈战协领]|元首)'],
  ['美', '美国', '(?<![完优精唯北南拉全审最])', '(?![术容丽好食妆]|团(?![队体]))'],
  ['欧', '欧洲', '(?<![东西南北])', '(?![洲盟莱佩姆亚]|基金|(?:国际工)?商学|地区)'],
  ['日', '日本', NOT_DATE, '(?![本均历记期前内常报益渐后用线照夜耗起程子]|产(?![能业])|经(?![济贸]))'],
  ['韩', '亚太', '', ''],
  ['印', '亚太', '(?<![复打影水])', '(?![度尼证发制象刷花染])'],
  // 俄罗斯没有对应的地区，但“美俄会谈”说的还是美国
  ['俄', '', '', '(?!罗)'],
];

/** 最后一个字也可能和后面的字是一个词：“谈判中美国代表”“交易中美股期货”。后面能独立成词的才是连写，比如国债、元首、股市。 */
const NOT_OWN_WORD = '(?!国(?![债家际])|元(?!首)|股(?![市票指债])|债(?![市券务])|方(?!面)|企(?!业)|军(?![事方])|媒(?!体)|油(?!气)|联储)';

const PAIRED = new RegExp(
  `(?!(.)\\1)(?:${SHORT_NAMES.map(([char, , before]) => before + char).join('|')})[${SHORT_NAMES.map(([char]) => char).join('')}]{0,2}` +
    `(?:${SHORT_NAMES.map(([char, , , after]) => char + after).join('|')})${NOT_OWN_WORD}`,
  'g',
);

/** 从智堡正文中抽取可追溯的结论与结构化维度，不凭空生成观点。category 是智堡的分类，用来判断标题说的是不是某家公司。 */
export function analyzeResearch(title: string, summary = '', content = '', category = 'company'): MatrixAnalysis {
  // 标签按完整的结论判断，只有存下来给人看的那一份才截短
  const { text: conclusion, max, body } = findConclusion(summary, content);
  // “ＡＩ”“ＣＰＩ”这样的全角字母先变成半角
  const haystack = `${title}\n${summary}\n${conclusion}\n${body.slice(0, 12_000)}`.normalize('NFKC');
  const tags: MatrixTag[] = [];

  for (const topic of TOPICS) {
    const hits = topicHits(topic, haystack);
    if (!hits) continue;
    tags.push({ dimension: 'topic', value: topic.label, score: Math.min(1, 0.55 + hits * 0.2) });
    tags.push({ dimension: 'group', value: topic.group, score: Math.min(1, 0.5 + hits * 0.15) });
  }

  for (const company of extractCompanies(title, category === 'company' || category === 'ec')) {
    tags.push({ dimension: 'company', value: company, score: 0.95 });
  }

  const stance = inferStance(`${title}\n${conclusion}`);
  tags.push({ dimension: 'stance', value: stance, score: stance === '中性' ? 0.5 : 0.78 });

  const horizon = inferHorizon(haystack);
  tags.push({ dimension: 'horizon', value: horizon, score: 0.65 });

  const paired = (haystack.match(PAIRED) ?? []).join('');
  for (const [region, words, topics] of REGIONS) {
    const hits =
      new Set(haystack.match(words)).size +
      topics.filter((key) => topicHits(TOPIC_BY_KEY.get(key)!, haystack)).length +
      SHORT_NAMES.filter(([char, name]) => name === region && paired.includes(char)).length;
    if (hits) tags.push({ dimension: 'region', value: region, score: Math.min(1, 0.5 + hits * 0.12) });
  }

  return { conclusion: truncate(conclusion, max), tags: dedupeTags(tags) };
}

export function extractConclusion(summary: string, content: string): string {
  const { text, max } = findConclusion(summary, content);
  return truncate(text, max);
}

/**
 * 依次找：正文里的结论小节、列表自带的摘要、正文里信号最强的几段。body 是清洗过的正文，打标签时接着用。
 *
 * 结论人人可见，全文默认不公开。正文很短时抽出来的几段往往就是全文，所以来自正文的最多给一半。
 */
function findConclusion(summary: string, content: string): { text: string; max: number; body: string } {
  const body = cleanText(content);
  const half = Math.min(MAX_CONCLUSION, Math.floor(body.length / 2));

  const lines = content.split('\n').map((line) => line.trim());
  const titles = lines.map((line) => line.toLowerCase().replace(/[：:]$/, '').trimEnd());
  for (const heading of CONCLUSION_HEADINGS) {
    const markdown = titles.findIndex((title) => title.startsWith('#') && title.includes(heading));
    const section =
      sectionAfter(lines, markdown, (line) => /^#{1,4}(?:\s|$)/.test(line)) ||
      sectionAfter(lines, titles.indexOf(heading), (line) => line.length > 1 && line.length <= 25 && /[：:]$/.test(line));
    if (section) return { text: section, max: half, body };
  }

  const cleanedSummary = cleanText(summary);
  if (cleanedSummary.length >= MIN_CONCLUSION) return { text: truncate(cleanedSummary, MAX_CONCLUSION), max: MAX_CONCLUSION, body };

  const parts = body
    // 单独占一行的“风险提示”和下面那段连起来，好一起去掉
    .replace(CAVEAT_ALONE, '$1\n')
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => !CAVEAT_PART.test(part));
  const best = parts
    .filter((part) => part.length >= 24)
    .slice(0, 6)
    .sort((a, b) => conclusionScore(b) - conclusionScore(a))
    .slice(0, 3)
    .join('\n');
  return { text: truncate(best || parts.join('\n\n'), MAX_CONCLUSION), max: half, body };
}

/**
 * 标题下面的正文，到下一个标题为止，太短就当没有。空行之后的第一行一定算在里面（“我们的判断如下：”不是下一个标题），
 * 除非它是同级或更高的标题，或者是“风险提示”这类别的小节，那说明这一节是空的。
 * 逐行走一遍，而不是写一条跨行的正则：空行一多，那种写法一篇就要卡好几秒。
 */
function sectionAfter(lines: string[], heading: number, isNext: (line: string) => boolean): string {
  if (heading < 0) return '';
  const depth = (line: string) => /^(#{1,6})(?:\s|$)/.exec(line)?.[1]!.length ?? 0;
  let start = heading + 1;
  while (start < lines.length && !lines[start]) start++;
  const first = lines[start];
  if (first === undefined || OTHER_SECTION.test(first)) return '';
  if (depth(first) && depth(first) <= (depth(lines[heading]!) || Infinity)) return '';
  let end = start + 1;
  while (end < lines.length && !isNext(lines[end]!)) end++;
  const text = cleanText(lines.slice(start, end).join('\n'));
  return text.length >= MIN_CONCLUSION ? truncate(text, MAX_CONCLUSION) : '';
}

export function cleanResearchText(raw: string): string {
  return cleanText(raw);
}

function inferStance(text: string): '偏多' | '偏空' | '中性' | '分歧' {
  const { bullish, bearish } = signals(text);
  if (bullish && bearish && Math.abs(bullish - bearish) <= 1) return '分歧';
  if (bullish > bearish) return '偏多';
  if (bearish > bullish) return '偏空';
  return '中性';
}

/** 多空两边各用了几种说法。 */
function signals(text: string): { bullish: number; bearish: number } {
  const count = (list: Array<ReturnType<typeof saying>>, how: 'said' | 'denied') => list.filter((term) => term[how].test(text)).length;
  const { bullish, bearish } = STANCE;
  return {
    bullish: count(bullish.views, 'said') + count(bullish.moves, 'said') + count(bearish.views, 'denied'),
    bearish: count(bearish.views, 'said') + count(bearish.moves, 'said') + count(bullish.views, 'denied'),
  };
}

function inferHorizon(text: string): '短期' | '中期' | '长期' | '未注明' {
  // “长期借款”“长期国债”说的是期限品种，不是看多久
  if (/(未来\s*(?:3|5|10)\s*年|长期(?!特别国债|[借贷存]款|负债|[国美]?债|利率|股权|资产)|结构性|多年|战略周期)/i.test(text)) return '长期';
  if (/(未来\s*(?:6|12|18)\s*个?月|中期|明年|全年|年度)/i.test(text)) return '中期';
  if (/(短期|近期|本周|本月|未来\s*(?:1|2|3)\s*个?月|战术)/i.test(text)) return '短期';
  return '未注明';
}

function conclusionScore(value: string): number {
  const lengthScore = Math.min(value.length, 800);
  const { bullish, bearish } = signals(value);
  const numberScore = Math.min((value.match(/\d+(?:\.\d+)?%?/g) ?? []).length, 8) * 15;
  return lengthScore + (bullish + bearish) * 80 + numberScore;
}

/** 每一步都只往前走，不跨过下一个同样的开头去找结尾，否则一大片空行或没闭合的括号就会越找越慢。 */
function cleanText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    // 控制字符和零宽空格看不见，夹在词中间就认不出这个词；改变文字方向的符号会让整段倒着显示
    .replace(/[\0-\x08\v\f\x0e-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
    .replace(HTML_TAG, ' ')
    .replace(/!\[[^[\]]*]\((?:[^()\n]|\([^()\n]*\))*\)/g, ' ')
    .replace(/\[([^[\]]+)]\((?:[^()\n]|\([^()\n]*\))+\)/g, '$1')
    // 网址后面常常不空格就接中文，只删到网址本身为止
    .replace(/https?:\/\/[\x21-\x7e]+/g, ' ')
    .replace(/^#{1,6}[ \t]*/gm, '')
    .replace(/^[ \t]*[-*][ \t]+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function dedupeTags(tags: MatrixTag[]): MatrixTag[] {
  const out = new Map<string, MatrixTag>();
  for (const tag of tags) {
    const key = `${tag.dimension}:${tag.value}`;
    const current = out.get(key);
    if (!current || tag.score > current.score) out.set(key, tag);
  }
  return [...out.values()];
}

/** 截到 max 个字以内：优先停在句末，其次停在逗号，前面三分之一里才有标点的就硬截。 */
function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  const head = firstChars(value, max);
  const stop = [/[。！？；\n]|[.!?;](?=\s)/g, /[，、,]/g]
    .map((marks) => [...head.matchAll(marks)].at(-1)?.index ?? 0)
    .find((at) => at >= max / 3);
  const kept = head.slice(0, (stop ?? max) + 1).trim();
  return kept && `${kept}…`;
}
