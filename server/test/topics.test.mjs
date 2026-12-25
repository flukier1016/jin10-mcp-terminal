import assert from 'node:assert/strict';
import test from 'node:test';

import { TOPICS, TOPIC_BY_KEY, buildCompanyFacets, extractCompanies, mentions, topicHits } from '../dist/core/topics.js';
import { analyzeResearch, extractConclusion } from '../dist/matrix/extract.js';

const hits = (key, text) => topicHits(TOPIC_BY_KEY.get(key), text);
const tags = (dimension, ...args) => analyzeResearch(...args).tags.filter((t) => t.dimension === dimension).map((t) => t.value);

test('英文关键词按整词认，不会从别的单词里拆出来', () => {
  assert.equal(mentions('Thailand said again', 'AI'), false);
  assert.equal(mentions('Hawaii retail', 'AI'), false);
  assert.equal(mentions('生成式AI需求', 'AI'), true);
  assert.equal(mentions('AI-driven capex', 'AI'), true);
  assert.equal(mentions('美国cpi超预期', 'CPI'), true);
  assert.equal(hits('ai', 'Taiwan exports rose in May'), 0);
});

test('央行：欧洲、日本等央行的内容不再算到中国央行头上', () => {
  for (const foreign of ['欧洲央行维持利率不变', '日本央行会议纪要', '多国央行购金', '英国央行意外降息']) {
    assert.equal(hits('pboc', foreign), 0, foreign);
  }
  for (const domestic of ['央行下调存款准备金率', '中国央行开展逆回购', '中国人民银行公告', '本月LPR报价持平', '今日，央行公告']) {
    assert.equal(hits('pboc', domestic), 1, domestic);
  }
});

test('欧元区宏观不算欧元汇率，美元计价不算美元主题', () => {
  assert.equal(hits('eur', '欧元区通胀回落'), 0);
  assert.equal(hits('eur', '欧元兑美元升破1.17'), 1);
  assert.equal(hits('usd', '目标价上调至108美元'), 0);
  assert.equal(hits('usd', '美元走弱利好新兴市场'), 1);
});

test('每个主题都能被自己的名字命中，发给上游的搜索词不为空', () => {
  for (const topic of TOPICS) {
    assert.ok(topic.keywords[0].trim(), topic.key);
    assert.ok(topicHits(topic, `${topic.keywords[0]}走强`) > 0, topic.label);
  }
});

test('“A股”“日股”这类短词不会从别的词里拆出来', () => {
  assert.equal(mentions('Meta股价创新高', 'A股'), false);
  assert.equal(mentions('RISK海力士', 'SK海力士'), false);
  assert.equal(mentions('沪深A股普涨', 'A股'), true);
  for (const text of ['Nvidia股价回落', '当日股价上涨5%', '今日股市回顾', '7月10日股市收涨', '每日经济新闻报道', '近日经营数据改善', '中东部地区电厂日耗回升', '国庆黄金周出行', '资金价格上行',
    '以上证据表明需求走弱', '恒生电子发布新品', '盐田港股份有限公司', '棕榈油价格上调', '铜锣湾商铺租金', '据华尔街见闻报道', '据日经报道', '周日股市休市']) {
    assert.deepEqual(TOPICS.filter((topic) => topicHits(topic, text)).map((topic) => topic.label), [], text);
    assert.deepEqual(tags('region', text), [], text);
  }
  for (const text of ['中日经贸关系', '中东欧增长放缓', '标普下调法国评级']) assert.deepEqual(TOPICS.filter((topic) => topicHits(topic, text)).map((topic) => topic.label), [], text);
  for (const text of ['看多日股', '本周日经225上涨2%', '上周日股大涨', '交易日经225期货', '2026日股展望', '东京东证指数走强']) assert.equal(hits('jp', text), 1, text);
  for (const [key, text] of [['ashare', '上证指数收涨'], ['hk', '恒生科技指数走强'], ['hk', '香港股市回暖'], ['us', '标普500创新高'], ['oil', '国际油价回落'], ['copper', '电解铜库存下降']]) assert.equal(hits(key, text), 1, text);
  assert.equal(hits('geo', '中东局势推升地缘风险'), 2);
  assert.equal(hits('gold', '金价创新高'), 1);
});

