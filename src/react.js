import React from 'react';
import { call } from './singleton';

const captureError = call('captureError');

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, failed: false };
    this.reset = () => this.setState({ error: null, failed: false });
  }

  static getDerivedStateFromError(error) {
    return { error, failed: true };
  }

  componentDidCatch(error, info) {
    captureError(error, { errorType: 'react' });
    if (typeof this.props.onError === 'function') this.props.onError(error, info);
  }

  render() {
    if (!this.state.failed) return this.props.children === undefined ? null : this.props.children;
    const { fallback = null } = this.props;
    return typeof fallback === 'function' ? fallback({ error: this.state.error, reset: this.reset }) : fallback;
  }
}

export default ErrorBoundary;
