/**
 * 主题（品种）与公司两个维度的分面。
 *
 * 智堡的 MCP 只提供关键词搜索，没有分类 facet；金十同理。
 * 所以这里用「关键词 → 多源并发搜索 → 合并时间线」的方式自己造分面，
 * 并把主题映射到可交易的行情代码，让研究和报价能对上。
 */

export type TopicGroup = 'commodity' | 'fx' | 'rates' | 'equity' | 'macro';

export interface Topic {
  key: string;
  label: string;
  group: TopicGroup;
  /** 搜索关键词，第一个作为主词发给各数据源。 */
  keywords: string[];
  /** 对应的金十行情代码，有则在主题页顶部展示实时报价。 */
  code?: string;
  /** 光看关键词会误伤的主题，用它代替关键词判断一篇研报是否相关；要带 g，才数得出命中了几种说法。 */
  match?: RegExp;
}

/** 中文数字，“周三”“星期五”里的不算。 */
const NUMERAL = '(?<!周|星期|礼拜)[一二两三四五六七八九十]';

/**
 * “今日股市”“7月10日央行公告”“首个工作日央行”里的“日”属于前面的日期，和日本无关。
 * “2026日股展望”“本周日经225”“周三日股高开”不算日期。
 */
export const NOT_DATE =
  `(?<!(?:(?<!\\d)\\d{1,2}|${NUMERAL}|[几数今昨明当近每单首次同即翌隔作易假节]|(?<!日)本|(?<![本上下])周|星期|礼拜)\\s?)`;

/**
 * 外国和地区。单写“央行”“国内”默认指中国，前面紧跟着这些的不是。
 * 很多国名按词尾就认得出（德国、非洲、肯尼亚、巴基斯坦），认不出的才逐个列；单字是为了“欧央行”和“德国内需”。
 */
const FOREIGN_TAIL = '(?<![中我全富])国|[东南西中内地利吉维比尼]亚|斯坦|洲';
const FOREIGN_NAME =
  '日本|印度|印尼|越南|菲律宾|新加坡|柬埔寨|老挝|缅甸|斯里兰卡|尼泊尔|(?<!内)蒙古|台湾|新西兰' +
  '|瑞士|瑞典|挪威|丹麦|芬兰|冰岛|荷兰|比利时|奥地利|意大利|西班牙|葡萄牙|希腊|爱尔兰|波兰|匈牙利|捷克|斯洛伐克|俄罗斯|乌克兰' +
  '|土耳其|以色列|伊朗|伊拉克|沙特|阿联酋|卡塔尔|科威特|巴林|阿曼|约旦|黎巴嫩|埃及|摩洛哥|突尼斯|加纳|安哥拉|乌干达|南非|津巴布韦' +
  '|加拿大|墨西哥|巴西|阿根廷|智利|秘鲁|委内瑞拉|乌拉圭|巴拉圭|厄瓜多尔|多米尼加|哥斯达黎加|危地马拉';
export const FOREIGN = `${FOREIGN_TAIL}|[欧美英德法韩泰俄澳]|${FOREIGN_NAME}`;

/** 只在“央行”前面才当国名用的单字：“加央行降息”是加拿大，“叠加央行降准”“本土央行”“打印央行公告”不是。 */
const FOREIGN_BANK = '(?<![增追更参施添附外再叠])加|(?<![本国领])土|(?<![复打影])印|[墨巴]';

/**
 * 在谈这种货币本身，而不是拿它报数：“目标价108美元”“人民币120亿元”“以美元计价”“美元/桶”“股价（美元）”都不算。
 * “中美元首会晤”“今日元宇宙板块”里根本没有这个词，“美元首次跌破100”才有。“Q4美元”“周五美元”说的是时间，不是金额。
 */
const currency = (name: string, not = '', also = '') =>
  new RegExp(
    `${name}(?:兑(?!付)|汇率|指数|走势|展望)|` +
      `(?<!(?:(?<![QH]\\d?)\\d|${NUMERAL}|[百千万亿几])\\s?[多余]?\\s?元?\\s?|单位[：:]?\\s?)${name}` +
      '(?!首(?![次度日季月周个只])|素|旦|宵|宇宙|器件|计|兑付|\\s?[)）]|\\s?[\\d.,]*\\s?[百千万亿元]' +
      `|\\/(?!\\S{0,5}(?:元|币|镑|郎|比索|里拉|卢比))${not})${also}`,
    'gi',
  );

/** “沪指出现回落”“道指引领反弹”说的是指数，“沪指出”“通道指标”“采纳指引”只是字撞在一起。 */
const INDEX_TAIL = '(?![标南导挥示]|[出引定明](?![现领格显]))';

