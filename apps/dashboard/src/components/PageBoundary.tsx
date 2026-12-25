import { Component, type ReactNode } from 'react';

interface Props {
  /** The address; going to another one clears the error. */
  path: string;
  children: ReactNode;
}

interface State {
  path: string;
  failed: boolean;
}

/** Around the routes: a page that cannot be shown leaves the menu in place. */
export class PageBoundary extends Component<Props, State> {
  state: State = { path: this.props.path, failed: false };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps({ path }: Props, state: State): State | null {
    return path === state.path ? null : { path, failed: false };
  }

  render() {
    if (this.state.failed) {
      return (
        <div role="alert" style={{ padding: 32, fontSize: 13, color: 'var(--fg-2)' }}>
          <p style={{ margin: '0 0 14px' }}>This page could not be opened.</p>
          <button
            className="pbtn"
            onClick={() => window.location.reload()}
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)', border: 'none', borderRadius: 9, padding: '9px 15px', fontWeight: 600, cursor: 'pointer' }}
          >
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
