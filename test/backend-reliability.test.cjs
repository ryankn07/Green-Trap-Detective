'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { randomUUID } = require('node:crypto');

const { RoomManager } = require('../server/rooms.cjs');
const { FileRoomStore, serializeRoom, validateSnapshot, canonicalProjects } = require('../server/room-store.cjs');
const { DurableCoordinator } = require('../server/durable-coordinator.cjs');
const { createServerlessHandler } = require('../server/serverless-game.cjs');
const { SupabaseRoomStore } = require('../server/supabase-room-store.cjs');
const { activePlayers } = require('../engine/dist/index.js');

function createMockDb({ delayMs = 2, withNewRpcs = true } = {}) {
  const db = {
    rooms: new Map(),
    receipts: new Map(),
    limits: new Map(),
    time: Date.now(),
    calls: { readLimited: 0, readIfChanged: 0, read: 0, commit: 0, touchPresence: 0 }
  };
  const pause = () => (delayMs > 0 ? new Promise(r => setTimeout(r, delayMs)) : Promise.resolve());
  const store = {
    async limit() {},
    async read(code, scope, requestId) {
      db.calls.read++;
      await pause();
      const rec = db.rooms.get(code);
      if (rec && rec.expires <= db.time) db.rooms.delete(code);
      return structuredClone({ record: db.rooms.get(code) || null, receipt: db.receipts.get(scope + ':' + requestId) || null, now: db.time });
    },
    async readLimited(input) {
      db.calls.readLimited++;
      await pause();
      const rec = db.rooms.get(input.code);
      if (rec && rec.expires <= db.time) db.rooms.delete(input.code);
      return structuredClone({ allowed: true, record: db.rooms.get(input.code) || null, receipt: db.receipts.get(input.scope + ':' + input.requestId) || null, now: db.time });
    },
    ...(withNewRpcs ? {
      async readIfChanged(input) {
        db.calls.readIfChanged++;
        await pause();
        const rec = db.rooms.get(input.code);
        if (rec && rec.expires <= db.time) db.rooms.delete(input.code);
        const cur = db.rooms.get(input.code);
        const dl = cur?.payload?.rooms?.[0]?.deadline;
        if (cur && input.knownVersion === cur.version && (dl === null || dl === undefined || dl > db.time)) {
          return { allowed: true, now: db.time, unchanged: true, version: cur.version };
        }
        return structuredClone({ allowed: true, record: cur || null, receipt: null, now: db.time });
      },
      async touchPresence(code, playerId, seenAt) {
        db.calls.touchPresence++;
        await pause();
        const rec = db.rooms.get(code);
        if (!rec || rec.expires <= db.time || rec.payload.rooms[0].state?.phase === 'GAME_OVER') return { updated: false };
        rec.payload.presence = { ...(rec.payload.presence || {}), [playerId]: Math.max(Number(rec.payload.presence?.[playerId] || 0), seenAt) };
        return { updated: true };
      }
    } : {}),
    async commit({ code, expectedVersion, payload, scope, requestId, requestHash, response }) {
      db.calls.commit++;
      await pause();
      const key = scope + ':' + requestId;
      if (requestId && db.receipts.has(key)) return { receipt: structuredClone(db.receipts.get(key)) };
      const old = db.rooms.get(code);
      if ((old?.version ?? 0) !== expectedVersion) {
        return {
          conflict: true,
          now: db.time,
          record: old ? structuredClone({ version: old.version, payload: old.payload }) : null
        };
      }
      if (payload) {
        const terminal = payload.rooms[0].state?.phase === 'GAME_OVER' && payload.completionProtocol === 1;
        const expires = terminal ? Math.min(old?.expires ?? Infinity, db.time + 120000) : db.time + 14400000;
        db.rooms.set(code, structuredClone({ version: expectedVersion + 1, payload, expires }));
      } else {
        db.rooms.delete(code);
      }
      if (!requestId) return { committed: true };
      const receipt = { requestHash, response };
      db.receipts.set(key, structuredClone(receipt));
      return { receipt };
    }
  };
  return { db, store };
}

