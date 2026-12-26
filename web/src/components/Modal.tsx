import { useEffect, useId, useRef, type ReactNode } from 'react';

interface Props {
  /** 左上角的标题，读屏进来先念它。 */
  title: string;
  /** 关闭按钮的名字，例如“关闭资讯详情”。 */
  closeLabel: string;
  onClose: () => void;
  /** 标题和关闭按钮之间的内容。 */
  head?: ReactNode;
  className?: string;
  bodyClass?: string;
  children: ReactNode;
}

/** 包成一个 :is()，jsdom 才按页面上的先后给；逗号分开写，它会按这里的先后给，测试里就走乱了。 */
const FOCUSABLE = ':is(a[href], button:not(:disabled), input:not(:disabled), [tabindex="0"])';

/**
 * 弹窗外壳，四个弹窗共用。打开时焦点进来，Tab 只在里面转；
 * Esc、点遮罩、点叉都能关，关掉后焦点回到打开它的那个按钮。
 */
export function Modal({ title, closeLabel, onClose, head, className, bodyClass, children }: Props) {
  const titleId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  /** 在正文里按下、拖到遮罩上松开，不算点遮罩。不然选一段文字就会把弹窗关掉。 */
  const pressedOnMask = useRef(false);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    // 有搜索框的直接就能打字；没有的落在正文上，方向键和翻页键马上能滚
    (boxRef.current?.querySelector('input') ?? bodyRef.current)?.focus();
    return () => opener?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 输入法选字时的 Esc 是取消候选，不是关弹窗
      if (e.key === 'Escape' && !e.isComposing) onClose();
      const box = boxRef.current;
      if (e.key !== 'Tab' || !box) return;
      // 下一站自己定，不交给浏览器：Safari 按 Tab 默认只停输入框，会跑到底下那一页去
      e.preventDefault();
      const stops = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const at = stops.indexOf(document.activeElement as HTMLElement);
      // 走到头绕回另一头；点了空白处、焦点已经不在弹窗里的，从头接上
      const next = at < 0 ? (e.shiftKey ? -1 : 0) : at + (e.shiftKey ? -1 : 1);
      stops.at(next % stops.length)?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="overlay"
      onPointerDown={(e) => {
        pressedOnMask.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedOnMask.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`modal${className ? ` ${className}` : ''}`}
        ref={boxRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <span className="panel-title" id={titleId}>
            {title}
          </span>
          {head ?? <div className="spacer" />}
          <button type="button" className="close" onClick={onClose} aria-label={closeLabel}>
            ×
          </button>
        </div>
        <div className={`modal-body${bodyClass ? ` ${bodyClass}` : ''}`} ref={bodyRef} tabIndex={0}>
          {children}
        </div>
      </div>
    </div>
  );
}