test('货币只是计价单位时，不算主题也不算地区；换成在谈汇率就都认得', () => {
  for (const [key, ...texts] of [
    ['usd', '目标价108美元', '数十亿美元投资', '100多美元', '布伦特原油（美元/桶）', '以美元计价', '中资美元债', '股价（美元）', '单位：美元', '美元基金募资放缓', '美元树：业绩点评'],
    ['jpy', '目标价上调至3500日元', '今日元宇宙板块走强', '今日元旦休市'], ['eur', '目标价50欧元'], ['gbp', '目标价25英镑'],
    ['cny', '营收120亿元人民币', '营收人民币120亿元', '发行人民币普通股'],
  ]) for (const text of texts) {
    assert.equal(hits(key, text), 0, text);
    assert.deepEqual(tags('region', text), [], text);
  }
  assert.equal(hits('usd', '中美元首会晤'), 0);
  for (const text of ['美元反弹能否持续', '弱势美元与新兴市场', '做空美元拥挤', '美元见顶', '看多美元', '1美元兑人民币报7.11', '美元/日元', '美元首次跌破100', '2026美元展望']) assert.ok(hits('usd', text), text);
  assert.ok(hits('jpy', '美元日元升破160') && hits('cny', '美元人民币汇率'));
  assert.deepEqual(tags('region', '富国银行：维持超配评级', '', '目标价上调至108美元。'), []);
});

test('“国内”“央行”“国债”前面写着别的国家时，不算到中国或美国头上', () => {
  for (const text of ['扩大国内需求', '国内经济温和修复', '全国国内旅游人次', '市场预期央行降准']) assert.deepEqual(tags('region', text), ['中国'], text);
  for (const text of ['美国国内生产总值超预期', '美国国内需求稳健', '美国二季度国内最终销售走弱']) assert.deepEqual(tags('region', text), ['美国'], text);
  assert.deepEqual(tags('region', '德国内需疲弱'), ['欧洲']);
  for (const text of ['关注央行动态', '预计央行下调利率', '二季度央行货币政策报告', '7月10日央行开展逆回购', '首个工作日央行开展逆回购', '周日央行宣布降准', '其中央行净投放']) assert.equal(hits('pboc', text), 1, text);
  for (const text of ['欧央行料再降息', '日央行加息', '印度央行按兵不动', '各国央行', '央行购金支撑金价', '中央行政区']) assert.equal(hits('pboc', text), 0, text);
  for (const text of ['日央行加息', '本周日央行议息']) assert.equal(hits('boj', text), 1, text);
  assert.equal(hits('ecb', '欧央行料再降息'), 1);
  assert.equal(hits('ecb', '北欧央行按兵不动'), 0);
  for (const text of ['美国国债拍卖', '美国财政部拍卖国债', '美国10年期国债', '中美国债利差', 'US Treasury yields']) assert.equal(hits('ust', text), 1, text);
  for (const text of ['日本国债收益率创新高', '中国国债收益率下行', '美国债务上限']) assert.equal(hits('ust', text), 0, text);
});

