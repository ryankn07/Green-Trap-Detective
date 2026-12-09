'use strict';
const { createHash } = require('node:crypto');
const { isIP } = require('node:net');
const zlib = require('node:zlib');
const { RoomManager } = require('./rooms.cjs');
const { serializeRoom, validateSnapshot } = require('./room-store.cjs');
const { HttpError, readBody, checkOrigin, validateContext, validateSubmission } = require('./http-guards.cjs');
const { GameError } = require('../engine/dist/errors.js');
const { BODY_BYTES } = require('./limits.cjs');

const hash = value => createHash('sha256').update(value).digest('hex');
const PRESENCE_MS = 45000;
const HEARTBEAT_MS = 20000;
const MAX_WRITE_ATTEMPTS = 60;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function unavailable() {
  return new HttpError('SERVER_BUSY', 'Máy chủ đang bận. Hãy thử lại.', 503);
}

function acceptsGzip(req) {
  const header = req?.headers?.['accept-encoding'];
  if (typeof header !== 'string') return false;
  let explicit = null, wildcard = null;
  for (const part of header.split(',')) {
    const pieces = part.trim().toLowerCase().split(';');
    const name = pieces[0];
    if (!name) continue;
    let q = 1;
    for (let i = 1; i < pieces.length; i++) {
      const param = pieces[i].trim();
      if (param.startsWith('q=')) {
        const parsed = Number(param.slice(2));
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
        break;
      }
    }
    if (name === 'gzip') explicit = q;
    else if (name === '*') wildcard = q;
  }
  const effective = explicit !== null ? explicit : wildcard;
  return Boolean(effective && effective > 0);
}

function reply(res, status, value, req = null, extraHeaders = null) {
  if (res.destroyed || res.writableEnded) return;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Accept-Encoding',
    ...(extraHeaders || {})
  };
  if (status === 304) {
    delete headers['Content-Type'];
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const raw = Buffer.from(JSON.stringify(value));
  let body = raw;
  if (req && raw.length >= 1024 && acceptsGzip(req)) {
    body = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_SPEED });
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(body);
}

function extractClientIp(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue) return null;
  const first = headerValue.split(',')[0].trim();
  return isIP(first) ? first : null;
}

function address(req) {
  // Only Vercel's deployed ingress may supply trusted forwarding headers.
  if (process.env.VERCEL === '1') {
    const direct =
      extractClientIp(req.headers['x-vercel-forwarded-for']) ||
      extractClientIp(req.headers['x-real-ip']) ||
      extractClientIp(req.headers['x-forwarded-for']);
    if (direct) return direct;
  }
  return req.socket?.remoteAddress || 'unknown';
}

async function bodyOf(req) {
  if (req.body === undefined) return readBody(req);
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw new HttpError('BAD_CONTENT_TYPE', 'Yêu cầu phải dùng JSON.', 415);
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw new HttpError('BAD_JSON', 'Nội dung JSON không hợp lệ.');
  }
  if (Buffer.byteLength(JSON.stringify(req.body)) > BODY_BYTES) {
    throw new HttpError('TOO_LARGE', 'Nội dung gửi quá lớn.', 413);
  }
  return req.body;
}

function hydrate(record, now) {
  const payload = record?.payload;
  if (payload) validateSnapshot(payload);
  const manager = new RoomManager({ currentTime: () => now, store: { load: () => payload?.rooms || [], save() {} } });
  const presence = { ...(payload?.presence || {}) };
  let presenceChanged = false;
  for (const room of manager.rooms.values()) {
    for (const player of room.players) {
      if (player.removed) {
        delete presence[player.id];
        continue;
      }
      const lastSeen = Number(presence[player.id] || 0);
      const online = lastSeen > now - PRESENCE_MS;
      const previous = payload?.online?.[player.id] ?? lastSeen > 0;
      if (previous !== online) presenceChanged = true;
      player.online = online;
    }
    manager.remember(room);
  }
  return { manager, presence, presenceChanged };
}

function catchUp(manager, room, now) {
  // Preserve original deadlines when an invocation arrives after an idle period.
  for (let n = 0; n < 32 && room.state && room.deadline !== null && room.deadline <= now; n++) {
    const deadline = room.deadline;
    manager.currentTime = () => deadline;
    manager.tick();
    if (room.deadline === deadline) break;
  }
  manager.currentTime = () => now;
}

function receiptValue(receipt, requestHash) {
  if (receipt.requestHash !== requestHash) throw new HttpError('REQUEST_REUSED', 'Mã yêu cầu đã dùng cho lệnh khác.', 409);
  return receipt.response;
}

function makeEtag(code, revision, version, seenBucket, scopeTag) {
  return `W/"${code}-${revision}-${version}-${seenBucket}-${scopeTag}"`;
}

