interface Props {
  text: string;
  /** 正在重试。 */
  busy: boolean;
  onRetry: () => void;
}

/** 没取到时的那一行：说明原因，旁边能重试。读屏会念，重试又失败了也会再念一遍。 */
export function Failure({ text, busy, onRetry }: Props) {
  return (
    <div className="err" role="alert">
      <span>{text}</span>
      {/* 不用 disabled：按钮一变灰，键盘焦点就掉回页面开头了 */}
      <button type="button" aria-disabled={busy} onClick={onRetry}>
        {busy ? '重试中…' : '重试'}
      </button>
    </div>
  );
}