test('外国央行和“超级央行周”不算到中国头上，“叠加央行降准”这类照认', () => {
  for (const text of ['加央行降息25个基点，加元走弱', '美加央行同日议息', '土央行意外加息500个基点', '印央行按兵不动', '巴基斯坦央行维持利率不变', '哈萨克斯坦央行上调基准利率', '塞尔维亚央行按兵不动', '冰岛央行意外加息', '斯里兰卡央行降息', '蒙古央行上调政策利率', '超级央行周来袭：五大央行议息前瞻', '冰岛国内需求疲弱', '肯尼亚国内通胀回落']) {
    assert.equal(hits('pboc', text), 0, text);
    assert.ok(!tags('region', text).includes('中国'), text);
  }
  for (const text of ['增加央行逆回购投放', '叠加央行降准预期', '参加央行座谈会', '本土央行数字货币试点', '打印央行公告']) {
    assert.equal(hits('pboc', text), 1, text);
    assert.deepEqual(tags('region', text), ['中国'], text);
  }
  for (const text of ['增加国内投资', '内蒙古国内生产煤炭外运', '三亚国内航班恢复']) assert.deepEqual(tags('region', text), ['中国'], text);
});

test('地区：“中美”“日韩”连写时每个字各算一个地区，欧洲和亚太的国家也认得', () => {
  for (const [regions, ...texts] of [
    ['中国 美国', '中美双方继续暂停加征关税', '近日中美经贸团队磋商', '中美元首会晤', '中美国债利差倒挂', '中美股市双双收涨', '美中贸易全国委员会发布报告', '复印中美协议文本'],
    ['中国 日本', '中日经贸关系', '日中关系降温'],
    ['中国 欧洲', '中欧班列开行量增长', '欧盟对中国电动车加税'],
    ['中国', '中俄天然气管道签约', '对华关税再加码', '其中国内市场回暖'],
    ['美国', '美俄会谈在阿拉斯加举行', '谈判中美国代表离场', '交易中美股期货走低'],
    ['美国 欧洲', '美欧达成贸易协议框架', '欧美光模块需求高景气', '欧美国家集体加息'],
    ['美国 亚太', '美韩关税谈判落地', '美印贸易协议临近', '越南美国贸易协定'],
    ['日本 亚太', '日韩股市集体走低'],
    ['中国 日本 亚太', '中日韩自贸谈判重启'],
    ['欧洲', '标普下调法国评级', '中东欧增长放缓', '欧盟碳关税细则公布', '德国财政扩张', '瑞士央行降息', '欧股收跌'],
    ['亚太', '新加坡出口超预期', '澳洲联储维持利率不变', '印尼限制镍矿出口', '韩元跌至1480'],
  ]) for (const text of texts) assert.deepEqual(tags('region', text), regions.split(' '), text);
});

test('地区：字撞在一起的不算，日期后面的“本公司”“本周”不是日本', () => {
  for (const text of ['拉美国家货币普遍贬值', '南美国家大豆出口创新高', '其中美光科技领涨', '竞争中美团仍领先', '其中国际业务占比提升', '高中美术用品销售走弱', '完美日记母公司业绩点评', '精美欧式家具出口', '商汤日日新大模型升级', '今日中午发布公告', '生产线中日均产量', '美中不足的是利润率', '对华为禁令升级',
    '截至6月30日本集团营业收入增长12%', '9月30日本公司现金充裕', '今日本周重要数据一览', '近日本币走强', '今日债市回顾',
    // 这些是写报告的机构，不是在谈那个国家
    '法国兴业银行：黄金目标价上调', '荷兰国际集团：油价见顶', '德国商业银行：维持铜价预测', '新加坡华侨银行：金价看涨']) {
    assert.deepEqual(tags('region', text), [], text);
  }
  for (const text of ['如今日本通胀已现粘性', '临近日本大选', '2026日本经济展望', 'G7日本轮值主席国声明', '日债收益率飙升', '9月30日日本央行公布纪要']) assert.deepEqual(tags('region', text), ['日本'], text);
  for (const text of ['德国银行业盈利改善', '法国银行业监管趋严']) assert.deepEqual(tags('region', text), ['欧洲'], text);
});

