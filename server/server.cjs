'use strict';
const http = require('node:http');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { RoomManager } = require('./rooms.cjs');
const { FileRoomStore, serializeRoom, validateSnapshot } = require('./room-store.cjs');
const { SupabaseSnapshotStore } = require('./supabase-snapshot.cjs');
const { DurableCoordinator } = require('./durable-coordinator.cjs');
const { HttpError, readBody, checkOrigin, validateContext, validateSubmission } = require('./http-guards.cjs');
const { GameError } = require('../engine/dist/errors.js');
const { RateLimiter, clientAddress } = require('./rate-limit.cjs');
const { MAX_STREAMS } = require('./limits.cjs');
const { serveEndingMedia, serveTutorialMedia } = require('./ending-media.cjs');

const limiter = new RateLimiter();
const trustedProxies = new Set((process.env.TRUSTED_PROXY_IPS || '').split(',').map(x => x.trim()).filter(Boolean));
function rate(res, key, limit) {
  const retry = limiter.take(key, limit);
  if (retry) {
    res.setHeader('Retry-After', String(retry));
    throw new HttpError('RATE_LIMITED', 'Quá nhiều yêu cầu. Hãy thử lại sau.', 429);
  }
}

const port = Number(process.env.PORT || 3000);
const host = '0.0.0.0';
const streams = new Map();
let pendingStreams = 0;
const pendingPlayerStreams = new Map();

function hasPlayerStream(code, id) {
  if ((pendingPlayerStreams.get(id) || 0) > 0) return true;
  const subs = streams.get(code);
  if (!subs) return false;
  for (const [res, who] of subs) {
    if (who.id === id && !res.destroyed && !res.writableEnded) return true;
  }
  return false;
}

function disconnectIfAbsent(code, id) {
  if (hasPlayerStream(code, id)) return;
  const current = manager.rooms.get(code);
  const member = current?.players.find(p => p.id === id && !p.removed);
  if (member) manager.disconnected(current, member);
}

const publicDir = path.resolve(__dirname, '../public');
const uiDir = path.resolve(__dirname, '../ui');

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

function json(res, status, payload, req = null) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  const raw = Buffer.from(JSON.stringify(payload));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  };
  let body = raw;
  if (req && raw.length >= 1024 && acceptsGzip(req)) {
    body = zlib.gzipSync(raw, { level: zlib.constants.Z_BEST_SPEED });
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(body);
}

