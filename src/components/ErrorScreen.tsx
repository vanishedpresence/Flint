import { Component, type ReactNode } from 'react';

/** Shows what went wrong instead of a blank window. */
export class ErrorScreen extends Component<{ children: ReactNode }, { message: string }> {
  declare props: { children: ReactNode };
  state = { message: '' };

  static getDerivedStateFromError(error: unknown) {
    return { message: String(error) };
  }

  render() {
    if (!this.state.message) return this.props.children;
    return (
      <div className="h-screen flex flex-col items-start justify-center gap-3 p-8 text-sm">
        <h1 className="text-lg font-semibold">Flint hit an error</h1>
        <pre className="whitespace-pre-wrap text-xs select-text">{this.state.message}</pre>
        <button type="button" className="fl-btn-secondary px-3 py-2 text-xs cursor-pointer" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