test('季度、星期几后面的“美元”“日股”照认，不当成金额和日期', () => {
  for (const [key, region, ...texts] of [
    ['usd', '美国', 'Q4美元或延续弱势', '2027H1美元走弱', '4Q26美元承压', '周五美元走强'],
    ['eur', '欧洲', 'Q1欧元承压'],
    ['jp', '日本', '周三日股高开', '星期五日股收跌', '上周一日股休市'],
    ['boj', '日本', '周五日央行议息', '礼拜四日央行公布纪要'],
  ]) for (const text of texts) {
    assert.equal(hits(key, text), 1, text);
    assert.deepEqual(tags('region', text), [region], text);
  }
  for (const text of ['十一日央行开展逆回购', '周日央行宣布降准', '星期日央行宣布降准']) {
    assert.equal(hits('pboc', text), 1, text);
    assert.equal(hits('boj', text), 0, text);
  }
  for (const text of ['目标价4美元', '降价五美元', '三十美元一桶']) assert.equal(hits('usd', text), 0, text);
  assert.equal(hits('jp', '连续三日股价上涨'), 0);
});

test('标题里常用的简称都认得：股指、商品、央行、经济数据、地缘', () => {
  for (const [key, ...texts] of [
    ['ashare', '沪指收涨0.6%', '沪指明显回落', '沪指出现回调', '深成指跌0.5%', '深证成指走强', '创业板指大涨3%', '沪深300股指期货贴水收窄', '科创50指数创年内新高', '中证1000走强', '北证50指数大涨6%', '两市成交额突破2万亿元'],
    ['hk', '恒指收跌1.2%', '国企指数午后转涨'],
    ['us', '纳指期货走低', '纳指引领反弹', '纳斯达克指数创收盘新高', '道指出现回调', '道琼斯指数收涨200点', '罗素2000指数领涨'],
    ['gold', '沪金主力合约创新高', '伦敦金现报4210美元', 'COMEX期金突破4300美元'],
    ['silver', '银价创2011年以来新高', '沪银夜盘涨3%', 'COMEX白银库存下降'],
    ['oil', '美油跌破60美元', '布油站上70美元', '布伦特期货走高', 'WTI原油期货收跌', 'OPEC+推迟增产'],
    ['gas', '亚洲LNG现货价格回落'],
    ['boj', '日银总裁植田和男发言要点', 'BOJ政策会议纪要公布'],
    ['fed', '沃什：不急于降息'],
    ['inflation', '美国核心PCE物价指数', '美国11月PPI年率录得2.7%', '通缩压力仍待化解', '欧元区HICP终值持平'],
    ['jobs', '美国初请失业金人数低于预期', '续请人数上升', '9月JOLTS职位空缺回落', 'ADP报告意外走弱'],
    ['geo', '俄乌双方互换战俘', '巴以第二阶段谈判启动', '伊以达成停火协议', '胡塞武装袭击商船', '霍尔木兹海峡油轮遇袭', '红海航运恢复通行'],
    ['ai', '人工智能监管法案获通过', '国产大模型密集降价', 'DeepSeek发布新模型', 'ChatGPT周活用户突破8亿'],
  ]) for (const text of texts) assert.ok(hits(key, text) > 0, `${key} ${text}`);
});

test('字撞在一起的不算：黄金交叉、现金价差、赛道指数、贸易帐、以军工为代表', () => {
  for (const text of ['均线形成黄金交叉', '现金价差交易拥挤', '资金价格上行', '沪金融局发布新规', '伦敦金属交易所公告', '伦敦银行间市场', '沪银行业不良率下降', '白银市政府工作会议',
    '菜籽油价格创两年新高', '豆油价差走阔', '中美油气设备合作', '节日银行网点安排', '10日银行间市场资金面平稳', '本日股市交投清淡', '拉美股市反弹', '拉美债券基金',
    '医疗赛道指数发布', '通道指标显示超买', '据外媒报道指出', '报道指，该公司拟裁员', '社保缴纳指南发布', '采纳指引修订意见', '沪指导意见出台', '中证金融增资', '沪深港通扩容',
    '农作物价格指数回升', '非农业务收入占比提升', '公司就业绩波动作出说明', '年初请辞的首席执行官', '1月贸易帐公布', '贸易商囤货意愿下降', '以军工为代表的板块走强', '以伊利为代表的乳企提价', '古巴以外的加勒比经济体', '红海市场中的差异化竞争']) {
    assert.deepEqual(TOPICS.filter((topic) => topicHits(topic, text)).map((topic) => topic.label), [], text);
  }
});

