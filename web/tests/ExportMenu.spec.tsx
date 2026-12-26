import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportMenu } from '../src/components/ExportMenu';
import { apiError, deferred, settle, stubApi } from './support';

const trigger = () => screen.getByRole('button', { name: /导出报告/ });
const menu = () => screen.queryByRole('menu');
/** 焦点现在在哪一项。 */
const at = () => document.activeElement?.closest('button, label')?.textContent;

describe('导出菜单的键盘操作', () => {
  beforeEach(() => {
    render(
      <>
        <ExportMenu wisburgOn />
        <button type="button">后面的按钮</button>
      </>,
    );
    trigger().focus();
  });

  it('打开就落在第一项，上下键循环走，Home 和 End 跳到两头', async () => {
    await userEvent.keyboard('{Enter}');
    expect(at()).toContain('HTML 报告');
    await userEvent.keyboard('{ArrowDown}');
    expect(at()).toContain('Markdown');
    await userEvent.keyboard('{ArrowUp}{ArrowUp}');
    expect(at()).toContain('含智堡研究');
    await userEvent.keyboard('{ArrowDown}');
    expect(at()).toContain('HTML 报告');
    await userEvent.keyboard('{End}');
    expect(at()).toContain('含智堡研究');
    await userEvent.keyboard('{Home}');
    expect(at()).toContain('HTML 报告');
  });

  it('在按钮上按向下键也能打开', async () => {
    await userEvent.keyboard('{ArrowDown}');
    expect(at()).toContain('HTML 报告');
  });

  it('空格勾选“含智堡研究”，菜单不收起，读屏听得到勾没勾', async () => {
    await userEvent.keyboard('{Enter}{End}');
    const research = screen.getByRole<HTMLInputElement>('menuitemcheckbox', { name: /含智堡研究/ });
    expect(research.checked).toBe(true);
    await userEvent.keyboard(' ');
    expect(research.checked).toBe(false);
    expect(menu()).toBeTruthy();
  });

  it('Esc 收起，焦点回到按钮；Tab 走出去也收起，不留在页面上挡着', async () => {
    await userEvent.keyboard('{Enter}{Escape}');
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    await userEvent.keyboard('{Enter}');
    await userEvent.tab();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '后面的按钮' }));
  });

  it('选了一项就收起，焦点回到按钮', async () => {
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    await userEvent.keyboard('{Enter}{Enter}');
    expect(opened).toHaveBeenCalledWith(expect.stringContaining('format=html'), '_blank', 'noopener');
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});

it('网页报告的涨跌颜色和页面上选的一致', async () => {
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  const { rerender } = render(<ExportMenu wisburgOn={false} scheme="western" />);
  const openHtml = async () => {
    await userEvent.click(trigger());
    await userEvent.click(screen.getByRole('menuitem', { name: /HTML 报告/ }));
    return new URL(String(opened.mock.lastCall![0]), 'http://x').searchParams.get('scheme');
  };
  expect(await openHtml()).toBe('western');
  rerender(<ExportMenu wisburgOn={false} scheme="cn" />);
  expect(await openHtml()).toBeNull();
});

/** Node 22 的 fetch 给出的 Blob 没有跨 realm 的 FileReader 可读；Node 24 的那种又没有 text()。 */
async function blobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('读不出导出内容'));
    reader.readAsText(blob);
  });
}

