'use strict';
const { HttpError } = require('./http-guards.cjs');

const MISSING_RPC_TTL_MS = 60000;
const OPTIONAL_RPCS = new Set(['read_limited', 'read_if_changed', 'touch_presence', 'result']);

// Preview-only RPCs never claim or write the existing production singleton.
class SupabaseRoomStore {
  constructor({ url, key, fetch: request = globalThis.fetch, budgetMs = 24000, missingRpcCache = null }) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !key) throw Error('Invalid trial storage configuration');
    this.url = parsed.origin;
    this.baseRpcUrl = parsed.origin + '/rest/v1/rpc/game_trial_';
    this.key = key;
    this.headers = Object.freeze({
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json'
    });
    this.request = request;
    this.deadline = performance.now() + budgetMs;
    this.missingRpcCache = missingRpcCache || new Map();
  }

  withBudget(budgetMs = 24000) {
    const scoped = Object.create(SupabaseRoomStore.prototype);
    scoped.url = this.url;
    scoped.baseRpcUrl = this.baseRpcUrl;
    scoped.key = this.key;
    scoped.headers = this.headers;
    scoped.request = this.request;
    scoped.deadline = performance.now() + budgetMs;
    scoped.missingRpcCache = this.missingRpcCache;
    return scoped;
  }

  isMissing(name) {
    const until = this.missingRpcCache.get(name);
    if (!until) return false;
    if (performance.now() < until) return true;
    this.missingRpcCache.delete(name);
    return false;
  }

  async call(name, body) {
    const remaining = Math.floor(this.deadline - performance.now());
    if (remaining <= 0) {
      const error = Error('Trial request deadline exceeded');
      error.name = 'TimeoutError';
      throw error;
    }
    const response = await this.request(this.baseRpcUrl + name, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.min(8000, remaining))
    });
    if (!response.ok) {
      const error = Error('Trial storage unavailable');
      error.status = response.status;
      // Only a missing optional RPC may fall back during a staged deployment.
      // Network, permission, rate-limit and other database failures remain errors.
      if (OPTIONAL_RPCS.has(name) && [400, 404].includes(response.status)) {
        try {
          const detail = await response.json();
          error.missingRpc = ['PGRST202', '42883'].includes(detail?.code);
          if (error.missingRpc) this.missingRpcCache.set(name, performance.now() + MISSING_RPC_TTL_MS);
        } catch {}
      }
      throw error;
    }
    return response.json();
  }

  async limit(source, operation) {
    const result = await this.call('limit', { source_hash: source, operation });
    if (!result.allowed) throw new HttpError('RATE_LIMITED', 'Quá nhiều yêu cầu. Hãy thử lại sau.', 429);
  }

  read(code, scope, requestId) {
    return this.call('read', { room_code: code, scope_hash: scope || null, request_id: requestId || null });
  }

  async readResult(code, tokenHash, source) {
    if (this.isMissing('result')) return null;
    try {
      const response = await this.call('result', { room_code: code, token_hash: tokenHash, source_hash: source });
      if (response.allowed === false) throw new HttpError('RATE_LIMITED', 'Quá nhiều yêu cầu. Hãy thử lại sau.', 429);
      if (response.allowed !== true) throw Error('Invalid result response');
      return response.result;
    } catch (error) {
      if (error.missingRpc) return null;
      throw error;
    }
  }

  async readLimited({ code, scope, requestId, source, sourceOperation, sessionOperation = null }) {
    let result;
    if (this.isMissing('read_limited')) {
      await this.limit(source, sourceOperation);
      if (sessionOperation) await this.limit(scope, sessionOperation);
      return this.read(code, scope, requestId);
    }
    try {
      result = await this.call('read_limited', {
        room_code: code,
        scope_hash: scope || null,
        request_id: requestId || null,
        source_hash: source,
        source_operation: sourceOperation,
        session_operation: sessionOperation
      });
    } catch (error) {
      if (!error.missingRpc) throw error;
      await this.limit(source, sourceOperation);
      if (sessionOperation) await this.limit(scope, sessionOperation);
      return this.read(code, scope, requestId);
    }
    if (result?.allowed === false) throw new HttpError('RATE_LIMITED', 'Quá nhiều yêu cầu. Hãy thử lại sau.', 429);
    if (result?.allowed !== true) throw Error('Invalid limited room response');
    return result;
  }

  async readIfChanged({ code, scope, requestId, source, sourceOperation, sessionOperation = null, knownVersion = null }) {
    if (knownVersion === null || knownVersion === undefined || this.isMissing('read_if_changed')) {
      return this.readLimited({ code, scope, requestId, source, sourceOperation, sessionOperation });
    }
    let result;
    try {
      result = await this.call('read_if_changed', {
        room_code: code,
        scope_hash: scope || null,
        request_id: requestId || null,
        source_hash: source,
        source_operation: sourceOperation,
        session_operation: sessionOperation,
        known_version: knownVersion
      });
    } catch (error) {
      if (!error.missingRpc) throw error;
      return this.readLimited({ code, scope, requestId, source, sourceOperation, sessionOperation });
    }
    if (result?.allowed === false) throw new HttpError('RATE_LIMITED', 'Quá nhiều yêu cầu. Hãy thử lại sau.', 429);
    if (result?.allowed !== true) throw Error('Invalid limited room response');
    return result;
  }

  async touchPresence(code, playerId, seenAt) {
    if (this.isMissing('touch_presence')) return { unsupported: true };
    try {
      return await this.call('touch_presence', { room_code: code, player_id: playerId, seen_at: seenAt });
    } catch (error) {
      if (error.missingRpc) return { unsupported: true };
      throw error;
    }
  }

  async commit(value) {
    const result = await this.call('commit', {
      room_code: value.code,
      expected_version: value.expectedVersion,
      new_payload: value.payload,
      scope_hash: value.scope,
      request_id: value.requestId,
      request_hash: value.requestHash,
      public_response: value.response,
      source_hash: value.source,
      operation: value.operation
    });
    if (result.error === 'ADMISSION_LIMIT') {
      throw new HttpError('ADMISSION_LIMIT', 'Đã đạt giới hạn tạo hoặc tham gia phòng. Vui lòng thử lại sau.', 429);
    }
    if (result.error === 'SERVER_BUSY') {
      throw new HttpError('SERVER_BUSY', 'Máy chủ đang đầy. Hãy thử lại sau.', 503);
    }
    return result;
  }
}

module.exports = { SupabaseRoomStore };
