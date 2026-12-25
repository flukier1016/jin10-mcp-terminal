import { useEffect, useRef, useState } from 'react';
import { ApiError, report } from '../lib/api';
import { apiUrl } from '../lib/runtime';

interface Props {
  /** 智堡不可用时隐藏"含研究"选项。 */
  wisburgOn: boolean;
  /** 红涨绿跌还是绿涨红跌；不传就是红涨绿跌。 */
  scheme?: 'cn' | 'western';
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

type Format = (typeof OPTIONS)[number]['key'];

function save(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  // 有的浏览器过一会儿才开始读，不能马上收回
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/**
 * 一键导出市场日报。
 *
 * 报告在服务端用内存快照生成 —— 不消耗金十额度，可以随便点；
 * 只有勾上"含智堡研究"才会多打 2 次智堡调用。
 */
export function ExportMenu({ wisburgOn, scheme }: Props) {
  const [open, setOpen] = useState(false);
  const [research, setResearch] = useState(wisburgOn);
  /** 正在导出的那一种；带着 error 就是没导出来。 */
  const [job, setJob] = useState<{ format: Format; error?: string } | null>(null);
  const busy = job !== null && !job.error;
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
      // 原因看过了，收起菜单就算过去
      setJob((current) => (current?.error ? null : current));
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

  const close = () => {
    // 等文件的时候人已经去了别处，就不把焦点抢回来
    if (menuRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
    setOpen(false);
  };

  const go = async (format: Format) => {
    if (busy) return;
    const q = new URLSearchParams({ format });
    if (research && wisburgOn) q.set('research', '1');
    // HTML 走新标签，里面自带打印按钮。涨跌的颜色和页面上选的一致
    if (format === 'html') {
      if (scheme === 'western') q.set('scheme', scheme);
      window.open(apiUrl(`/report?${q}`), '_blank', 'noopener');
      return close();
    }
    // 其余先取回来再存。直接跳过去下载，没取到时整个终端页会被换成一行报错
    q.set('download', '1');
    setJob({ format });
    try {
      const { blob, name } = await report(q);
      save(blob, name ?? `市场日报.${format}`);
      setJob(null);
      close();
    } catch (e) {
      setJob({ format, error: e instanceof ApiError ? e.message : '网络不通' });
    }
  };

  const hintOf = ({ key, hint }: (typeof OPTIONS)[number]) => {
    if (job?.format !== key) return hint;
    return job.error ? `没导出来：${job.error}（再点一次重试）` : '正在导出…';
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
        ⤓ {busy ? '导出中…' : job && !open ? '导出失败' : '导出报告'}
      </button>
      {job?.error && (
        <span className="sr-only" role="alert">
          没导出来：{job.error}
        </span>
      )}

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
              aria-disabled={busy}
              onClick={() => void go(o.key)}
            >
              <i aria-hidden="true">{o.icon}</i>
              <span>
                <b>{o.label}</b>
                <em className={job?.error && job.format === o.key ? 'failed' : undefined}>{hintOf(o)}</em>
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