function parseIfNoneMatch(headerValue, code, scopeTag, now) {
  const empty = { tag: null, knownVersion: null, knownRevision: null, lastHeartbeatAt: 0 };
  if (typeof headerValue !== 'string' || !headerValue) return empty;
  for (const raw of headerValue.split(',')) {
    const candidate = raw.trim();
    const match = candidate.match(/^W\/"([A-Z2-9]{6})-(\d+)-(\d+)-(\d+)-([a-f0-9]{12})"$/);
    if (!match) continue;
    if (match[1] !== code || match[5] !== scopeTag) continue;
    const revision = Number(match[2]);
    const version = Number(match[3]);
    const lastHeartbeatAt = Number(match[4]);
    if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(version) || !Number.isSafeInteger(lastHeartbeatAt)) continue;
    if (lastHeartbeatAt > now + 5000) continue;
    const heartbeatDue = now - lastHeartbeatAt >= HEARTBEAT_MS;
    return {
      tag: candidate,
      lastHeartbeatAt,
      knownRevision: revision,
      knownVersion: !heartbeatDue ? version : null
    };
  }
  return empty;
}

function createServerlessHandler({ store: staticStore, getStore } = {}) {
  return async (req, res) => {
    try {
      const store = getStore ? getStore() : staticStore;
      if (!store) throw unavailable();
      const url = new URL(req.url, 'http://local');
      const route = url.searchParams.get('route');
      const path = route ? (route === 'health' ? '/health' : '/api/' + route) : url.pathname;
      if (path === '/health' && req.method === 'GET') {
        await store.read(null, null, null);
        return reply(res, 200, { status: 'ok', backend: 'vercel-supabase-trial' }, req);
      }
      if (!['/api/create', '/api/join', '/api/state', '/api/action', '/api/result'].includes(path)) {
        return reply(res, 404, { error: 'NOT_FOUND' });
      }
      const recovering = path === '/api/result';
      const writing = path !== '/api/state' && !recovering;
      if (req.method !== (writing ? 'POST' : 'GET')) {
        return reply(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      }
      if (writing) checkOrigin(req);
      const body = writing ? await bodyOf(req) : {};
      if (writing && !uuid.test(body.requestId || '')) {
        throw new HttpError('REQUEST_ID_REQUIRED', 'Yêu cầu thiếu mã chống gửi lặp.');
      }
      const source = hash(address(req));
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
      const authenticated = path === '/api/state' || path === '/api/action' || recovering;
      if (authenticated && !token) throw new HttpError('UNAUTHORIZED', 'Thiếu hoặc sai phiên chơi.', 401);
      const scope = hash(authenticated ? token : source + ':' + path);
      const scopeTag = scope.slice(0, 12);
      const requestHash = writing ? hash(JSON.stringify({ path, body })) : null;
      let code = path === '/api/create' ? null : String(body.roomCode || url.searchParams.get('room') || req.headers['x-room-code'] || '').toUpperCase();
      if (code !== null && !/^[A-Z2-9]{6}$/.test(code)) throw new HttpError('ROOM_NOT_FOUND', 'Không tìm thấy phòng.', 404);
      if (recovering) {
        const result = await store.readResult?.(code, scope, source);
        if (!result) throw new HttpError('RESULT_UNAVAILABLE', 'Không tìm thấy kết quả còn hạn.', 404);
        return reply(res, 200, { ...result, deadline: null, transport: 'archive' }, req);
      }
      const started = performance.now();
      const sourceOperation = path === '/api/create' ? 'create' : path === '/api/join' ? 'join' : 'api';
      const sessionOperation = authenticated ? (writing ? 'action' : 'state') : null;
      const supportsEndingCache = req.headers['x-game-result-cache'] === '1';

      const parsedCond = path === '/api/state' ? parseIfNoneMatch(req.headers['if-none-match'], code, scopeTag, Date.now()) : { tag: null, knownVersion: null, knownRevision: null, lastHeartbeatAt: 0 };

      let initial;
      if (path === '/api/state' && supportsEndingCache && parsedCond.knownVersion !== null && typeof store.readIfChanged === 'function') {
        initial = await store.readIfChanged({
          code,
          scope,
          requestId: null,
          source,
          sourceOperation,
          sessionOperation,
          knownVersion: parsedCond.knownVersion
        });
        if (initial?.unchanged && parsedCond.tag) {
          const sameVersion = initial.version === parsedCond.knownVersion;
          const sameRevision = initial.revision === parsedCond.knownRevision;
          const withinHeartbeat = parsedCond.lastHeartbeatAt <= initial.now + 5000 && initial.now - parsedCond.lastHeartbeatAt < HEARTBEAT_MS;
          if (sameVersion && sameRevision && withinHeartbeat) {
            return reply(res, 304, null, req, { ETag: parsedCond.tag, 'X-Server-Time': String(initial.now) });
          }
          initial = await store.read(code, scope, null);
        }
      } else if (store.readLimited) {
        initial = await store.readLimited({ code, scope, requestId: body.requestId, source, sourceOperation, sessionOperation });
      } else {
        // Preserve the adapter seam for older stores and isolated test databases.
        await store.limit(source, sourceOperation);
        if (sessionOperation) await store.limit(scope, sessionOperation);
        initial = await store.read(code, scope, body.requestId);
      }

      let nextLoaded = initial;
      const maxAttempts = MAX_WRITE_ATTEMPTS;
      for (let attempt = 0; attempt < maxAttempts && performance.now() - started < 14000; attempt++) {
        if (attempt > 0) {
          const backoffMs = Math.min(40, 2 + attempt * 2) * Math.random();
          await sleep(backoffMs);
        }
        const loaded = nextLoaded || await store.read(code, scope, body.requestId);
        nextLoaded = null;
        const now = loaded.now;
        if (!Number.isFinite(now)) throw unavailable();
        const { manager, presence, presenceChanged } = hydrate(loaded.record, now);
        let room, player;
        if (authenticated && loaded.record) ({ room, player } = manager.authenticate(code, token));
        if (loaded.receipt) return reply(res, 200, receiptValue(loaded.receipt, requestHash), req);
        if (authenticated && !loaded.record) throw new HttpError('ROOM_NOT_FOUND', 'Không tìm thấy phòng.', 404);
        let result, operation = 'write';
        let endingDeparted = loaded.record?.payload.endingDeparted || [];
        let endingClosed = false;
        const oldProtocol = loaded.record?.payload.completionProtocol === 1;
        const completionProtocol = path === '/api/create'
          ? supportsEndingCache
          : oldProtocol && (supportsEndingCache || room?.state?.phase === 'GAME_OVER');
        const protocolChanged = oldProtocol && !completionProtocol;
        const oldRevision = room?.revision;
        if (room && presenceChanged) manager.changed(room);
        if (path === '/api/create') {
          ({ room, player } = manager.create(body.name, source));
          code = room.code;
          operation = 'create';
        } else if (path === '/api/join') {
          room = manager.getRoom(code);
          ({ player } = manager.join(code, body.name, source));
          operation = 'join';
        }
        if (room) catchUp(manager, room, now);

        const completed = room.state?.phase === 'GAME_OVER';
        const wasOnline = Boolean(player.online);
        const lastSeen = Number(presence[player.id] || 0);
        const freshPresence = !completed && (now - lastSeen >= HEARTBEAT_MS);
        if (freshPresence) {
          presence[player.id] = now;
          if (!player.online) manager.connected(room, player);
        }

        if (path === '/api/action') {
          if (completed && body.type !== 'finish_leave') throw new HttpError('GAME_OVER', 'Ván đã kết thúc.');
          switch (body.type) {
            case 'avatar': manager.setAvatar(room, player, body.avatarId); break;
            case 'react': manager.react(room, player, body.targetId, body.kind, body.requestId); break;
            case 'start': manager.start(room, player); break;
            case 'submit': validateSubmission(room, body); manager.submit(room, player, body.payload || {}); break;
            case 'skip_discussion': validateContext(room, body); manager.skipDiscussion(room, player); break;
            case 'next': validateSubmission(room, { ...body, payload: {} }); manager.next(room, player); break;
            case 'kick': {
              const target = manager.kick(room, player, body.targetId);
              delete presence[target.id];
              break;
            }
            case 'finish_leave':
              if (room.state?.phase !== 'GAME_OVER') {
                throw new HttpError('INVALID_PHASE', 'Ván chưa kết thúc.');
              }
              if (!endingDeparted.includes(player.id)) {
                endingDeparted = [...endingDeparted, player.id];
              }
              if (room.players.every(member => member.removed || endingDeparted.includes(member.id))) {
                manager.removeRoom(room);
                endingClosed = true;
              }
              break;
            case 'leave':
              manager.leaveLobby(room, player);
              delete presence[player.id];
              break;
            default: throw new HttpError('INVALID_ACTION', 'Lệnh không được hỗ trợ.');
          }
          result = { ok: true };
        } else if (path === '/api/state') {
          result = { ...manager.view(room, player), transport: 'poll' };
          const stateChanged = room.revision !== oldRevision || protocolChanged;
          const reactionExpiredSinceEtag = !room.state && Boolean(
            room.social?.events?.some(e => now - e.at >= 15000 && e.at + 15000 > parsedCond.lastHeartbeatAt)
          );
          const etag = makeEtag(room.code, room.revision, loaded.record.version, Number(presence[player.id] || now), scopeTag);
          if (!freshPresence && !stateChanged) {
            if (!reactionExpiredSinceEtag && parsedCond.tag && parsedCond.tag === etag) {
              return reply(res, 304, null, req, { ETag: etag, 'X-Server-Time': String(now) });
            }
            return reply(res, 200, result, req, { ETag: etag });
          }
          // Pure presence heartbeat for an already-online player: avoid full snapshot CAS writes.
          if (freshPresence && !stateChanged && wasOnline) {
            if (typeof store.touchPresence === 'function') {
              const touched = await store.touchPresence(room.code, player.id, now);
              if (touched?.updated === false) continue;
              if (!touched?.unsupported) {
                return reply(res, 200, result, req, { ETag: etag });
              }
            }
            // Older schemas use CAS. Re-read on conflict so a concurrent kick
            // or completion cannot return the pre-commit projection.
            const onlineMap = {};
            for (const member of room.players) onlineMap[member.id] = member.online;
            const hbPayload = {
              version: 1,
              rooms: [serializeRoom(room)],
              presence,
              ...(completionProtocol ? { completionProtocol: 1 } : {}),
              online: onlineMap
            };
            const hbCommitted = await store.commit({
              code: room.code,
              expectedVersion: loaded.record.version,
              payload: hbPayload,
              scope: null,
              requestId: null,
              requestHash: null,
              response: null,
              source,
              operation: 'write'
            });
            if (hbCommitted.committed) {
              return reply(res, 200, result, req, { ETag: makeEtag(room.code, room.revision, loaded.record.version + 1, now, scopeTag) });
            }
            if (!hbCommitted.conflict) throw unavailable();
            if (hbCommitted.record !== undefined && Number.isFinite(hbCommitted.now)) {
              nextLoaded = { record: hbCommitted.record, now: hbCommitted.now, receipt: null };
            }
            continue;
          }
        } else {
          result = { roomCode: room.code, playerId: player.id, token: player.secret, transport: 'poll' };
        }

        const exists = manager.rooms.has(room.code);
        const nowCompleted = room.state?.phase === 'GAME_OVER';
        const onlineMap = {};
        for (const member of room.players) onlineMap[member.id] = member.online;
        const payload = !endingClosed && (exists || nowCompleted)
          ? {
              version: 1,
              rooms: [serializeRoom(room)],
              presence,
              ...(completionProtocol ? { completionProtocol: 1 } : {}),
              ...(nowCompleted ? { endingDeparted } : {}),
              online: onlineMap
            }
          : null;
        const committed = await store.commit({
          code: room.code,
          expectedVersion: loaded.record?.version || 0,
          payload,
          scope: writing ? scope : null,
          requestId: body.requestId || null,
          requestHash: writing ? requestHash : null,
          response: writing ? result : null,
          source,
          operation
        });
        if (committed.receipt) return reply(res, 200, receiptValue(committed.receipt, requestHash), req);
        if (committed.committed) {
          if (path === '/api/state') {
            const newVersion = (loaded.record?.version || 0) + 1;
            const etag = makeEtag(room.code, room.revision, newVersion, Number(presence[player.id] || now), scopeTag);
            return reply(res, 200, result, req, { ETag: etag });
          }
          return reply(res, 200, result, req);
        }
        if (!committed.conflict) throw unavailable();
        if (committed.record !== undefined && Number.isFinite(committed.now)) {
          nextLoaded = { record: committed.record, now: committed.now, receipt: null };
        }
        if (path === '/api/create') code = null;
      }
      throw unavailable();
    } catch (error) {
      const known = error instanceof HttpError || error instanceof GameError || error.public;
      const status = error instanceof HttpError
        ? error.status
        : !known
          ? 503
          : error.code === 'UNAUTHORIZED'
            ? 401
            : error.code === 'ROOM_NOT_FOUND'
              ? 404
              : error.code === 'ADMISSION_LIMIT'
                ? 429
                : error.code === 'SERVER_BUSY'
                  ? 503
                  : 400;
      const extraHeaders = {};
      if (status === 429) {
        extraHeaders['Retry-After'] = error.code === 'ADMISSION_LIMIT'
          ? '5'
          : String(Math.max(1, 60 - (Math.floor(Date.now() / 1000) % 60)));
      }
      if (!known) console.error('Serverless game request failed:', error.name);
      return reply(res, status, {
        error: known ? error.code : 'SERVER_BUSY',
        message: known ? error.message : 'Máy chủ đang bận. Hãy thử lại.'
      }, null, extraHeaders);
    }
  };
}

module.exports = { createServerlessHandler };