test('serializeRoom strips canonical 25-project catalog and lobby social on active games, and validateSnapshot rehydrates cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtd-codec-'));
  const file = path.join(dir, 'rooms.json');
  try {
    const store = new FileRoomStore(file);
    const manager = new RoomManager({ store });
    const { room, player: host } = manager.create('Host');
    const g1 = manager.join(room.code, 'Guest1').player;
    const g2 = manager.join(room.code, 'Guest2').player;
    for (const p of room.players) manager.connected(room, p);
    manager.react(room, host, g1.id, 'confetti', randomUUID());
    assert.ok(room.social.events.length === 1);

    const lobbySize = Buffer.byteLength(JSON.stringify(serializeRoom(room)));
    manager.start(room, host);
    assert.equal(room.social, undefined, 'room.social must be cleared once game starts');

    const serialized = serializeRoom(room);
    assert.equal('social' in serialized, false);
    assert.equal('projects' in serialized.state, false, 'canonical 25-project catalog must be omitted from serialized state');
    const activeSize = Buffer.byteLength(JSON.stringify(serialized));
    assert.ok(activeSize < lobbySize + 2000, `Expected compact active room (< ${lobbySize + 2000} B), got ${activeSize} B`);

    // Restart via FileRoomStore.load() transparently rehydrates canonicalProjects
    const restoredManager = new RoomManager({ store: new FileRoomStore(file) });
    const restoredRoom = restoredManager.getRoom(room.code);
    assert.equal(restoredRoom.state.projects.length, canonicalProjects.length);
    assert.deepEqual(restoredRoom.state.projects[0], canonicalProjects[0]);
    const view = restoredManager.view(restoredRoom, g2);
    assert.equal(view.game.project.id, restoredRoom.state.deckIds[0]);

    // Custom non-canonical projects and legacy snapshots with projects remain preserved
    const customRoom = {
      code: 'ABC234',
      hostId: 'p1',
      players: [{ id: 'p1', name: 'A', secret: 'a'.repeat(64) }],
      lastActivity: 1,
      deadline: null,
      revision: 1,
      state: { version: 1, deckIds: ['CUSTOM_1'], projects: [{ id: 'CUSTOM_1', title: 'X', description: 'Y', alignment: 'PROTECTOR', verdictLabel: 'T', explanation: 'E', glossary: [] }] }
    };
    const customSer = serializeRoom(customRoom);
    assert.equal(customSer.state.projects.length, 1);
    const revalidated = validateSnapshot({ version: 1, rooms: [customSer] });
    assert.equal(revalidated[0].state.projects[0].id, 'CUSTOM_1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RoomManager.serializeViews matches manager.view deepStrictEqual across all phases and privacy boundaries', () => {
  let fixedNow = 1700000000000;
  const manager = new RoomManager({ currentTime: () => fixedNow });
  const { room, player: host } = manager.create('Host');
  const p2 = manager.join(room.code, 'P2').player;
  const p3 = manager.join(room.code, 'P3').player;
  const p4 = manager.join(room.code, 'P4').player;
  for (const p of room.players) manager.connected(room, p);
  manager.setAvatar(room, p2, 'a12');
  manager.react(room, host, p2.id, 'water', randomUUID());

  // 1. LOBBY
  let serialized = manager.serializeViews(room, room.players);
  for (const p of room.players) {
    assert.deepStrictEqual(JSON.parse(serialized.get(p.id)), manager.view(room, p));
  }

  // 2. DEBATE with partial statement + partial skip vote
  manager.start(room, host);
  manager.submit(room, host, { text: 'Ý kiến của host', stance: 'SUPPORT' });
  manager.skipDiscussion(room, p2);
  serialized = manager.serializeViews(room, room.players);
  for (const p of room.players) {
    assert.deepStrictEqual(JSON.parse(serialized.get(p.id)), manager.view(room, p));
  }

  // Advance to BLIND_ACTION
  for (const p of [host, p3, p4]) manager.skipDiscussion(room, p);
  assert.equal(room.state.phase, 'BLIND_ACTION');

  // 3. BLIND_ACTION with partial locked actions (invest + INSPECT + EXPEL)
  const sabOrProtTarget = p3.id;
  manager.submit(room, host, { action: { invest: true, bankAction: { type: 'NONE' } } });
  manager.submit(room, p2, { action: { invest: false, bankAction: { type: 'EXPEL', targetId: sabOrProtTarget, amount: 1 } } });
  serialized = manager.serializeViews(room, room.players);
  for (const p of room.players) {
    const parsed = JSON.parse(serialized.get(p.id));
    assert.deepStrictEqual(parsed, manager.view(room, p));
    assert.ok(parsed.game.players.every(peer => !Object.hasOwn(peer, 'role') && !Object.hasOwn(peer, 'coins')));
  }

  // Complete round 1 -> REVEAL
  manager.submit(room, p3, { action: { invest: true, bankAction: { type: 'NONE' } } });
  manager.submit(room, p4, { action: { invest: false, bankAction: { type: 'NONE' } } });
  assert.equal(room.state.phase, 'REVEAL');

  // 4. REVEAL
  serialized = manager.serializeViews(room, room.players);
  for (const p of room.players) {
    assert.deepStrictEqual(JSON.parse(serialized.get(p.id)), manager.view(room, p));
  }

  // 5. Kick to trigger REMOVED_BY_HOST and play until GAME_OVER
  manager.next(room, host);
  manager.kick(room, host, p4.id);
  while (room.state.phase !== 'GAME_OVER') {
    for (const ep of activePlayers(room.state)) {
      const rp = room.players.find(x => x.id === ep.id);
      if (room.state.phase === 'DEBATE') manager.skipDiscussion(room, rp);
      else if (room.state.phase === 'BLIND_ACTION') manager.submit(room, rp, { action: { invest: false, bankAction: { type: 'NONE' } } });
      else if (room.state.phase === 'REVEAL') { manager.next(room, host); break; }
    }
  }
  serialized = manager.serializeViews(room, room.players);
  for (const p of room.players) {
    assert.deepStrictEqual(JSON.parse(serialized.get(p.id)), manager.view(room, p));
  }
});

test('25 concurrent joins, submits and action locks succeed with 0 HTTP 503s under async DB delay', async t => {
  const { store, db } = createMockDb({ delayMs: 2 });
  const srv = http.createServer(createServerlessHandler({ store }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const origin = 'http://127.0.0.1:' + srv.address().port;

  const call = (route, body, session) => fetch(origin + route, {
    method: body ? 'POST' : 'GET',
    headers: {
      'x-game-result-cache': '1',
      ...(body ? { 'Content-Type': 'application/json', Origin: origin } : {}),
      ...(session ? { Authorization: 'Bearer ' + session.token, 'x-room-code': session.roomCode } : {})
    },
    body: body ? JSON.stringify({ requestId: randomUUID(), ...body }) : undefined
  }).then(async r => ({ status: r.status, value: await r.json() }));

  const host = (await call('/api/create', { name: 'Host' })).value;
  const joins = await Promise.all(Array.from({ length: 24 }, (_, i) => call('/api/join', { roomCode: host.roomCode, name: 'G' + i })));
  assert.ok(joins.every(j => j.status === 200), 'All 24 concurrent joins must succeed without 503');
  const sessions = [host, ...joins.map(j => j.value)];

  await Promise.all(sessions.map(s => call('/api/state?room=' + host.roomCode, null, s)));
  assert.equal((await call('/api/action', { type: 'start' }, host)).status, 200);

  const states = await Promise.all(sessions.map(s => call('/api/state?room=' + host.roomCode, null, s)));
  const g = states[0].value.game;
  assert.equal(g.phase, 'DEBATE');

  const debateSubmits = await Promise.all(sessions.map((s, idx) =>
    call('/api/action', { type: 'submit', context: { gameId: g.gameId, round: g.round, phase: 'DEBATE' }, payload: { text: 'Ý kiến ' + idx, stance: 'UNSURE' } }, s)
  ));
  assert.ok(debateSubmits.every(r => r.status === 200), 'All 25 concurrent DEBATE submits must succeed');

  const skips = await Promise.all(sessions.map(s =>
    call('/api/action', { type: 'skip_discussion', context: { gameId: g.gameId, round: g.round, phase: 'DEBATE' } }, s)
  ));
  assert.ok(skips.every(r => r.status === 200), 'All 25 concurrent skip_discussion calls must succeed');

  const locks = await Promise.all(sessions.map(s =>
    call('/api/action', { type: 'submit', context: { gameId: g.gameId, round: g.round, phase: 'BLIND_ACTION' }, payload: { action: { invest: false, bankAction: { type: 'NONE' } } } }, s)
  ));
  assert.ok(locks.every(r => r.status === 200), 'All 25 concurrent BLIND_ACTION locks must succeed');

  const after = await call('/api/state?room=' + host.roomCode, null, host);
  assert.equal(after.value.game.phase, 'REVEAL');
  assert.equal(after.value.game.history[0].fastForward, true);
  assert.equal(db.calls.read, 0, 'Conflict responses returning current record avoid extra read RPCs');
});

test('pure-heartbeat state uses touchPresence, never 503s on fallback CAS conflict, and supports conditional 304 + gzip', async t => {
  // 1. With touchPresence
  const { store, db } = createMockDb({ delayMs: 0, withNewRpcs: true });
  const srv = http.createServer(createServerlessHandler({ store }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const origin = 'http://127.0.0.1:' + srv.address().port;

  const post = (route, body, session) => fetch(origin + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, ...(session ? { Authorization: 'Bearer ' + session.token, 'x-room-code': session.roomCode } : {}) },
    body: JSON.stringify({ requestId: randomUUID(), ...body })
  }).then(async r => ({ status: r.status, value: await r.json() }));

  const host = (await post('/api/create', { name: 'HB Host' })).value;
  await post('/api/join', { roomCode: host.roomCode, name: 'G1' });
  await post('/api/join', { roomCode: host.roomCode, name: 'G2' });

  // Initial state poll (presence goes 0 -> now, commits online=true)
  const firstPoll = await fetch(origin + '/api/state?room=' + host.roomCode, { headers: { Authorization: 'Bearer ' + host.token } });
  assert.equal(firstPoll.status, 200);
  const etag1 = firstPoll.headers.get('etag');
  assert.ok(etag1 && etag1.startsWith('W/"'));
  const commitsAfterFirst = db.calls.commit;

  // Immediate conditional poll -> 304 Not Modified via readIfChanged
  const condPoll = await fetch(origin + '/api/state?room=' + host.roomCode, {
    headers: { Authorization: 'Bearer ' + host.token, 'If-None-Match': etag1 }
  });
  assert.equal(condPoll.status, 304);
  assert.equal(db.calls.readIfChanged, 1);

  // Unconditional poll without If-None-Match always returns 200 JSON (backwards compatible with public/app.js)
  const plainPoll = await fetch(origin + '/api/state?room=' + host.roomCode, {
    headers: { Authorization: 'Bearer ' + host.token }
  });
  assert.equal(plainPoll.status, 200);
  const plainJson = await plainPoll.json();
  assert.equal(plainJson.room.code, host.roomCode);

  // Advance clock by 21s -> pure heartbeat uses touchPresence, 0 commit RPCs
  db.time += 21000;
  const hbPoll = await fetch(origin + '/api/state?room=' + host.roomCode, {
    headers: { Authorization: 'Bearer ' + host.token }
  });
  assert.equal(hbPoll.status, 200);
  assert.equal(db.calls.touchPresence, 1);
  assert.equal(db.calls.commit, commitsAfterFirst, 'Pure heartbeat must not call full snapshot commit');

  // 2. Fallback DB without touchPresence: CAS conflict on pure heartbeat still returns 200 (never 503)
  const fallback = createMockDb({ delayMs: 0, withNewRpcs: false });
  const originalCommit = fallback.store.commit.bind(fallback.store);
  let forceConflict = false;
  fallback.store.commit = async args => {
    if (forceConflict) return { conflict: true };
    return originalCommit(args);
  };
  const srv2 = http.createServer(createServerlessHandler({ store: fallback.store }));
  await new Promise(r => srv2.listen(0, '127.0.0.1', r));
  t.after(() => { srv2.closeAllConnections(); srv2.close(); });
  const origin2 = 'http://127.0.0.1:' + srv2.address().port;
  const h2 = await fetch(origin2 + '/api/create', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin2 },
    body: JSON.stringify({ requestId: randomUUID(), name: 'FB' })
  }).then(r => r.json());
  await fetch(origin2 + '/api/state?room=' + h2.roomCode, { headers: { Authorization: 'Bearer ' + h2.token } });
  fallback.db.time += 21000;
  forceConflict = true;
  const hbConflictRes = await fetch(origin2 + '/api/state?room=' + h2.roomCode, { headers: { Authorization: 'Bearer ' + h2.token } });
  assert.equal(hbConflictRes.status, 200, 'Pure-heartbeat CAS conflict must not fail /api/state with 503');
});

test('Vercel multi-IP forwarding headers, 429 Retry-After, and gzip response compression work safely', async t => {
  const { store } = createMockDb({ delayMs: 0 });
  const seenSources = [];
  const origReadLimited = store.readLimited.bind(store);
  store.readLimited = async input => { seenSources.push(input.source); return origReadLimited(input); };
  const srv = http.createServer(createServerlessHandler({ store }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const origin = 'http://127.0.0.1:' + srv.address().port;

  const prevVercel = process.env.VERCEL;
  process.env.VERCEL = '1';
  t.after(() => { if (prevVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = prevVercel; });

  const rA = await fetch(origin + '/api/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'x-forwarded-for': '203.0.113.10, 10.0.0.1' },
    body: JSON.stringify({ requestId: randomUUID(), name: 'Player A' })
  });
  assert.equal(rA.status, 200);
  const host = await rA.json();

  const rB = await fetch(origin + '/api/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'x-forwarded-for': '198.51.100.77, 10.0.0.2' },
    body: JSON.stringify({ requestId: randomUUID(), name: 'Player B' })
  });
  assert.equal(rB.status, 200);
  assert.notEqual(seenSources[0], seenSources[1], 'Distinct multi-hop XFF client IPs under VERCEL=1 must hash distinctly');

  // Verify gzip on large JSON response (create 15 guests to exceed 1024-byte JSON response)
  for (let i = 0; i < 15; i++) {
    await fetch(origin + '/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ requestId: randomUUID(), roomCode: host.roomCode, name: 'G' + i })
    });
  }
  const rawReq = await new Promise((resolve, reject) => {
    const req = http.request(origin + '/api/state?room=' + host.roomCode, {
      headers: { Authorization: 'Bearer ' + host.token, 'Accept-Encoding': 'gzip' }
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(rawReq.status, 200);
  assert.equal(rawReq.headers['content-encoding'], 'gzip');
  const gunzipped = JSON.parse(zlib.gunzipSync(rawReq.body).toString('utf8'));
  assert.equal(gunzipped.room.players.length, 16);

  // Verify 429 Retry-After header when store rejects with RATE_LIMITED
  const rateErrStore = {
    ...store,
    async readLimited() {
      const { HttpError } = require('../server/http-guards.cjs');
      throw new HttpError('RATE_LIMITED', 'Quá nhiều yêu cầu.', 429);
    }
  };
  const srvRate = http.createServer(createServerlessHandler({ store: rateErrStore }));
  await new Promise(r => srvRate.listen(0, '127.0.0.1', r));
  t.after(() => { srvRate.closeAllConnections(); srvRate.close(); });
  const rateRes = await fetch('http://127.0.0.1:' + srvRate.address().port + '/api/state?room=' + host.roomCode, {
    headers: { Authorization: 'Bearer ' + host.token }
  });
  assert.equal(rateRes.status, 429);
  assert.ok(Number(rateRes.headers.get('retry-after')) >= 1);
});

test('DurableCoordinator skips capture() on read-only batches and blocks markChanged() inside read()', async () => {
  let captures = 0, verifies = 0;
  const c = new DurableCoordinator({
    batchMs: 0,
    capture: () => { captures++; return {}; },
    restore: () => {},
    commit: async () => {},
    verify: async () => { verifies++; }
  });
  assert.equal(await c.read(() => 123), 123);
  assert.equal(captures, 0);
  assert.equal(verifies, 1);

  await assert.rejects(c.read(() => c.markChanged('room')), /read-only batch/);
});

test('SupabaseRoomStore caches missing optional RPCs briefly and scopes budgets via withBudget()', async () => {
  let calls = 0;
  const base = new SupabaseRoomStore({
    url: 'https://database.invalid',
    key: 'test-key',
    fetch: async url => {
      calls++;
      if (url.endsWith('_read_limited')) return { ok: false, status: 404, json: async () => ({ code: 'PGRST202' }) };
      return { ok: true, json: async () => (url.endsWith('_limit') ? { allowed: true } : { now: 100, record: null }) };
    }
  });
  const scoped = base.withBudget(5000);
  await scoped.readLimited({ code: 'AAAAAA', scope: 'b'.repeat(64), source: 'a'.repeat(64), sourceOperation: 'api', sessionOperation: 'state' });
  assert.equal(calls, 4); // 1 failed probe + 2 limits + 1 read
  await base.withBudget(5000).readLimited({ code: 'AAAAAA', scope: 'b'.repeat(64), source: 'a'.repeat(64), sourceOperation: 'api', sessionOperation: 'state' });
  assert.equal(calls, 7); // 0 failed probes + 2 limits + 1 read (cached missingRpc!)
});

test('server.cjs skips gzip on binary WebP avatars and emits Content-Length + ETag/304 on HD cards', async t => {
  const { server } = require('../server/server.cjs');
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;

  // Binary avatar must not be gzipped even when Accept-Encoding: gzip is sent
  const avatarRes = await new Promise((resolve, reject) => {
    const req = http.request(origin + '/social/avatars/a01.webp', { headers: { 'Accept-Encoding': 'gzip' } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(avatarRes.status, 200);
  assert.equal(avatarRes.headers['content-encoding'], undefined);
  assert.equal(Number(avatarRes.headers['content-length']), avatarRes.body.length);

  // HD card has Content-Length and ETag -> 304 on If-None-Match
  const cardRes = await fetch(origin + '/cards-hd/PROJ_01.png');
  assert.equal(cardRes.status, 200);
  const etag = cardRes.headers.get('etag');
  assert.ok(etag);
  assert.ok(Number(cardRes.headers.get('content-length')) > 10000);
  await cardRes.body.cancel();

  const card304 = await fetch(origin + '/cards-hd/PROJ_01.png', { headers: { 'If-None-Match': etag } });
  assert.equal(card304.status, 304);
});