export const TOPIC_GROUP_LABEL: Record<TopicGroup, string> = {
  commodity: '大宗商品',
  fx: '外汇',
  rates: '利率与央行',
  equity: '股票市场',
  macro: '宏观主题',
};

export const TOPICS: Topic[] = [
  // 大宗商品
  {
    key: 'gold', label: '黄金', group: 'commodity', code: 'XAUUSD', keywords: ['黄金', '金价'],
    // “黄金周”“黄金交叉”和“资金价格”“现金价差”都不是在说黄金，“沪金融局”“伦敦金属”也不是
    match: /黄金(?!周|档|坑|交叉|时[代段间期刻]|[地路]段|分割|十年|年代|窗口|赛道|发展)|金价(?![格值差])|(?:沪|伦敦|COMEX ?期?)金(?![融属])/gi,
  },
  {
    key: 'silver', label: '白银', group: 'commodity', code: 'XAGUSD', keywords: ['白银'],
    // “白银市”是一座城市，“沪银行业”“伦敦银行间”说的是银行
    match: /白银(?!市(?![场值]))|银价|(?:沪|伦敦|COMEX ?期?)银(?![行监保])/gi,
  },
  {
    key: 'oil', label: '原油', group: 'commodity', code: 'USOIL', keywords: ['原油', '油价', '欧佩克'],
    // “棕榈油价差”“食用油价格”不是油价，“中美油气合作”也不是美油
    match: /原油|(?<![豆榈菜棕籽用生榄])油价(?!格)|欧佩克|布伦特|[美布]油(?![气田企])|(?<![A-Za-z])(?:OPEC|WTI)(?![A-Za-z])/gi,
  },
  { key: 'gas', label: '天然气', group: 'commodity', code: 'NGAS', keywords: ['天然气', 'LNG'] },
  {
    key: 'copper', label: '铜', group: 'commodity', code: 'COPPER', keywords: ['铜价', '铜'],
    match: /铜价|(?<!青)铜(?![价锣牌仁])/g,
  },

  // 外汇
  {
    key: 'usd', label: '美元', group: 'fx', keywords: ['美元', '美元指数'],
    // 美元债、美元基金说的是募资的币种，美元树是一家公司
    match: currency('美元', '|债|基金|树', '|DXY|USD(?:CNH|JPY|CHF|CAD|Index)'),
  },
  {
    key: 'eur', label: '欧元', group: 'fx', code: 'EURUSD', keywords: ['欧元'],
    // “欧元区通胀”讲的是宏观，不是欧元汇率
    match: currency('欧元', '|区', '|EURUSD'),
  },
  { key: 'jpy', label: '日元', group: 'fx', code: 'USDJPY', keywords: ['日元'], match: currency('日元', '', '|USDJPY') },
  {
    key: 'cny', label: '人民币', group: 'fx', code: 'USDCNH', keywords: ['人民币', '离岸人民币'],
    match: currency('人民币', '|普通股', '|USDCN[HY]'),
  },
  { key: 'gbp', label: '英镑', group: 'fx', code: 'GBPUSD', keywords: ['英镑'], match: currency('英镑', '', '|GBPUSD') },

  // 利率与央行
  { key: 'fed', label: '美联储', group: 'rates', keywords: ['美联储', 'FOMC', '鲍威尔', '沃什'] },
  {
    key: 'ecb', label: '欧洲央行', group: 'rates', keywords: ['欧洲央行', '欧央行', 'ECB'],
    // “北欧央行”是瑞典、挪威那几家
    match: /欧洲央行|(?<![东西南北])欧央行|(?<![A-Za-z])ECB(?![A-Za-z])/gi,
  },
  {
    key: 'boj', label: '日本央行', group: 'rates', keywords: ['日本央行'],
    // “今日银价”“10日银行”里没有日银
    match: new RegExp(`日本央行|${NOT_DATE}日(?:央行|银(?!行))|(?<![A-Za-z])BOJ(?![A-Za-z])`, 'gi'),
  },
  {
    key: 'pboc', label: '中国央行', group: 'rates', keywords: ['中国央行', '央行', 'LPR', 'MLF'],
    // “市场预期央行降准”说的是中国央行；“欧央行”“日央行”“多国央行”“超级央行周”“中央行政”不是，“央行购金”说的是各国
    match: new RegExp(
      `中国央行|人民银行|(?<!${FOREIGN}|${FOREIGN_BANK}|${NOT_DATE}日|超级|全球|海外|境外|国外|主要|其他|新兴市场|发达市场|经济体|G\\d+|[多数些家]|(?<![扩放加])大|(?<!其)中)央行(?!们|[购买]金)|(?<![A-Za-z])(?:LPR|MLF|PBOC)(?![A-Za-z])`,
      'gi',
    ),
  },
  {
    key: 'ust', label: '美债', group: 'rates', keywords: ['美债', '国债收益率'],
    // 只写“国债收益率”多半是中国或日本的；“中美国债利差”“美国10年期国债”“美国财政部拍卖国债”才算，“拉美债券”不算
    match: /(?<![拉南])美(?:债|(?:国(?:财政部)?(?:拍卖|标售|发行|增发)?)?[\d\s一二两三五七十个年月期长中短超端的]*国债(?![务券]))|(?<![A-Za-z])(?:Treasury|Treasuries|UST)(?![A-Za-z])/gi,
  },

  // 股票市场
  {
    key: 'ashare', label: 'A股', group: 'equity', code: '000001', keywords: ['A股', '上证'],
    // “以上证据”“以上证券”里没有上证，“沪深港通”两边都有
    match: new RegExp(
      `(?<![A-Za-z])A股|上证(?![据明实券书])|沪深(?!港)|沪(?:综指|指${INDEX_TAIL})|深证?成指|两市(?=成交|融资|个股)|创业板|科创(?:板|综指|50|100)|中证(?=[A\\d])|北证50`,
      'gi',
    ),
  },
  {
    key: 'hk', label: '港股', group: 'equity', code: 'HSI', keywords: ['港股', '恒生'],
    // “盐田港股份”和恒生电子都是内地公司
    match: /港股(?![份权东])|恒生(?!电子)|恒指|(?<!央)国企指数/g,
  },
  {
    key: 'us', label: '美股', group: 'equity', code: 'SPX', keywords: ['美股', '标普'],
    // “标普全球制造业PMI”和“标普下调法国评级”说的是标普公司，单写“道琼斯”可能是通讯社，“赛道指数”“报道指”里没有道指
    match: new RegExp(
      `(?<![拉南])美股(?![份权东])|标普(?!全球|信评|信用|评级|将|[上下]调|确认|维持|警告)|纳斯达克|(?:纳|(?<![赛通渠频轨管报知街])道)指${INDEX_TAIL}|道琼斯(?=指数|工业|期货)|罗素 ?\\d`,
      'g',
    ),
  },
  {
    key: 'jp', label: '日股', group: 'equity', code: 'N225', keywords: ['日经', '日股'],
    match: new RegExp(
      `${NOT_DATE}日股(?![价票东权本息份])|日经(?:225|指数|平均)|${NOT_DATE}日经(?![济营纪过理由常历销贸]|新闻|亚洲|中文|报道)|东证(?:股价)?指数`,
      'g',
    ),
  },

  // 宏观主题
  {
    key: 'inflation', label: '通胀', group: 'macro', keywords: ['通胀', 'CPI'],
    // “农作物价格”“药物价值”里没有物价
    match: /通胀|通缩|物价(?![格值])|(?<![A-Za-z])(?:CPI|PCE|PPI|HICP)(?![A-Za-z])/gi,
  },
  {
    key: 'jobs', label: '就业', group: 'macro', keywords: ['非农', '就业'],
    // “非农业务”“公司就业绩作出说明”“年初请辞”和就业无关
    match: /非农(?!业)|就业(?![绩务界内])|失业|(?<![年月继])[初续]请|职位空缺|(?<![A-Za-z])(?:ADP|JOLTS)(?![A-Za-z])/gi,
  },
  {
    key: 'tariff', label: '关税', group: 'macro', keywords: ['关税', '贸易'],
    // “贸易帐”是每月的进出口数据，“贸易商”是做买卖的
    match: /关税|贸易(?![帐账商])/g,
  },
  {
    key: 'geo', label: '地缘', group: 'macro', keywords: ['地缘', '中东'],
    // “中东部地区”是国内的中部和东部，“中东欧”是欧洲；“以军工为代表”“以伊利为代表”“古巴以外”“红海市场”都只是字撞在一起
    match: /地缘|中东(?![部欧])|俄乌|巴以(?![及外来内上下前后便])|伊以|以伊(?!利)|以军(?![工事])|胡塞|哈马斯|真主党|霍尔木兹|红海(?=[航商危局])|停火|空袭/g,
  },
  {
    key: 'ai', label: 'AI 算力', group: 'macro', keywords: ['AI', '算力', '半导体'],
    match: /(?<![A-Za-z])AI(?![A-Za-z])|算力|半导体|人工智能|大模型|DeepSeek|OpenAI|ChatGPT/gi,
  },
];

