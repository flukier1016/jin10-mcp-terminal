/** 上游给的链接只放行 http 和 https；javascript:、data: 这类和写坏的地址一律当作没有链接。 */
export function safeUrl(raw: string | null | undefined): string | undefined {
  try {
    const url = new URL(raw ?? '');
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}
