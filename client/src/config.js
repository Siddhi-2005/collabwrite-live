/**
 * Resolve backend API / Socket.IO base URL.
 * Uses REACT_APP_API_URL in production, falls back to port 1234 in local CRA dev,
 * or window.location.origin when served from the same host.
 */
export function getApiUrl() {
  if (process.env.REACT_APP_API_URL) {
    return process.env.REACT_APP_API_URL.replace(/\/+$/, '');
  }
  if (
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
    window.location.port === '3000'
  ) {
    return 'http://localhost:1234';
  }
  return typeof window !== 'undefined' ? window.location.origin : '';
}