test('公司名：基点、普通英文单词不会被当成公司', () => {
  for (const title of ['欧央行料再降25BP', '利差收窄 10 BP', '收益率上行5个BP', 'Artificial Intelligence outlook', 'Base Metals weekly', 'Optical networks 需求', 'Armed conflict 升级']) {
    assert.deepEqual(extractCompanies(title), [], title);
  }
  assert.deepEqual(extractCompanies('BP减产计划'), ['BP']);
  assert.deepEqual(extractCompanies('Alphabet云加速但资本开支承压'), ['谷歌']);
});

test('公司名：同一家的长短写法、中英文写法只算一家', () => {
  assert.deepEqual(extractCompanies('阿里巴巴云业务提速'), ['阿里巴巴']);
  assert.deepEqual(extractCompanies('阿里上调资本开支'), ['阿里巴巴']);
  assert.deepEqual(extractCompanies('西屋制动（Wabtec）2026年第二季度业绩电话会'), ['西屋制动']);
  assert.deepEqual(extractCompanies('NVIDIA 与英伟达供应链'), ['英伟达']);
  assert.deepEqual(extractCompanies('Stifel Financial 2026年第二季度业绩电话会'), ['Stifel']);
  assert.deepEqual(new Set(extractCompanies('英伟达与AMD：谁的份额更稳')), new Set(['英伟达', 'AMD']));
});

test('冒号前面是主题、地区、行业时不算公司；真公司照常认出来', () => {
  for (const title of ['黄金：涨势未尽', '美联储：九月见', '中国：出口韧性', '原油市场：供需再平衡', '全球宏观：波动回归', '美国经济：软着陆', '美国2026年第二季度GDP前瞻']) {
    assert.deepEqual(extractCompanies(title), [], title);
  }
  assert.deepEqual(extractCompanies('富国银行：不良贷款下降'), ['富国银行']);
  assert.deepEqual(extractCompanies('America Movil：2026年第二季度业绩电话会'), ['America Movil']);
});

test('公司名：字撞在一起的不算，同一系的上市公司各归各', () => {
  for (const title of ['欧美光伏需求展望', '中美光伏关税落地', '加快手术机器人国产化', '欧美团队扩张', '东京东证指数走强', '航空客运量恢复', '需求略微软化', '晨星三星评级调整', '苹果期货主力合约走弱', 'Meta分析：GLP-1疗效', '特朗普：关税新政', 'IMF：全球增长展望', '美国财政部：发债计划', '国际能源署：需求放缓', '回顾2026年第二季度市场', '黄金需求趋势2026年第二季度报告', '第三方支付：监管落地', '一图看懂：美联储路径', '今日要闻：关税',
    '美股科技巨头2026年第二季度业绩综述', 'A股上市公司2026年中报综述', '沪深300成分股2026年第二季度财报', '标普500：年末目标点位上调']) {
    assert.deepEqual(extractCompanies(title), [], title);
  }
  for (const [title, name] of [['京东方A：面板价格回升', '京东方'], ['京东方面临价格压力', '京东方'], ['京东方面回应', '京东'], ['阿里健康：业绩点评', '阿里健康'], ['比亚迪电子：业绩点评', '比亚迪电子'], ['空客订单创新高', '空客'], ['微软云加速', '微软']]) {
    assert.deepEqual(extractCompanies(title), [name], title);
  }
});

