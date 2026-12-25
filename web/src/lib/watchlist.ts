/** 自选和当前品种放在一起变，保证当前品种一定在自选里；自选为空时当前品种是空串。 */
export interface Watch {
  codes: string[];
  active: string;
}

const withCodes = (codes: string[], active: string): Watch => ({
  codes,
  active: codes.includes(active) ? active : (codes[0] ?? ''),
});

/** 有就移除，没有就加上。移除的正好是当前品种时，换到剩下的第一个。 */
export function toggleCode({ codes, active }: Watch, code: string): Watch {
  return withCodes(codes.includes(code) ? codes.filter((c) => c !== code) : [...codes, code], active);
}

/** 打开某个品种，不在自选里就先加进去。 */
export function openCode({ codes }: Watch, code: string): Watch {
  return { codes: codes.includes(code) ? codes : [...codes, code], active: code };
}
