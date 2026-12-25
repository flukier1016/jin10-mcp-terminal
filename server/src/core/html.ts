/**
 * 真正的 HTML 标签和注释。
 *
 * 只认列出来的标签名，属性也得写成“名字=值”：研报里“收益率<3.5%，减仓；若>4.5%，加仓”“利率<Fed目标>预期”
 * 用的是大于小于号，凡是尖括号就当标签删，会把中间的原文一起删掉。
 */
const NAMES =
  'a|abbr|address|article|aside|audio|b|big|blockquote|body|br|button|caption|center|cite|code|col|colgroup|dd|del|details|dfn|div|dl|dt|em|embed|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|li|link|main|mark|meta|nav|noscript|object|ol|option|p|pre|q|s|samp|script|section|select|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|textarea|tfoot|th|thead|time|title|tr|tt|u|ul|var|video|wbr';

export const HTML_TAG = new RegExp(
  `<!--(?:(?!<!--)[\\s\\S])*?-->|</?(?:${NAMES})(?:\\s+[\\w:@.-]+\\s*=[^<>]*)?\\s*/?>`,
  'gi',
);