test('公司名：官方机构、人物、栏目、媒体、题材和统称都不算，数字中间的冒号也不是在引出下文', () => {
  for (const title of ['日本央行行长植田和男：将继续加息', '美国财长贝森特：关税不会取消', '中国商务部发言人：坚决反对', '特朗普关税2.0：影响评估', '美联储褐皮书：经济活动小幅下降', 'FOMC minutes：多数官员支持降息', '达利欧：警惕债务周期',
    '快讯：日本央行维持利率不变', '图说：全球半导体周期', '早盘速递：市场情绪回暖', '宏观深度：财政发力的空间', '收评：三大股指缩量调整', '独家：某券商大幅裁员', '外媒：OPEC+考虑推迟增产', '路透：OPEC+或提前增产', '新华社：国常会部署稳增长',
    '稳定币：美元霸权的新工具', '人形机器人：量产元年', 'AI泡沫：历史会重演吗', 'AI眼镜：出货量超预期', '谁在抛售美债：来自TIC的证据', '超级央行周来袭：五大央行议息前瞻', '某公司：拟申请破产',
    '上市银行2026年中报综述', '制造业2026年第二季度景气调查', '工业企业2026年中报业绩分析', '私募基金2026年三季度持仓分析',
    '北京时间20:30，美国公布7月CPI', '某公司宣布10:1拆股', '截至15:00：沪指跌0.3%',
    '中美光刻机竞争格局', '欧美光模块需求高景气', '伊朗最高领袖阿里·哈梅内伊发表讲话', '苹果产区降雨偏多，新季苹果或减产', '收益率上行数BP', 'apple orchards and shell companies']) {
    assert.deepEqual(extractCompanies(title), [], title);
  }
});

test('公司名：时间、国名、抽象名词和商品放在冒号前面也不算，长得像的真公司照认', () => {
  for (const name of ['本周', '12月23日', '四季度', '年初以来', '星期五', '26Q4', '巴西', '乌克兰', '哈萨克斯坦', '非洲', '中美关系', '欧洲国防', '全球AI竞赛', '英国预算案', '美国消费者', '南向资金', '市场份额', '财报季', '小盘股', '消费税', '牛市', '铁矿石', '食品饮料', '固收+', '【独家】本周']) {
    assert.deepEqual(extractCompanies(`${name}：最新变化`), [], name);
  }
  for (const name of ['今天国际', '新天绿能', '中天科技', '富国', '融创中国', '东亚银行', '美国运通', '日本制铁', '韩国电力', '中欧基金', '圆通速递', '广电计量', '永辉超市', '联想控股', '中国中免', '海南免税', '浪潮', '唯品会']) {
    assert.deepEqual(extractCompanies(`${name}：业绩点评`), [name]);
  }
  assert.deepEqual(extractCompanies('字节：豆包日活破亿'), ['字节跳动']);
  assert.deepEqual(extractCompanies('【晨报】华泰证券|固收：利率震荡'), ['华泰证券']);
});

test('公司名：不是企业研究和电话会的，冒号前面要看得出确实是公司才算', () => {
  // 停用词表列不全的说法，企业研究里几乎不会这么起标题
  for (const title of ['土地拍卖：成交量回升', '罢工：港口作业停摆', '早安：隔夜要闻', '厄尔尼诺：农产品减产风险', '华尔街：年末仓位拥挤', '社区银行：风险再评估']) {
    assert.deepEqual(extractCompanies(title, false), [], title);
  }
  for (const [title, name] of [['泡泡玛特：上调目标价', '泡泡玛特'], ['万华化学：业绩点评', '万华化学'], ['中信证券：四季度展望', '中信证券'], ['富国银行：不良贷款下降', '富国银行'], ['英伟达：新一代架构', '英伟达'], ['安踏体育 2026年第二季度业绩电话会', '安踏体育']]) {
    assert.deepEqual(extractCompanies(title, false), [name], title);
  }
  assert.deepEqual(extractCompanies('泡泡玛特：海外门店提速'), ['泡泡玛特']);
  assert.deepEqual(extractCompanies('泡泡玛特：海外门店提速', false), []);
});