describe('导出成文件', () => {
  const NAME = '市场日报-20260723-1200.md';
  const file = (disposition = `attachment; filename="market-report.md"; filename*=UTF-8''${encodeURIComponent(NAME)}`) =>
    new Response('# 市场日报', { headers: disposition ? { 'Content-Disposition': disposition } : {} });

  /** 存下来的文件名和内容。 */
  let saved: Array<[name: string, text: string]>;
  beforeEach(() => {
    // 读文件要等一拍，上一条用例晚到的别记到这一条头上
    const list: typeof saved = [];
    saved = list;
    const blobs = new Map<string, Blob>();
    Object.assign(URL, {
      createObjectURL: (blob: Blob) => {
        blobs.set(`blob:${blobs.size}`, blob);
        return `blob:${blobs.size - 1}`;
      },
      revokeObjectURL: () => undefined,
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      void blobText(blobs.get(this.href)!).then((text) => list.push([this.download, text]));
    });
  });
  afterEach(() => void Object.assign(URL, { createObjectURL: undefined, revokeObjectURL: undefined }));

  const start = async (reply: () => unknown, wisburgOn = true) => {
    const calls = stubApi(reply);
    render(<ExportMenu wisburgOn={wisburgOn} />);
    await userEvent.click(trigger());
    return () => calls.map((url) => Object.fromEntries(url.searchParams));
  };
  const pick = (name: RegExp) => settle(() => void fireEvent.click(screen.getByRole('menuitem', { name })));

  it('先取回来再存，用服务端起的中文名；存好了收起菜单，焦点回到按钮', async () => {
    const asked = await start(() => file());
    screen.getByRole('menuitem', { name: /Markdown/ }).focus();
    await pick(/Markdown/);
    await vi.waitFor(() => expect(saved).toEqual([[NAME, '# 市场日报']]));
    expect(asked()).toEqual([{ format: 'md', research: '1', download: '1' }]);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it.each([
    ['只有英文名', 'attachment; filename="market-report.md"', 'market-report.md'],
    ['中文名的编码写坏了', `attachment; filename="market-report.md"; filename*=UTF-8''%E5%B8`, 'market-report.md'],
    ['浏览器不给看文件名', '', '市场日报.md'],
  ])('%s，也有个能用的名字', async (_name, disposition, name) => {
    await start(() => file(disposition));
    await pick(/Markdown/);
    await vi.waitFor(() => expect(saved.map(([saved]) => saved)).toEqual([name]));
  });

  it('不勾“含智堡研究”就不带这个参数', async () => {
    const asked = await start(() => file());
    await userEvent.click(screen.getByRole('menuitemcheckbox', { name: /含智堡研究/ }));
    await pick(/JSON/);
    expect(asked()).toEqual([{ format: 'json', download: '1' }]);
  });

  it('智堡关着时没有“含智堡研究”，也不带这个参数', async () => {
    const asked = await start(() => file(), false);
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull();
    await pick(/JSON/);
    expect(asked()).toEqual([{ format: 'json', download: '1' }]);
  });

  it('正在取的时候看得出来，这时连点几下也只发一次', async () => {
    const reply = deferred();
    const asked = await start(() => reply.promise);
    await pick(/Markdown/);
    expect(trigger).toThrow();
    expect(screen.getByRole('button', { name: /导出中/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Markdown/ }).textContent).toContain('正在导出');
    await pick(/Markdown/);
    await pick(/JSON/);
    expect(asked()).toHaveLength(1);
    await settle(() => reply.resolve(file()));
    expect(menu()).toBeNull();
    expect(trigger()).toBeTruthy();
  });

  it('没导出来就在菜单里说明原因，页面不会被换掉，再点一次就是重试', async () => {
    const replies = [apiError(429, '请求太频繁，请稍后再试', 'rate_limit'), file()];
    await start(() => replies.shift());
    await pick(/Markdown/);
    expect(screen.getByRole('menuitem', { name: /Markdown/ }).textContent).toContain('请求太频繁，请稍后再试');
    expect(screen.getByRole('alert').textContent).toBe('没导出来：请求太频繁，请稍后再试');
    expect(saved).toEqual([]);

    await pick(/Markdown/);
    await vi.waitFor(() => expect(saved.map(([name]) => name)).toEqual([NAME]));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('断网时也有话说', async () => {
    await start(() => Promise.reject(new TypeError('Failed to fetch')));
    await pick(/JSON/);
    expect(screen.getByRole('menuitem', { name: /JSON/ }).textContent).toContain('网络不通');
  });

  it('等的时候把菜单收起来，没导出来仍看得到；打开看过原因再收起，就不再挂着', async () => {
    const reply = deferred();
    await start(() => reply.promise);
    await pick(/Markdown/);
    await userEvent.keyboard('{Escape}');
    await settle(() => reply.resolve(apiError(504, '数据源响应超时，请稍后再试')));
    const failed = screen.getByRole('button', { name: /导出失败/ });
    await userEvent.click(failed);
    expect(screen.getByRole('menuitem', { name: /Markdown/ }).textContent).toContain('数据源响应超时');
    await userEvent.keyboard('{Escape}');
    expect(trigger()).toBeTruthy();
  });

  it('等的时候人已经去了别处，存好了不把焦点抢回来', async () => {
    const reply = deferred();
    stubApi(() => reply.promise);
    render(
      <>
        <ExportMenu wisburgOn />
        <input aria-label="别处" />
      </>,
    );
    await userEvent.click(trigger());
    await pick(/Markdown/);
    await userEvent.click(screen.getByLabelText('别处'));
    await settle(() => reply.resolve(file()));
    expect(document.activeElement).toBe(screen.getByLabelText('别处'));
  });
});