export const TOPIC_BY_KEY = new Map(TOPICS.map((t) => [t.key, t]));

/** 词的哪一侧是英文，那一侧就得断在词边界上；中文没有词边界，照常按子串算。 */
const bounded = (term: string, letters: string): string =>
  (/^[\x21-\x7e]/.test(term) ? `(?<![${letters}])` : '') +
  escapeRegex(term) +
  (/[\x21-\x7e]$/.test(term) ? `(?![${letters}])` : '');

/**
 * 词是否真的出现在文中，不分大小写。
 *
 * “AI”不该命中 Thailand、said，“A股”也不该命中“Meta股价”。
 */
export function mentions(text: string, term: string): boolean {
  if (!/^[\x21-\x7e]|[\x21-\x7e]$/.test(term)) return text.includes(term);
  return new RegExp(bounded(term, 'A-Za-z'), 'i').test(text);
}

/** 一段文字用了某个主题的几种说法，0 表示不相关。 */
export function topicHits(topic: Topic, text: string): number {
  if (topic.match) return new Set(text.match(topic.match)).size;
  return topic.keywords.filter((keyword) => mentions(text, keyword)).length;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── 公司抽取 ────────────────────────────────────────────────────

/**
 * 常见公司词典：每行第一个是统一使用的名字，后面是别的写法。
 *
 * 词典 + 结构化模式双管齐下：公司名在标题里位置很随意
 * （「Alphabet云加速但…」「英伟达与AMD的…」「下调滔搏和宝胜…」），
 * 只靠位置模式召回率太低。中英文写法归到同一个名字，分面里才不会一家公司拆成两行。
 */
const COMPANIES: string[][] = [
  // 美股科技
  ['英伟达', 'NVIDIA', 'Nvidia'], ['AMD'], ['英特尔', 'Intel'], ['苹果', 'Apple'], ['微软', 'Microsoft'],
  ['谷歌', 'Alphabet', 'Google'], ['亚马逊', 'Amazon'], ['Meta'], ['特斯拉', 'Tesla'], ['Netflix', '奈飞'],
  ['Arm', 'ARM'], ['博通', 'Broadcom'], ['甲骨文', 'Oracle'], ['Salesforce'], ['Palantir'], ['Roblox'], ['Uber', '优步'],
  ['SpaceX'], ['OpenAI'], ['Anthropic'], ['Coinbase'], ['Snowflake'], ['Dell', '戴尔'], ['HPE'], ['Cisco', '思科'],
  // 半导体供应链
  ['台积电', 'TSMC'], ['SK海力士', 'SK Hynix', 'SK hynix'], ['三星', 'Samsung'], ['美光', 'Micron'], ['阿斯麦', 'ASML'],
  ['应用材料', 'Applied Materials'], ['中芯国际', 'SMIC'], ['海光信息'], ['寒武纪'], ['京东方', '京东方面板', '京东方面临'],
  // 消费
  ['耐克', 'Nike'], ['Lululemon', 'lululemon'], ['阿迪达斯', 'Adidas'], ['星巴克', 'Starbucks'], ['麦当劳', 'McDonald', 'McDonalds'],
  ['安踏体育', '安踏'], ['李宁'], ['滔搏'], ['宝胜'], ['茅台'], ['五粮液'], ['农夫山泉'], ['蜜雪冰城'],
  ['新东方'], ['东方甄选'],
  ['菲利普莫里斯', 'Philip Morris'], ['宝洁', 'Procter & Gamble'], ['联合利华', 'Unilever'],
  // 医药生物
  ['康方生物'], ['三生制药'], ['百济神州'], ['恒瑞医药'], ['药明康德'], ['药明生物'], ['信达生物'], ['阿里健康'], ['京东健康'],
  ['礼来', 'Eli Lilly'], ['诺和诺德', 'Novo Nordisk'], ['辉瑞', 'Pfizer'], ['默沙东'],
  // 金融
  ['摩根士丹利', 'Morgan Stanley'], ['高盛', 'Goldman Sachs', 'Goldman'], ['摩根大通', 'JPMorgan'], ['花旗', 'Citigroup'], ['汇丰', 'HSBC'], ['瑞银', 'UBS'],
  ['巴克莱', 'Barclays'], ['野村', 'Nomura'], ['伯克希尔', 'Berkshire Hathaway'], ['Stifel'],
  // 工业能源
  ['GE Vernova'], ['西屋制动', 'Wabtec'], ['TE Connectivity'], ['Teledyne'], ['Range Resources'],
  ['RPM International'], ['普尔特', 'PulteGroup'], ['卡特彼勒', 'Caterpillar'], ['波音', 'Boeing'], ['空客', 'Airbus'],
  ['埃克森美孚', 'ExxonMobil', 'Exxon Mobil'], ['雪佛龙', 'Chevron'], ['壳牌', 'Shell'], ['BP', '英国石油'], ['道达尔', 'TotalEnergies'],
  ['杰瑞股份'], ['宁德时代'], ['比亚迪', 'BYD'], ['比亚迪电子'], ['隆基绿能'], ['阳光电源'],
  // 平台互联网
  ['腾讯', 'Tencent'], ['阿里巴巴', '阿里', 'Alibaba'], ['美团', 'Meituan'], ['京东', '京东方面', 'JD.com'], ['京东物流'], ['拼多多', 'PDD'], ['字节跳动', '字节'], ['小米', 'Xiaomi'], ['华为', 'Huawei'],
  ['百度', 'Baidu'], ['网易', 'NetEase'], ['快手'], ['理想汽车', 'Li Auto'], ['小鹏汽车', 'XPeng'], ['蔚来', 'NIO'], ['月之暗面'],
];

/** 词典里各占一行的就是不同的公司。京东和京东方、比亚迪和比亚迪电子只是名字的开头一样，不能当成长短写法合并。 */
const KNOWN_COMPANIES = new Set(COMPANIES.map(([name]) => name));

/**
 * 长的先匹配，匹配掉的部分不再参与后面的匹配，“阿里巴巴”就不会再多认出一个“阿里”。
 * 英文名要求前后不是字母或数字：25BP 是 25 个基点，Intelligence、Metals 也不是 Intel 和 Meta。
 * 全大写的 TESLA、META 照认；全小写的 apple、shell 是普通单词，不认。
 */
const COMPANY_PATTERNS = COMPANIES.flatMap((names) => names.map((written) => ({ name: names[0]!, written })))
  .sort((a, b) => b.written.length - a.written.length)
  .map(({ name, written }) => ({
    name,
    pattern: /^[\x21-\x7e]/.test(written)
      ? new RegExp(`(?<![\\d个几数]\\s?)(?:${bounded(written, 'A-Za-z0-9')}|${bounded(written.toUpperCase(), 'A-Za-z0-9')})`, 'g')
      : new RegExp(bounded(written, 'A-Za-z0-9'), 'g'),
  }));

/** 欧美光伏、中美光刻机、欧美团队、加快手术、东京东证、航空客运、略微软化：字和公司名撞在一起，认公司之前先抹掉。 */
const LOOKALIKE =
  /光伏|(?<!其)[中欧]美(?=光)|团[队体]|[加尽]快|[东南北]京|航空|软化|晨星三星|三星级|苹果(?:期货|主?产区|种植)|新季苹果|·阿里(?!巴巴)|阿里(?:·|山|地区)|Meta(?:分析(?!师)|-analysis)/gi;

/** 明显不是公司的前缀词，避免「数据中心：」「减持解析：」被当成公司。 */
const NOT_COMPANY = new Set([
  '数据中心', '减持解析', '锂', '首次覆盖给予持有评级', '中国食品饮料', '亚太电力设备',
  '云资本支出综述', '业务成本', '中国重卡行业', '可持续投资现状', 'ETF指南',
  '新兴市场债务入门', '海湾航运追踪与全球响应', '亚洲暑期学校', '松泽晨会报告',
  '野村科技月报', '亚洲绿色能源竞赛', '摘要', '要点', '观点', '总结', '前瞻', '综述',
  '市场', '行业', '策略', '宏观', '专题', '深度', '快评', '点评',
  // 地区
  '全球', '海外', '国内', '中国', '美国', '欧洲', '欧元区', '英国', '德国', '法国', '日本', '韩国', '印度',
  '亚洲', '亚太', '拉美', '中东', '新兴市场', '发达市场', '香港', '台湾',
  // 资产与行业
  '外汇', '汇率', '利率', '债券', '信用债', '股票', '大宗商品', '商品', '贵金属', '有色金属', '能源', '电力', '煤炭', '钢铁',
  '化工', '石化', '建材', '机械', '有色', '农业', '科技', '电子', '通信', '计算机', '传媒', '军工', '轻工', '纺服', '环保', '水务', '燃气', '电网', '物业', '物流', '快递', '港口', '铁路', '高速公路',
  '人工智能', '大模型', '机器人', '人形机器人', '自动驾驶', '芯片', '先进封装', 'PCB', '液冷', '光模块', '存储', '软件', 'SaaS', '云计算', '硬件', '消费电子', '半导体设备', '商业航天', '互联网', '游戏', '影视', '电商', '跨境电商',
  '新能源', '新能源车', '电动车', '汽车', '光伏', '储能', '风电', '核电', '氢能', '固态电池', '碳酸锂', '稀土', '稀土永磁', '生猪', '医药', '创新药', '医疗器械', 'CXO',
  '消费', '白酒', '食品饮料', '家电', '旅游', '酒店', '免税', '教育', '银行', '保险', '券商', '地产', '房地产', '航运', '航空', '公用事业', 'ESG', 'ETF',
  '股指期货', '大类资产', '私募信贷', '私募股权', '固收', '固收+', 'REITs', '公募REITs', '港股通', '外资', '内资', '险资', '城投', '理财', '红利', '慢牛', '以太坊', 'RWA', '国补', '反内卷',
  // 期货品种
  '大豆', '豆粕', '豆油', '菜粕', '菜油', '棕榈油', '玉米', '小麦', '棉花', '白糖', '橡胶', '纸浆', '铁矿石', '螺纹钢', '热卷', '焦煤', '焦炭', '动力煤', '玻璃', '纯碱', '甲醇', '尿素', '乙二醇', 'PTA', '沥青', '燃料油',
  '工业硅', '多晶硅', '氧化铝', '电解铝', '铂金', '钯金', '集运欧线',
  // 数据与事件
  'GDP', 'PPI', 'PMI', 'PCE', '降息', '加息', '财政', '货币政策', '经济', '周报', '月报', '日报', '第三方支付',
  '社融', 'M2', 'QE', 'QT', 'VIX', 'IPO', '缩表', '扩表', '逆回购', '点阵图', '去美元化', '国家队', '股东大会', '分红', '回购', '并购', '春运', '双十一', '天气', '算法', '智能体',
  // 机构与人物
  'IMF', 'OECD', 'WTO', 'IEA', 'EIA', 'BIS', 'OPEC', 'OPEC+', 'SEC', 'FDA', 'G7', 'G20', '世界银行', '联合国', '欧盟', '国会', '商业银行', '城商行', '农商行', '投行', '大行',
  '马斯克', '巴菲特', '芒格', '达利欧', '索罗斯', '黄仁勋', '奥特曼',
  // 消息来源与栏目
  '外媒', '美媒', '日媒', '韩媒', '英媒', '德媒', '法媒', '俄媒', '港媒', '官媒', '路透', '彭博', '央视', '财新', '第一财经', '金十', '金十数据', '华尔街见闻',
  '重磅', '独家', '突发', '直播', '头条', '数据', '科创板', '创业板',
  ...TOPICS.flatMap((t) => [t.label, ...t.keywords]),
]);

const GENERIC_TAIL =
  /(行业|市场|板块|指数|策略|综述|前瞻|解读|纪要|报告|展望|月报|周报|日报|晨会|经济|楼市|房地产|股市|债市|出口|进口|通胀|汇率|利率|央行|货币政策|财政|关税|贸易|就业|宏观|价格|产业链?|会议|观察|点评|总结|指南|回顾|趋势|配置|分析|要闻|[看读]懂|收益率|巨头|龙头|厂商|车企|券商|概念股|上市公司|[部署委]|(?<!招商)局|法院|组织|(?:委员|协|联合|监|理事)会)$/;

/** 栏目、媒体、题材，和“上市银行”“工业企业”“私募基金”这类一群公司的统称。 */
const GENERIC_NAME = new RegExp(
  '(?:快讯|图[说示解表]|[盘报闻讯息]速递|速[览评]|深度|[早午晚收]评|[早晚时晨季中年快]报|精选|盘点|盘[前中后面]|[早午夜尾]盘|[晨必]读|周刊|公告|问答|路演|[话绩略]会|专家|投资人|日历|时间表|一览|汇总|复盘|专访|访谈|导读|焦点|热点|看点|关注|提示|更新|消息|新闻|媒体|[透华博新同联斯]社' +
    '|专题|主题|主线|赛道|泡沫|(?<!浪)潮|[本金术息需]面|周期|政策|改革|风险|需求|供[给应]|库存|估值|情绪|流动性|机会|逻辑|拐点|复苏|增长|危机|冲突|战争?|大选|选举|制裁|谈判|协议|[降加]息|降准|货币|资本开支' +
    '|(?:制造|服务|银行|保险|证券|金融|零售|餐饮|旅游|建筑|养殖)业|[央国民外房药矿钢煤]企|(?:工业|中小|小微|民营|国有|外资|中资|出口|科技|上市)企业' +
    '|(?:上市|民营|中小|大型|地方|外资|中资|股份制|区域|地区|国有|社区|影子|投资|数字|开放|虚拟|政策性|互联网)银行|(?:公募|私募|对冲|主权|财富|养老|货币|债券|股票|指数|量化)基金)$|^某|^AI ?[一-鿿]',
);

/** 公司名不会用这些抽象的词收尾：渗透率、市场份额、消费者、南向资金、预算案、财报季。 */
const ABSTRACT = /(?:率|额|(?<!计)量|者|户|价|费|案|季|债|币|性|端|期|势|点|区|省|榜|们|资金|现金|养老金|准备金|存款|贷款|投放|利润|利差|工资|储备|票房|订单|交易|回报|修复|转型|管制|清单|裁决|上限|短缺|老龄化|失业|预测|调整|指标|流向|算力|笔记|(?:基建|制造业|民间|地产)投资|规则|条例|办法|意见|通知|指引|[计规]划|预算|国防|竞赛|关系|事件|问题|争议|影响|路径|节奏|信号|压力|空间|对比|研究|调[查研]|测算|梳理|[跟追]踪|(?<!字)节|(?<!免)税|(?<!控)股|(?<!超)市)$/;

/** “本周”“12月23日”“四季度”“年初以来”“26Q4”：每个字都是说时间的。 */
const WHEN = /^(?=.*(?:[年月日天周期]|季度))[\d.、年月日天周星期季度一二三四五六七八九十第上下本今昨明后去前当新整全近半初末底未来以伊始至个-]+$|^(?:年中|中期)$|^\d{0,4}[QH]\d{1,4}$/;

/** 国名本身，和“全球AI竞赛”“欧洲国防”；美国银行、日本制铁、韩国电力是公司。 */
const PLACE = new RegExp(
  `^(?:.{0,6}(?:${FOREIGN_TAIL})|${FOREIGN_NAME})$` +
    '|^(?:全球|海外|欧美|亚太|[中美]美|中欧(?!基金)|[美日]欧|[中美]日|日韩|[中美]韩|[中美]俄|[中美]印|美伊|[美英德法韩]国|欧洲|日本|印度)(?!.*(?:银行|集团|石油|天然气|电[信话力气子产塔]|航空|钢铁|铝业|制铁|运通|烟草|邮[政船]|保险|人寿|保诚|证券|汽车|制?药业?|控股|公司|股份|铁路|水泥|资本|金融|基金|科技|能源)$)',
);

/** 名字里不会有这些：官方机构、官员、数据、特朗普，或者根本就是一句话。 */
const NOT_NAME =
  /央行|联储(?!证券)|日银|FOMC|财政部|商务部|外交部|白宫|行长|主席|总统|总理|首相|部长|财长|外长|议员|官员|人士|理事|特朗普|拜登|普京|泽连斯基|贝森特|耶伦|拉加德|植田和男|关税|通胀|非农|CPI|GDP|很|为何|为什么|如何|怎[么样]|什么|是否|能否|会不会|谁|多少|来袭/;

/** 英文短语里的这些词说明它是专题而不是公司；业绩电话会的标题一定以公司名开头，不用看这个。 */
const GENERIC_ENGLISH =
  /\b(?:outlook|week|weekly|monthly|daily|morning|update|preview|review|recap|wrap|briefs?|briefing|notes?|views?|insights?|charts?|monitor|earnings|macro|markets?|fx|rates|credit|debt|bonds?|equity|equities|inflation|econom\w*|trends?|stocks|sectors?|demand)\b/i;

/** 标普500、沪深300成分股、S&P 500 */
const INDEX_NAME = /^(?:标普|沪深|日经|中证|上证|纳斯达克|罗素|科创|S&P|Nasdaq|Russell)\s?\d/;

/** 说到业绩、评级，或者名字以“集团”“股份”收尾，冒号前面多半真是一家公司。 */
const COMPANY_CUE = /目标价|评级|业绩|财报|[年中季]报|营收|[净毛]利|盈利|首次覆盖|买入|[增减]持|股价|市值|电话会|^[^:]{2,}(?:银行|集团|股份|控股|证券|人寿|公司|制药|药业|重工|矿业):/;

/**
 * 从标题里抽取公司名。
 *
 * 三条路子并用：
 *  1. 词典命中（覆盖标题中段出现的情况，召回主力）
 *  2. 电话会格式「公司名 + 2026年第二季度…」→ 取年份前的部分
 *  3. 冒号前缀「安踏体育：…」→ 短前缀且不在停用词表里才算
 *
 * @param aboutCompany 来自企业研究和电话会，写的一定是某家公司。别的来源冒号前面多半是品种、行业或栏目，
 *   停用词表列不全，所以还要看得出确实是公司（见 COMPANY_CUE），第 3 条才算数。
 */
export function extractCompanies(raw: string, aboutCompany = true): string[] {
  // 全角的“ＡＭＤ”先变成半角
  const title = raw.normalize('NFKC');
  const found = matchDictionary(title);

  const call = /^(.{2,60}?)\s*20\d{2}\s*(?:年|财年).*(?:季度|财年|业绩|财报|电话会|年报|中报)/.exec(title);
  // “北京时间20:30”“10:1拆股”里的冒号不是在引出下文
  const prefix = aboutCompany || COMPANY_CUE.test(title) ? /^([^:]{2,60})(?!(?<=\d):\d):/.exec(title) : null;
  for (const part of [call?.[1], prefix?.[1]]) {
    const candidate = part ? cleanCandidate(part, title) : null;
    // 前缀里已经有词典认识的公司（“英伟达与AMD：…”），就不再把整段当成一家新公司
    if (candidate && !matchDictionary(candidate).size) found.add(candidate);
  }

  return [...found];
}

function matchDictionary(text: string): Set<string> {
  const found = new Set<string>();
  let rest = text.replace(LOOKALIKE, '\0');
  for (const { name, pattern } of COMPANY_PATTERNS) {
    rest = rest.replace(pattern, () => {
      found.add(name);
      return '\0';
    });
  }
  return found;
}

function cleanCandidate(raw: string, title: string): string | null {
  // 去掉括号里的英文别名、破折号后缀（Coca-Cola 里的连字符不算），以及首尾标点
  // （电话会标题「America Movil：2026年第二季度…」会把冒号一起捕获进来）
  const s = raw
    .replace(/^(?:【[^】]*】)+|[|丨].*$/g, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/(?:[—–]|(?<![\p{Script=Latin}\d])-|-(?![\p{Script=Latin}\d])).*$/u, '')
    .replace(/^[\s：:，,、.。·|/-]+|[\s：:，,、.。·|/-]+$/g, '')
    .trim();
  // 英文公司名常超过 14 个字符（Constellation Energy），可“US Regional Banks：下调评级”也一样长。
  // 业绩电话会和目标价一定是说某一家公司，只有这时才放宽
  const english = /^[\p{Script=Latin}\d\s.,&'’!/+-]+$/u.test(s);
  const call = title.includes('电话会') && /业绩|财报|季度|财年/.test(title);
  if (s.length < 2 || s.length > (english && (call || title.includes('目标价')) ? 48 : 14)) return null;
  if (english && GENERIC_ENGLISH.test(s) && !call) return null;
  // 纯行业词/纯数字不算公司
  const generic = (name: string) =>
    name.length < 2 || NOT_COMPANY.has(name) || INDEX_NAME.test(name) || /^[\d\s%.]+$/.test(name) || [GENERIC_TAIL, GENERIC_NAME, ABSTRACT, WHEN, PLACE, NOT_NAME].some((r) => r.test(name));
  if (generic(s)) return null;
  // “招商银行2026年中报”“桥水创始人达利欧”只留前面的公司
  const name = s.replace(/\s*(?:20\d{2}\s*(?:财?年|[HQ]\d)|创始人|董事长|首席|总裁|秘书长|发言人|CEO).*$/, '');
  return generic(name) ? null : name;
}

export interface CompanyFacet {
  name: string;
  count: number;
  /** 命中该公司的报告 id 与来源分类 */
  refs: Array<{ id: string; title: string; time: string; category: string }>;
}

/** 把一批报告聚合成公司分面，按出现次数降序。 */
export function buildCompanyFacets(
  items: Array<{ id: string; title: string; time: string; category?: string }>,
): CompanyFacet[] {
  const map = new Map<string, CompanyFacet>();
  for (const it of items) {
    for (const name of extractCompanies(it.title)) {
      const f = map.get(name) ?? { name, count: 0, refs: [] };
      addRef(f, { id: it.id, title: it.title, time: it.time, category: it.category ?? 'company' });
      map.set(name, f);
    }
  }
  return mergeAliases([...map.values()]).sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
}

/** 列表翻页时同一篇可能出现两次，只算一篇。编号只在同一分类里唯一，企业研究和电话会可能撞号。 */
function addRef(facet: CompanyFacet, ref: CompanyFacet['refs'][number]): void {
  if (facet.refs.some((r) => r.id === ref.id && r.category === ref.category)) return;
  facet.refs.push(ref);
  facet.count = facet.refs.length;
}

/** 中文名字只多出这些字，才是同一家公司：“美的”和“美的集团”。“平安”和“平安好医生”、“长江”和“长江电力”是两家。 */
const COMPANY_FORM = /^(?:集团|股份|控股|有限|公司)+$/;

/**
 * 合并同一家公司的长短写法：词典给「Stifel」，电话会标题给「Stifel Financial」。
 * 短名是长名前缀时并入长名，引用去重后重算计数。
 */
function mergeAliases(facets: CompanyFacet[]): CompanyFacet[] {
  const byLength = [...facets].sort((a, b) => b.name.length - a.name.length);
  const kept: CompanyFacet[] = [];

  for (const f of byLength) {
    const host = kept.find((k) => {
      const long = k.name.toLowerCase();
      const short = f.name.toLowerCase();
      if (long === short || !long.startsWith(short) || (KNOWN_COMPANIES.has(k.name) && KNOWN_COMPANIES.has(f.name))) return false;
      const rest = long.slice(short.length);
      // 英文要 3 位以上，而且正好断在词尾（Stifel → Stifel Financial，Meta 不并入 Metaplanet）
      return /^[一-鿿]/.test(rest) ? COMPANY_FORM.test(rest) : short.length >= 3 && !/^[a-z0-9]/.test(rest);
    });
    if (!host) {
      kept.push(f);
      continue;
    }
    for (const ref of f.refs) addRef(host, ref);
  }

  return kept;
}