test('公司名：全角和全大写照认，后面的报告期和职务去掉，名字和统称有点像的真公司不受影响', () => {
  for (const [title, name] of [['ＡＭＤ发布新一代加速卡', 'AMD'], ['ＮＶＩＤＩＡ市值突破5万亿美元', '英伟达'], ['TESLA交付量创新高', '特斯拉'], ['META上调资本开支', 'Meta'], ['McDonalds同店销售回升', '麦当劳'], ['新东方甄选发布业绩', '东方甄选'], ['其中美光科技领涨', '美光'],
    ['招商银行2026年中报：息差企稳', '招商银行'], ['宁波银行2026Q3：不良率下降', '宁波银行'], ['桥水创始人达利欧：警惕债务周期', '桥水'], ['知情人士：英伟达将推新款芯片', '英伟达']]) {
    assert.deepEqual(extractCompanies(title), [name], title);
  }
  assert.deepEqual(tags('topic', '美国ＣＰＩ与ＡＩ资本开支'), ['通胀', 'AI 算力']);
  for (const name of ['万科企业', '洛阳钼业', '中国铝业', '华夏基金', '上海银行', '美国银行', '沪农商行', '联储证券', '新华保险', '东方资产', '分众传媒', '虎牙直播', '万国数据', '北方稀土', '新松机器人', '巴里克黄金']) {
    assert.deepEqual(extractCompanies(`${name}：业绩点评`), [name]);
  }
});

test('英文电话会标题：长名字、带连字符的名字都认得全，普通英文短语不算公司', () => {
  const names = ['Lockheed Martin', 'Bank of America', 'American Express', 'Texas Instruments', 'Constellation Energy', 'Norfolk Southern', 'Johnson & Johnson', 'Northrop Grumman', 'General Dynamics', 'Booking Holdings', 'Union Pacific', 'Coca-Cola', 'ServiceNow', 'T-Mobile US', 'Wells Fargo', 'Marsh & McLennan', 'Public Service Enterprise Group', 'Cboe Global Markets', "L'Oréal"];
  for (const name of names) assert.deepEqual(extractCompanies(`${name} 2026年第二季度业绩电话会`), [name]);
  // 词典里有中文名的归到中文名下，分面里不会一家拆成两行
  assert.deepEqual(extractCompanies('Applied Materials 2026年第二季度业绩电话会'), ['应用材料']);
  assert.deepEqual(extractCompanies('安踏体育-首次覆盖：买入'), ['安踏体育']);
  assert.deepEqual(extractCompanies('Constellation Energy：上调目标价'), ['Constellation Energy']);
  // 行业短语和公司名一样长，标题里的“评级”“买入”分不出是哪一种，这时宁可不认
  for (const title of ['US Regional Banks：下调评级', 'Global Semiconductor Equipment：上调评级', 'Artificial Intelligence：维持超配评级', 'Electric Vehicles：买入时机', 'US Regional Banks 2026年第二季度财报前瞻', 'AI Infrastructure：专家电话会纪要']) {
    assert.deepEqual(extractCompanies(title), [], title);
  }
  for (const title of ['Global Markets Outlook 2026年第二季度', 'Gold Demand Trends 2026年第二季度报告', 'Global Economic Outlook 2026年第二季度业绩前瞻', 'Emerging Markets Equities：维持超配', 'Artificial Intelligence：算力需求持续', 'Morning Brief：非农前瞻', 'FX Weekly：美元走弱', 'The Week Ahead：通胀']) {
    assert.deepEqual(extractCompanies(title), [], title);
  }
});

