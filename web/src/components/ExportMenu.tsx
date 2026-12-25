import { useEffect, useRef, useState } from 'react';
import { apiUrl } from '../lib/runtime';

interface Props {
  /** 智堡不可用时隐藏"含研究"选项。 */
  wisburgOn: boolean;
}

const OPTIONS = [
  {
    key: 'html',
    icon: '🖨',
    label: 'HTML 报告',
    hint: '新标签打开，可直接打印成 PDF',
  },
  {
    key: 'md',
    icon: '📄',
    label: 'Markdown',
    hint: '下载 .md，可粘进微信 / 邮件 / 笔记',
  },
  {
    key: 'json',
    icon: '{ }',
    label: 'JSON',
    hint: '下载结构化数据，便于二次处理',
  },
] as const;

/**
 * 一键导出市场日报。
 *
 * 报告在服务端用内存快照生成 —— 不消耗金十额度，可以随便点；
 * 只有勾上"含智堡研究"才会多打 2 次智堡调用。
 */
export function ExportMenu({ wisburgOn }: Props) {
  const [open, setOpen] = useState(false);
  const [research, setResearch] = useState(wisburgOn);
  const boxRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const items = () => [...(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];

  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  /** 上下键在各项之间循环，Home、End 跳到两头。 */
  const onArrow = (e: React.KeyboardEvent) => {
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    all.at(to % all.length)?.focus();
  };

  const go = (format: string) => {
    const q = new URLSearchParams({ format });
    if (research && wisburgOn) q.set('research', '1');
    // HTML 走新标签（里面自带打印按钮），其余走下载
    if (format === 'html') {
      window.open(apiUrl(`/report?${q}`), '_blank', 'noopener');
    } else {
      q.set('download', '1');
      const a = document.createElement('a');
      a.href = apiUrl(`/report?${q}`);
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    setOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div
      className="export"
      ref={boxRef}
      // Tab 走出菜单就收起来
      onBlur={(e) => e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && setOpen(false)}
    >
      <button
        type="button"
        ref={triggerRef}
        className={`chip${open ? ' on' : ''}`}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown') return;
          e.preventDefault();
          setOpen(true);
        }}
        title="导出市场日报"
        aria-expanded={open}
        aria-haspopup="menu"
      >
        ⤓ 导出报告
      </button>

      {open && (
        <div className="export-menu" role="menu" aria-label="导出市场日报" ref={menuRef} onKeyDown={onArrow}>
          <div className="export-head">市场日报</div>
          {OPTIONS.map((o) => (
            <button
              type="button"
              key={o.key}
              className="export-item"
              role="menuitem"
              tabIndex={-1}
              onClick={() => go(o.key)}
            >
              <i aria-hidden="true">{o.icon}</i>
              <span>
                <b>{o.label}</b>
                <em>{o.hint}</em>
              </span>
            </button>
          ))}

          {wisburgOn && (
            <label className="export-opt">
              <input
                type="checkbox"
                role="menuitemcheckbox"
                tabIndex={-1}
                checked={research}
                onChange={(e) => setResearch(e.target.checked)}
              />
              <span>
                含智堡研究
                <em>额外 2 次智堡调用</em>
              </span>
            </label>
          )}

          <div className="export-foot">行情 / 日历 / 快讯来自服务端快照，导出不消耗金十额度</div>
        </div>
      )}
    </div>
  );
}
