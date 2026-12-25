const NAMES =
  'abbr|address|area|article|aside|audio|base|big|blockquote|body|br|button|canvas|caption|center|cite|code|col|colgroup|dd|del|details|dfn|dialog|div|dl|dt|em|embed|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|iframe|img|input|ins|kbd|label|li|link|main|map|mark|marquee|math|meta|nav|nobr|noscript|object|ol|optgroup|option|path|picture|pre|ruby|rp|rt|samp|script|section|select|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|tt|ul|var|video|wbr';

/**
 * 真正的 HTML 标签和注释；脚本和样式连里面的代码一起算，那不是给人看的文字。
 *
 * 只认列出来的标签名：研报里“收益率<3.5%，减仓；若>4.5%，加仓”“利率<Fed目标>预期”用的是大于小于号，
 * 凡是尖括号就当标签删，会把中间的原文一起删掉。单个字母的标签名还可能是变量（a<b and b>c），
 * 后面要么直接结束，要么写着“属性=值”才算。属性值和结尾的空白不能各写一段：两段都能吃空白，
 * 一个没写完的标签后面跟上几万个换行，就要试遍所有的切法，一篇卡住好几秒。
 */
export const HTML_TAG = new RegExp(
  [
    '<!--(?:(?!<!--)[\\s\\S])*?-->',
    '<(script|style)(?=[\\s/>])[^<>]*>(?:(?!</?\\1(?=[\\s/>]))[\\s\\S])*</\\1\\s*>',
    `</?(?:${NAMES})(?=[\\s/>])[^<>]*>`,
    '</?[abipqsu](?:\\s+[\\w:@.-]+\\s*=[^<>]*|\\s*/?)>',
  ].join('|'),
  'gi',
);
