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

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), [tabindex="0"]';

/**
 * 弹窗外壳，四个弹窗共用。打开时焦点进来，Tab 只在里面转；
 * Esc、点遮罩、点叉都能关，关掉后焦点回到打开它的那个按钮。
 */
export function Modal({ title, closeLabel, onClose, head, className, bodyClass, children }: Props) {
  const titleId = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    // 有搜索框的直接就能打字；没有的落在正文上，方向键和翻页键马上能滚
    (boxRef.current?.querySelector('input') ?? bodyRef.current)?.focus();
    return () => opener?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      const box = boxRef.current;
      if (e.key !== 'Tab' || !box) return;
      const stops = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const at = stops.indexOf(document.activeElement as HTMLElement);
      // 走到头绕回另一头；点了空白处、焦点已经不在弹窗里的，也从头接上
      if (at >= 0 && at !== (e.shiftKey ? 0 : stops.length - 1)) return;
      e.preventDefault();
      stops.at(e.shiftKey ? -1 : 0)?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="overlay" onClick={onClose}>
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
