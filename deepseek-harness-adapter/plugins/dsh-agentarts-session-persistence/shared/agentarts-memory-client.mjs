import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { MemoryHttpService } from '@huaweicloud/agentarts-sdk/sdk/memory';
import { BaseHTTPClient, MemoryAPIException, SignMode } from '@huaweicloud/agentarts-sdk/sdk/service';
import { getGlobalDispatcher } from 'undici';
import { SessionStoreError } from './session-store-error.mjs';

class MemoryRequestSigner extends BaseHTTPClient {
  constructor(region, credentials) {
    super(undefined, true, SignMode.V11_HMAC_SHA256, region);
    // Supplying credentials here bypasses the SDK's default credential chain.
    this._credentials = credentials;
  }

  async sign(method, url, headers, params) {
    const signed = await this._signRequest(method, url, { headers, params });
    return signed.headers;
  }
}

class AgentArtsMemoryService extends MemoryHttpService {
  #abortListener;
  #signer;

  constructor(endpoint, credentials, signal) {
    super({ endpoint, endpointType: 'data', apiKey: credentials.apiKey });
    this.signal = signal;
    if (credentials.authType === 'IAM') this.#signer = new MemoryRequestSigner(this.regionName, credentials);
  }

  // In SDK 0.0.8, the default resolver ignores the constructor's endpoint.
  _getBaseUrl() { return this.endpoint; }

  _getHeaders() {
    return this.#signer ? { 'Content-Type': 'application/json' } : super._getHeaders();
  }

  // The SDK owns the request. Apply journal cancellation and prevent redirects
  // on its dispatcher so request bodies stay on the configured origin.
  _getDispatcher() {
    return getGlobalDispatcher().compose(dispatch => (options, handler) => dispatch(options, {
      onRequestStart: (controller, context) => {
        handler.onRequestStart(controller, context);
        if (this.signal?.aborted) controller.abort(this.signal.reason);
        else if (this.signal) {
          this.disposeAbortListener();
          this.#abortListener = addAbortListener(this.signal, () => controller.abort(this.signal.reason));
        }
      },
      onResponseStart(controller, status, headers, statusMessage) {
        if (status >= 300 && status < 400) delete headers.location;
        return handler.onResponseStart(controller, status, headers, statusMessage);
      },
      onResponseData: (...args) => handler.onResponseData(...args),
      onResponseEnd: (...args) => handler.onResponseEnd(...args),
      onResponseError: (...args) => handler.onResponseError(...args),
    }));
  }

  disposeAbortListener() {
    this.#abortListener?.[Symbol.dispose]();
    this.#abortListener = undefined;
  }

  async _send(method, url, headers, body, params) {
    if (this.#signer) {
      const { 'User-Agent': userAgent, ...requestHeaders } = headers;
      const signed = await this.#signer.sign(method, url, requestHeaders, params);
      headers = userAgent ? { ...signed, 'User-Agent': userAgent } : signed;
    }
    this.response = await super._send(method, url, headers, body, params);
    return this.response;
  }
}

function requestError(error, retryAfter) {
  const { statusCode: status, errorCode: code, errorMsg } = error;
  let kind = 'request_failed';
  if (code === 'AgentArts.01020101') kind = 'already_exists';
  else if (status === 404) kind = 'not_found';
  else if (status === 409) kind = 'conflict';
  else if (status === 400 && /Message id already exists/i.test(errorMsg)) kind = 'duplicate_message';
  else if ([429, 500, 502, 503, 504].includes(status)) kind = 'unavailable';
  return new SessionStoreError(kind, errorMsg || 'HTTP ' + status, { code, status, retryAfter });
}

function pathSegment(id) {
  // Fetch normalizes dot segments even when the dots are percent-encoded.
  if (typeof id !== 'string' || !id || id === '.' || id === '..') {
    throw new TypeError('Invalid AgentArts resource ID');
  }
  return encodeURIComponent(id);
}

const sessionPath = id => '/sessions/' + pathSegment(id);
const messagesPath = id => sessionPath(id) + '/messages';

export function resolveMemoryEndpoint(value) {
  if (!value) throw new Error('Set AGENTARTS_MEMORY_DATA_ENDPOINT for the AgentArts memory endpoint');
  const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('AgentArts memory endpoint must be an HTTPS origin');
  }
  return url;
}

export class AgentArtsMemoryClient {
  #origin;
  #spacePath;
  #credentialProvider;

  constructor(endpoint, space, credentialProvider) {
    this.#origin = endpoint.origin;
    this.#spacePath = '/v1/core/spaces/' + pathSegment(space);
    this.#credentialProvider = credentialProvider;
  }

  // Consumers can scope durable bootstrap records without reading credentials.
  get storageNamespace() { return this.#origin + this.#spacePath; }

  createSession(session) {
    if (session.id !== undefined && session.id !== '') pathSegment(session.id);
    return this.#request('POST', '/sessions', session);
  }

  getSession(id, signal) { return this.#request('GET', sessionPath(id), undefined, false, signal); }

  listSessions({ limit, offset, signal } = {}) {
    const query = new URLSearchParams();
    if (limit !== undefined) query.set('limit', String(limit));
    if (offset !== undefined) query.set('offset', String(offset));
    const path = query.size ? '/sessions?' + query : '/sessions';
    return this.#request('GET', path, undefined, false, signal);
  }

  deleteSession(id) { return this.#request('DELETE', sessionPath(id)); }

  listMessages(id, { offset, limit, signal }) {
    const query = new URLSearchParams({ sort_by: 'seq', order: 'asc', offset: String(offset), limit: String(limit) });
    return this.#request('GET', messagesPath(id) + '?' + query, undefined, false, signal);
  }

  getMessage(id, messageId) {
    return this.#request('GET', messagesPath(id) + '/' + pathSegment(messageId));
  }

  appendMessages(id, body) { return this.#request('POST', messagesPath(id), body, true); }

  async #request(method, path, body, retry = false, signal) {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const safe = retry || method === 'GET';
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        return await this.#requestOnce(method, path, bytes, signal);
      } catch (error) {
        if (!safe || attempt >= 2 || signal?.aborted || (error instanceof SessionStoreError && error.kind !== 'unavailable')) throw error;
        let seconds = 0.25 * 2 ** attempt;
        if (error.retryAfter !== null && error.retryAfter !== undefined) {
          const value = Number(error.retryAfter);
          const requested = Number.isFinite(value) ? value : (Date.parse(error.retryAfter) - Date.now()) / 1000;
          if (Number.isFinite(requested)) seconds = Math.max(0, requested);
        }
        if (seconds > 30) throw error;
        await delay(seconds * 1000, undefined, { signal });
      }
    }
  }

  async #requestOnce(method, path, bytes, signal) {
    const credentials = await this.#credentialProvider.getCredentials(signal);
    const service = new AgentArtsMemoryService(this.#origin, credentials, signal);
    try {
      // Use the wire payload to preserve seq, skip_extract and native message parts.
      const result = await service._makeRequest(method, this.#spacePath + path, { data: bytes });
      return service.response.status === 204 ? undefined : result;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof MemoryAPIException) || error.statusCode < 300) throw error;
      throw requestError(error, service.response.headers.get('Retry-After'));
    } finally {
      service.disposeAbortListener();
    }
  }
}
