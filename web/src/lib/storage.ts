/**
 * 浏览器可能整个禁掉 localStorage（隐私设置、企业策略、被嵌进别的页面），那时连读一下都会抛错。
 * 记不住设置只是小事，页面必须照常打开。
 */
export function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 存不了就只在这次打开时有效 */
  }
}
