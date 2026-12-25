export const VIEWS = ['terminal', 'overview', 'workbench', 'matrix', 'research'] as const;
export type View = (typeof VIEWS)[number];

interface Props {
  view: View;
  onView: (v: View) => void;
  wisburgOn: boolean;
}

const ITEMS: Array<{ key: View; label: string; icon: string; hint: string }> = [
  { key: 'terminal', label: '终端', icon: '◧', hint: '实时行情 · K线 · 7×24快讯' },
  { key: 'overview', label: '总览', icon: '▦', hint: '按地区/品种汇总热力图' },
  { key: 'workbench', label: '主题', icon: '⊞', hint: '按品种/公司聚合；实时研究关闭时保留金十盘面' },
  { key: 'matrix', label: '矩阵', icon: '▩', hint: '历史缓存的只读研报结论数据库' },
  { key: 'research', label: '研究', icon: '◈', hint: '智堡研究：研报、文章、纪要和图表' },
];

export function Sidebar({ view, onView, wisburgOn }: Props) {
  return (
    <nav className="rail" aria-label="主导航">
      {ITEMS.map((it) => {
        // 主题页即使没有智堡也能用（只是少了研究那一半），研究页则完全依赖智堡
        const disabled = it.key === 'research' && !wisburgOn;
        return (
          <button
            type="button"
            key={it.key}
            className={`rail-btn${view === it.key ? ' on' : ''}`}
            onClick={() => !disabled && onView(it.key)}
            disabled={disabled}
            title={disabled ? '智堡实时连接已关闭；历史缓存请使用矩阵' : it.hint}
            aria-current={view === it.key ? 'page' : undefined}
          >
            <i aria-hidden="true">{it.icon}</i>
            <span>{it.label}</span>
          </button>
        );
      })}
      <div className="rail-foot">
        <span title="数据源">MCP</span>
        <em className={wisburgOn ? 'dual' : ''}>{wisburgOn ? '×2' : '×1'}</em>
      </div>
    </nav>
  );
}
