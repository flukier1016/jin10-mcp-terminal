import { Component, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
  /** 重试前先做的清理，例如关掉正在出错的弹层。 */
  onRetry: () => void;
}

/** 一条格式不对的记录只该让内容区停下来：顶栏、导航和实时连接照常，重试一次多半就好。 */
export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="page">
        <section className="panel">
          <div className="empty" role="alert">
            <p style={{ marginTop: 0 }}>这一页显示时出了错，其他页面不受影响。</p>
            <button
              type="button"
              className="chip"
              onClick={() => {
                this.props.onRetry();
                this.setState({ failed: false });
              }}
            >
              重试
            </button>
          </div>
        </section>
      </main>
    );
  }
}
