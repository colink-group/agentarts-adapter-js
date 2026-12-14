export class SessionStoreError extends Error {
  constructor(kind, message, { code, status, retryAfter } = {}) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