test('公司分面：长短名合并、同号不同类不互相覆盖、同一篇不重复计数、按篇数排序', () => {
  const facets = buildCompanyFacets([
    { id: '1', title: 'Teck：上调评级', time: '', category: 'company' },
    { id: '1', title: 'Teck Resources 2026年第二季度业绩电话会', time: '', category: 'ec' },
    { id: '2', title: 'Metaplanet：增持比特币', time: '', category: 'company' },
    { id: '3', title: 'Meta加码AI', time: '', category: 'company' },
    { id: '3', title: 'Meta加码AI', time: '', category: 'company' },
  ]);
  const byName = Object.fromEntries(facets.map((f) => [f.name, f.count]));
  assert.equal(byName['Teck Resources'], 2);
  assert.equal(byName.Metaplanet, 1, 'Meta 不能并进 Metaplanet');
  assert.equal(byName.Meta, 1, '同一篇出现两次只算一篇');
  assert.equal(facets[0].name, 'Teck Resources');
});

test('公司分面：名字开头一样的两家公司不会并成一家', () => {
  const titles = ['京东：业绩点评', '京东方A：面板涨价', '京东物流：业绩点评', '比亚迪：销量点评', '比亚迪电子：业绩点评'];
  const facets = buildCompanyFacets(titles.map((title, i) => ({ id: String(i), title, time: '' })));
  assert.deepEqual(facets.map((f) => `${f.name} ${f.count}`).sort(), ['京东 1', '京东方 1', '京东物流 1', '比亚迪 1', '比亚迪电子 1'].sort());
});

test('公司分面：短名只和自己的“集团”“股份”合并，不并进同一个开头的别家', () => {
  const titles = ['平安：寿险点评', '平安好医生：业绩点评', '长江：来水点评', '长江电力：业绩点评', '中信：业绩点评', '中信证券：业绩点评', 'TCL：业绩点评', 'TCL电子：业绩点评', '美的：排产点评', '美的集团：业绩点评'];
  const facets = buildCompanyFacets(titles.map((title, i) => ({ id: String(i), title, time: '' })));
  assert.deepEqual(facets.map((f) => `${f.name} ${f.count}`).sort(), ['平安 1', '平安好医生 1', '长江 1', '长江电力 1', '中信 1', '中信证券 1', 'TCL 1', 'TCL电子 1', '美的集团 2'].sort());
});

test('矩阵标签：英文研报不再一律打上 AI 标签，观点和期限照常识别', () => {
  assert.ok(!tags('topic', 'Thailand: tourism said to recover', '', 'Air travel again gains').includes('AI 算力'));
  assert.ok(tags('topic', '生成式 AI 拉动算力投资').includes('AI 算力'));
  assert.ok(!tags('topic', '欧洲央行：按兵不动').includes('中国央行'));
  assert.ok(tags('topic', '欧洲央行：按兵不动').includes('欧洲央行'));
  assert.deepEqual(tags('stance', '下调评级，需求疲弱'), ['偏空']);
  assert.deepEqual(tags('stance', '上调目标价但下调盈利预测'), ['分歧']);
  assert.deepEqual(tags('horizon', '未来3个月偏强'), ['短期']);
});

test('结论只取原文：优先结论小节，其次摘要，去掉图片和链接标记', () => {
  const body = '## 背景\n很长的背景介绍文字很长的背景介绍文字\n\n## 核心结论\n**维持增持**，见[附录](https://x.example)。产能利用率改善，利润率有望修复。\n\n## 风险\n无';
  const conclusion = extractConclusion('', body);
  assert.equal(conclusion, '维持增持，见附录。产能利用率改善，利润率有望修复。');
  assert.equal(extractConclusion('这是一段足够长的摘要文字，用来当结论使用。', '正文没有小节'), '这是一段足够长的摘要文字，用来当结论使用。');
  assert.ok(extractConclusion('', `## 结论\n${'很长的一句话。'.repeat(400)}`).length <= 1_201);
  assert.equal(extractConclusion('', ''), '');
});
