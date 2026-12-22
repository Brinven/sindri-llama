import React from 'react';

// A rendered object (e.g. quantization {name, bits}) black-screens
// the app. The boundary turns that class of mistake into a readable card instead.
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="p-8 text-fail font-mono text-sm">
          <h1 className="text-lg mb-2 text-fail">Renderer crashed</h1>
          <pre className="whitespace-pre-wrap">{String(this.state.error && this.state.error.stack) || String(this.state.error)}</pre>
          <button className="mt-4 px-3 py-1 rounded bg-surface-800 text-text-primary" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
