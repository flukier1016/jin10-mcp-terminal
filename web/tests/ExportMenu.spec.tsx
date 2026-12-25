import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportMenu } from '../src/components/ExportMenu';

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