const blockedStreams = new WeakMap();
function streamSend(res, type, data) {
  writeStreamFrame(res, 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

function writeStreamFrame(res, frame) {
  if (res.destroyed || res.writableEnded) return;
  const blocked = blockedStreams.get(res);
  if (blocked) { blocked.latest = frame; return; }
  if (res.write(frame)) return;
  // Snapshots are complete states: coalesce updates while a client drains.
  const pending = { latest: null };
  blockedStreams.set(res, pending);
  const timer = setTimeout(() => res.destroy(), 10000);
  timer.unref();
  const cleanup = () => { clearTimeout(timer); blockedStreams.delete(res); };
  res.once('close', cleanup);
  res.once('drain', () => {
    res.removeListener('close', cleanup);
    cleanup();
    if (pending.latest && !res.destroyed && !res.writableEnded) {
      writeStreamFrame(res, pending.latest);
    }
  });
}

function cloneStateFast(state) {
  if (!state) return null;
  const inspections = {};
  for (const [k, v] of Object.entries(state.inspections || {})) inspections[k] = v.slice();
  return {
    ...state,
    players: state.players.map(p => ({ ...p, ...(p.eliminatedByPlayerIds ? { eliminatedByPlayerIds: p.eliminatedByPlayerIds.slice() } : {}) })),
    statements: { ...state.statements },
    lockedActions: { ...state.lockedActions },
    inspections,
    history: state.history.slice(),
    outcome: state.outcome ? { ...state.outcome } : null,
    ...(state.discussionSkipVotes ? { discussionSkipVotes: state.discussionSkipVotes.slice() } : {})
  };
}

function cloneRoomFast(room) {
  return {
    ...room,
    players: room.players.map(p => ({ ...p })),
    state: cloneStateFast(room.state),
    ...(room.social ? { social: structuredClone(room.social) } : {})
  };
}

function cloneRoomsMap(rooms, finished) {
  const roomsCopy = new Map();
  for (const [code, room] of rooms) roomsCopy.set(code, cloneRoomFast(room));
  const finishedCopy = new Map();
  for (const [code, entry] of finished) finishedCopy.set(code, { expires: entry.expires, room: cloneRoomFast(entry.room) });
  return { rooms: roomsCopy, finished: finishedCopy };
}

// Batch near-simultaneous player updates; every frame remains a complete projection.
const pendingBroadcasts = new Map();
function emitRoom(room) {
  if (!streams.get(room.code)?.size) return;
  if (pendingBroadcasts.has(room.code)) return;
  const timer = setTimeout(() => {
    pendingBroadcasts.delete(room.code);
    if (!streams.get(room.code)?.size) return;
    void readTx(() => {
      const current = manager.findRoom(room.code);
      const subs = streams.get(room.code);
      if (!current || !subs || !subs.size) return null;
      const byId = new Map();
      for (const p of current.players) if (!p.removed) byId.set(p.id, p);
      const targets = [];
      const uniqueMembers = [];
      const seenIds = new Set();
      for (const [res, who] of subs) {
        const member = byId.get(who.id);
        if (!member) continue;
        targets.push([res, member.id]);
        if (!seenIds.has(member.id)) {
          seenIds.add(member.id);
          uniqueMembers.push(member);
        }
      }
      if (!targets.length) return null;
      const views = manager.serializeViews(current, uniqueMembers);
      const frames = new Map();
      for (const [id, payloadJson] of views) frames.set(id, 'event: snapshot\ndata: ' + payloadJson + '\n\n');
      return {
        isGameOver: current.state?.phase === 'GAME_OVER',
        targets: targets.map(([res, id]) => [res, frames.get(id)])
      };
    }).then(batch => {
      if (!batch) return;
      for (const [res, frame] of batch.targets) {
        if (batch.isGameOver) {
          if (!res.destroyed && !res.writableEnded) res.end(frame);
        } else {
          writeStreamFrame(res, frame);
        }
      }
    }).catch(() => {});
  }, 16);
  timer.unref();
  pendingBroadcasts.set(room.code, timer);
}

const snapshotPath = process.env.ROOM_STORE_PATH || (require.main === module ? path.resolve(__dirname, '../data/rooms.json') : null);
const remoteEnabled = Boolean(process.env.GAME_SUPABASE_URL || process.env.GAME_SUPABASE_SERVICE_KEY);
if (remoteEnabled && (!process.env.GAME_SUPABASE_URL || !process.env.GAME_SUPABASE_SERVICE_KEY)) {
  throw Error('Incomplete remote snapshot configuration');
}
const remote = remoteEnabled ? new SupabaseSnapshotStore({ url: process.env.GAME_SUPABASE_URL, key: process.env.GAME_SUPABASE_SERVICE_KEY }) : null;
let remoteReady = !remote;
let coordinator;
let batchingLocal = false;

const manager = new RoomManager({
  onUpdate: room => { if (!remote && !batchingLocal) emitRoom(room); },
  store: remote
    ? { load: () => [], save: (_rooms, room) => coordinator.markChanged(room) }
    : snapshotPath ? new FileRoomStore(snapshotPath) : null
});

if (remote) {
  coordinator = new DurableCoordinator({
    failClosed: true,
    capture: () => cloneRoomsMap(manager.rooms, manager.finished),
    restore: state => {
      manager.rooms = state.rooms;
      manager.finished = state.finished;
      manager.saved = new WeakMap();
      for (const room of state.rooms.values()) manager.remember(room);
    },
    commit: () => remote.commit({ version: 1, rooms: Array.from(manager.rooms.values(), serializeRoom) }),
    verify: () => remote.verify(),
    onUnavailable: error => {
      const type = ['Error', 'TypeError', 'TimeoutError', 'AbortError', 'SyntaxError'].includes(error?.name) ? error.name : 'Error';
      const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? ' HTTP_' + error.status : '';
      console.error('Remote storage unavailable:', type + status);
      for (const group of streams.values()) for (const res of group.keys()) res.destroy();
    },
    onCommitted: rooms => {
      for (const room of rooms) if (room && manager.findRoom(room.code) === room) emitRoom(room);
    }
  });
}

let activeLocalStore = null;
const localBatchSink = { save: (_rooms, room) => localCoordinator.markChanged(room) };
const localCoordinator = !remote ? new DurableCoordinator({
  batchMs: 4,
  failClosed: false,
  capture: () => {
    const snapshot = cloneRoomsMap(manager.rooms, manager.finished);
    activeLocalStore = manager.store;
    batchingLocal = true;
    manager.store = localBatchSink;
    return { ...snapshot, store: activeLocalStore };
  },
  restore: state => {
    batchingLocal = false;
    manager.store = state.store;
    activeLocalStore = null;
    manager.rooms = state.rooms;
    manager.finished = state.finished;
    manager.saved = new WeakMap();
    for (const room of state.rooms.values()) manager.remember(room);
  },
  commit: changedRooms => {
    const store = activeLocalStore;
    batchingLocal = false;
    manager.store = store;
    activeLocalStore = null;
    store.save(manager.rooms.values(), changedRooms);
  },
  verify: () => {
    if (batchingLocal) {
      batchingLocal = false;
      manager.store = activeLocalStore;
      activeLocalStore = null;
    }
  },
  onCommitted: rooms => {
    for (const room of rooms) if (room && manager.findRoom(room.code) === room) emitRoom(room);
  }
}) : null;

const transaction = fn => {
  if (remote) return coordinator.run(fn);
  if (batchingLocal || manager.store instanceof FileRoomStore) return localCoordinator.run(fn);
  return Promise.resolve().then(fn);
};

const readTx = fn => {
  if (remote) return coordinator.read(fn);
  return Promise.resolve().then(fn);
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};
const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.svg', '.txt']);
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
};
const allowedPaths = new Set([
  '/', '/index.html', '/app.js', '/style.css', '/motion.css', '/motion.js',
  '/card-webp-manifest.js', '/brand-ui.js', '/ending.html', '/ending.css',
  '/ending-ui.js', '/tutorial.css', '/tutorial-ui.js', '/rules.css', '/rules-ui.js',
  '/action-fx.css', '/action-fx.js', '/lobby-social.js', '/lobby-social.css'
]);
const brandPaths = new Set([
  '/brand/green-trap-detective.png', '/brand/green-coin.png',
  '/brand/green-trap-detective.webp', '/brand/green-coin.webp', '/brand/favicon-32.png'
]);
const staticAssetCache = new Map();

async function serveStatic(req, res, filepath, cacheControl = 'no-store') {
  let asset = staticAssetCache.get(filepath);
  if (!asset) {
    const ext = path.extname(filepath);
    const data = await fs.promises.readFile(filepath);
    const compressible = COMPRESSIBLE_EXTS.has(ext) && data.length >= 1024;
    asset = {
      data,
      contentType: MIME[ext] || 'application/octet-stream',
      gzip: compressible ? zlib.gzipSync(data, { level: zlib.constants.Z_BEST_SPEED }) : null
    };
    staticAssetCache.set(filepath, asset);
  }
  const compressed = Boolean(asset.gzip && acceptsGzip(req));
  const body = compressed ? asset.gzip : asset.data;
  const headers = {
    'Content-Type': asset.contentType,
    'Cache-Control': cacheControl,
    'Vary': 'Accept-Encoding',
    'Content-Length': String(body.length)
  };
  if (compressed) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  return res.end(body);
}

const canvaManifest = require('../ui/cards-manifest.json').cards;
const cardDir = path.join(uiDir, 'cards');
const cardPattern = /^\/cards\/(PROJ_(?:0[1-9]|1\d|2[0-5])|ROLE_PROTECTOR|ROLE_SABOTEUR|GREENCOIN|BACK_0[1-4])\.png$/;
const fontFiles = new Set([
  'vollkorn-latin-wght-normal.woff2', 'vollkorn-vietnamese-wght-normal.woff2',
  'hanken-grotesk-latin-wght-normal.woff2', 'hanken-grotesk-vietnamese-wght-normal.woff2',
  'vollkorn-OFL.txt', 'hanken-grotesk-OFL.txt'
]);
const pendingCards = new Map();

function imageMime(buf) {
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString() === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return 'application/octet-stream';
}

async function getCanvaCard(id) {
  const filepath = path.join(cardDir, id + '.png');
  try { return await fs.promises.readFile(filepath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!canvaManifest[id]) throw Error('Unknown Canva card');
  if (pendingCards.has(id)) return pendingCards.get(id);
  const job = (async () => {
    const r = await fetch(canvaManifest[id].url, { headers: { Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*' }, signal: AbortSignal.timeout(18000) });
    if (!r.ok) throw Error('Canva card image fetch failed: ' + r.status);
    const bytes = Buffer.from(await r.arrayBuffer());
    if (bytes.length < 1000 || bytes.length > 8 * 1024 * 1024 || !imageMime(bytes).startsWith('image/')) throw Error('Invalid Canva card image');
    await fs.promises.mkdir(cardDir, { recursive: true });
    await fs.promises.writeFile(filepath, bytes);
    return bytes;
  })();
  pendingCards.set(id, job);
  try { return await job; } finally { pendingCards.delete(id); }
}

async function serveCardFile(req, res, filepath, contentType) {
  let stat;
  try { stat = await fs.promises.stat(filepath); }
  catch (e) { if (e.code === 'ENOENT') return json(res, 404, { error: 'CARD_UNAVAILABLE' }); throw e; }
  const etag = `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
  const headers = { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600', ETag: etag, 'Content-Length': String(stat.size) };
  if (req.headers['if-none-match'] === etag) {
    delete headers['Content-Length'];
    res.writeHead(304, headers);
    return res.end();
  }
  const bytes = await fs.promises.readFile(filepath);
  res.writeHead(200, headers);
  return res.end(bytes);
}

function auth(req, url) {
  const code = url.searchParams.get('room') || req.headers['x-room-code'];
  const bearer = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/);
  return manager.authenticate(code, bearer?.[1]);
}

const server = http.createServer(async (req, res) => {
  Object.entries(HEADERS).forEach(([key, value]) => res.setHeader(key, value));
  if (coordinator?.unavailable) return json(res, 503, { error: 'SERVER_BUSY', message: 'Máy chủ tạm thời không khả dụng.' });
  let url;
  try { url = new URL(req.url, 'http://local'); } catch { return json(res, 400, { error: 'BAD_URL' }); }
  try {
    const address = clientAddress(req, trustedProxies);
    if (url.pathname.startsWith('/api/')) rate(res, 'api:' + address, 3000);
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) checkOrigin(req);
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, await readTx(() => ({ status: 'ok', activeRooms: manager.rooms.size })));
    }
    if (req.method === 'GET' && allowedPaths.has(url.pathname)) {
      const filename = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const filepath = filename === 'app.js' ? path.join(publicDir, filename) : path.join(uiDir, filename);
      return serveStatic(req, res, filepath);
    }
    if (await serveEndingMedia(req, res, url.pathname)) return;
    if (await serveTutorialMedia(req, res, url.pathname)) return;

    if (req.method === 'GET' && brandPaths.has(url.pathname)) {
      const filename = url.pathname.slice('/brand/'.length);
      return serveStatic(req, res, path.join(uiDir, 'brand', filename), 'public, max-age=86400');
    }
    if (req.method === 'GET' && url.pathname.startsWith('/fonts/')) {
      const filename = url.pathname.slice('/fonts/'.length);
      if (!fontFiles.has(filename)) return json(res, 404, { error: 'NOT_FOUND' });
      return serveStatic(req, res, path.join(uiDir, 'fonts', filename), 'public, max-age=86400');
    }
    const hdCardMatch = req.method === 'GET' ? url.pathname.match(/^\/cards-hd\/(PROJ_(?:0[1-9]|1\d|2[0-5])|ROLE_PROTECTOR|ROLE_SABOTEUR|GREENCOIN|BACK_0[1-4])\.png$/) : null;
    if (hdCardMatch) {
      return serveCardFile(req, res, path.join(uiDir, 'cards-hd', hdCardMatch[1] + '.png'), 'image/png');
    }
    const webpCardMatch = req.method === 'GET' ? url.pathname.match(/^\/cards-hd-webp\/(PROJ_(?:0[1-9]|1\d|2[0-5])|ROLE_PROTECTOR|ROLE_SABOTEUR|GREENCOIN|BACK_0[1-4])\.webp$/) : null;
    if (webpCardMatch) {
      return serveCardFile(req, res, path.join(uiDir, 'cards-hd-webp', webpCardMatch[1] + '.webp'), 'image/webp');
    }
    const cardMatch = req.method === 'GET' ? url.pathname.match(cardPattern) : null;
    if (cardMatch) {
      try {
        const bytes = await getCanvaCard(cardMatch[1]);
        res.writeHead(200, { 'Content-Type': imageMime(bytes), 'Cache-Control': 'public, max-age=3600', 'Content-Length': String(bytes.length) });
        return res.end(bytes);
      } catch {
        return json(res, 404, { error: 'CARD_UNAVAILABLE' });
      }
    }
    if (req.method === 'GET' && url.pathname === '/card-ui.js') {
      return serveStatic(req, res, path.join(uiDir, 'card-ui.js'));
    }
    if (req.method === 'GET' && /^\/social\/(?:avatars\/a(?:0[1-9]|[12][0-9]|30)\.(?:png|webp)|items\/(?:rock|brick|flowers|water)\.svg)$/.test(url.pathname)) {
      return serveStatic(req, res, path.join(uiDir, url.pathname.slice(1)));
    }
    if (req.method === 'POST' && url.pathname === '/api/create') {
      rate(res, 'create:' + address, 30);
      const body = await readBody(req);
      const sourceHash = createHash('sha256').update(address).digest('hex');
      const result = await transaction(() => {
        const { room, player } = manager.create(body.name, sourceHash);
        return { roomCode: room.code, playerId: player.id, token: player.secret };
      });
      return json(res, 200, result, req);
    }
    if (req.method === 'POST' && url.pathname === '/api/join') {
      rate(res, 'join:' + address, 180);
      const body = await readBody(req);
      const sourceHash = createHash('sha256').update(address).digest('hex');
      const result = await transaction(() => {
        const { room, player } = manager.join(body.roomCode, body.name, sourceHash);
        return { roomCode: room.code, playerId: player.id, token: player.secret };
      });
      return json(res, 200, result, req);
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const result = await readTx(() => {
        const { room, player } = auth(req, url);
        rate(res, 'state:' + player.id, 120);
        return manager.view(room, player);
      });
      return json(res, 200, result, req);
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      let reserved = null;
      let pair;
      try {
        pair = await transaction(() => {
          const result = auth(req, url);
          rate(res, 'stream:' + result.player.id, 30);
          let total = 0;
          for (const group of streams.values()) total += group.size;
          let replacing = false;
          const existingSubs = streams.get(result.room.code);
          if (existingSubs) {
            for (const p of existingSubs.values()) {
              if (p.id === result.player.id) { replacing = true; break; }
            }
          }
          if (total + pendingStreams >= MAX_STREAMS && !replacing) {
            throw new HttpError('SERVER_BUSY', 'Máy chủ đang đầy. Hãy thử lại sau.', 503);
          }
          pendingStreams++;
          reserved = result.player.id;
          pendingPlayerStreams.set(reserved, (pendingPlayerStreams.get(reserved) || 0) + 1);
          manager.connected(result.room, result.player);
          return result;
        });
      } finally {
        if (reserved) {
          pendingStreams--;
          const count = pendingPlayerStreams.get(reserved) - 1;
          if (count) pendingPlayerStreams.set(reserved, count);
          else pendingPlayerStreams.delete(reserved);
        }
      }
      const { room, player } = pair;
      if (res.destroyed) {
        await transaction(() => disconnectIfAbsent(room.code, player.id));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(': connected\n\n');
      if (!streams.has(room.code)) streams.set(room.code, new Map());
      const subscriptions = streams.get(room.code);
      for (const [old, other] of subscriptions) {
        if (other.id === player.id && old !== res) {
          streamSend(old, 'superseded', {});
          old.end();
          subscriptions.delete(old);
        }
      }
      subscriptions.set(res, player);
      res.on('close', () => {
        if (subscriptions.get(res)?.id === player.id) {
          subscriptions.delete(res);
          if (!subscriptions.size) streams.delete(room.code);
          void transaction(() => disconnectIfAbsent(room.code, player.id)).catch(error => console.error('Disconnect persistence failed:', error.name));
        }
      });
      const initial = await readTx(() => {
        const current = manager.findRoom(room.code);
        const member = current?.players.find(p => p.id === player.id && !p.removed);
        if (!member) throw Error('Session no longer available');
        return manager.view(current, member);
      });
      if (initial.game?.phase === 'GAME_OVER') res.end('event: snapshot\ndata: ' + JSON.stringify(initial) + '\n\n');
      else streamSend(res, 'snapshot', initial);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/action') {
      const body = await readBody(req);
      const effect = await transaction(() => {
        const { room, player } = auth(req, url);
        rate(res, 'action:' + player.id, 60);
        switch (body.type) {
          case 'avatar': manager.setAvatar(room, player, body.avatarId); break;
          case 'react': manager.react(room, player, body.targetId, body.kind, body.requestId); break;
          case 'start': manager.start(room, player); break;
          case 'submit': validateSubmission(room, body); manager.submit(room, player, body.payload || {}); break;
          case 'skip_discussion': validateContext(room, body); manager.skipDiscussion(room, player); break;
          case 'next': validateContext(room, body); manager.next(room, player); break;
          case 'kick': { const target = manager.kick(room, player, body.targetId); return { code: room.code, id: target.id, kicked: true }; }
          case 'leave': manager.leaveLobby(room, player); return { code: room.code, id: player.id };
          default: throw new HttpError('INVALID_ACTION', 'Lệnh không được hỗ trợ.', 400);
        }
        return null;
      });
      if (effect) {
        for (const [stream, who] of streams.get(effect.code) || []) {
          if (who.id === effect.id) effect.kicked ? stream.end('event: kicked\ndata: {}\n\n') : stream.end();
        }
      }
      return json(res, 200, { ok: true }, req);
    }
    return json(res, 404, { error: 'NOT_FOUND' });
  } catch (err) {
    const known = err instanceof HttpError || err instanceof GameError || err.public === true;
    const code = known ? err.code : 'INTERNAL_ERROR';
    const status = err instanceof HttpError ? err.status : !known ? 500 : code === 'UNAUTHORIZED' ? 401 : code === 'ROOM_NOT_FOUND' ? 404 : code === 'ADMISSION_LIMIT' ? 429 : code === 'SERVER_BUSY' ? 503 : 400;
    if (!known) console.error('Request failed:', err.name);
    return json(res, status, { error: code, message: known ? err.message : 'Máy chủ gặp lỗi. Vui lòng thử lại.' });
  }
});

server.requestTimeout = 15000;
server.headersTimeout = 10000;
server.keepAliveTimeout = 5000;
server.maxConnections = 1500;
server.on('close', () => {
  for (const timer of pendingBroadcasts.values()) clearTimeout(timer);
  pendingBroadcasts.clear();
});

const clock = setInterval(() => {
  if (remoteReady && !coordinator?.unavailable && manager.hasDueWork()) {
    void transaction(() => manager.tick()).catch(error => console.error('Room clock failed:', error.name));
  }
}, 500);
clock.unref();

const heartbeat = setInterval(() => {
  limiter.prune();
  for (const group of streams.values()) {
    for (const res of group.keys()) {
      if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write(': heartbeat\n\n');
    }
  }
}, 15000);
heartbeat.unref();

if (require.main === module) {
  (async () => {
    if (remote) {
      const rooms = validateSnapshot(await remote.load());
      manager.rooms = new Map(rooms.map(room => [room.code, { ...room, players: room.players.map(p => ({ ...p, online: false })) }]));
      manager.saved = new WeakMap();
      for (const room of manager.rooms.values()) manager.remember(room);
      remoteReady = true;
      await transaction(() => {
        for (const room of manager.rooms.values()) if (room.state?.phase === 'GAME_OVER') manager.changed(room);
      });
    }
    server.listen(port, host, () => console.log('GREEN IMPACT multiplayer listening on port ' + port));
  })().catch(error => {
    console.error('Remote snapshot startup failed:', error.name);
    process.exitCode = 1;
    clearInterval(clock);
    clearInterval(heartbeat);
  });
}

module.exports = { server, manager };
