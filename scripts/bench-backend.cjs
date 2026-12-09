'use strict';
// Isolated backend & real-PostgreSQL (PGlite) benchmark tool.
// Never contacts production or external targets.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const zlib = require('node:zlib');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');

const repoArgIdx = process.argv.indexOf('--repo');
const ROOT = repoArgIdx !== -1 && process.argv[repoArgIdx + 1]
  ? path.resolve(process.argv[repoArgIdx + 1])
  : path.resolve(__dirname, '..');

function resolvePglite() {
  const target = process.env.PGLITE_MODULE_PATH || '@electric-sql/pglite';
  return require(require.resolve(target, { paths: [ROOT] })).PGlite;
}

function quantiles(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const at = fraction => sorted.length ? Number(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)].toFixed(2)) : null;
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.length ? Number(sorted.at(-1).toFixed(2)) : null };
}

async function pool(items, concurrency, task) {
  let cursor = 0, firstError = null;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length && !firstError) {
      const item = items[cursor++];
      try { await task(item); } catch (error) { firstError ||= error; }
    }
  }));
  if (firstError) throw firstError;
}

function measureMicroBenchmarks() {
  const { RoomManager } = require(path.join(ROOT, 'server/rooms.cjs'));
  const { serializeRoom } = require(path.join(ROOT, 'server/room-store.cjs'));
  const { activePlayers } = require(path.join(ROOT, 'engine/dist/index.js'));

  function buildRoom(playerCount, roundsPlayed) {
    const manager = new RoomManager();
    const { room, player: host } = manager.create('Host');
    for (let i = 1; i < playerCount; i++) {
      manager.join(room.code, 'Player ' + i);
    }
    for (const p of room.players) {
      manager.connected(room, p);
      if (roundsPlayed === 0) {
        try { manager.react(room, p, room.players[(room.players.indexOf(p) + 1) % room.players.length].id, 'confetti', randomUUID()); } catch {}
      }
    }
    if (roundsPlayed > 0) {
      manager.start(room, host);
      const byId = new Map(room.players.map(p => [p.id, p]));
      for (let r = 1; r <= roundsPlayed; r++) {
        for (const ep of activePlayers(room.state)) {
          manager.submit(room, byId.get(ep.id), { text: 'Nhận định benchmark vòng ' + r, stance: 'SUPPORT' });
        }
        for (const ep of activePlayers(room.state)) {
          if (room.state.phase !== 'DEBATE') break;
          manager.skipDiscussion(room, byId.get(ep.id));
        }
        for (const ep of activePlayers(room.state)) {
          manager.submit(room, byId.get(ep.id), { action: { invest: false, bankAction: { type: 'NONE' } } });
        }
        if (r < roundsPlayed && room.state.phase === 'REVEAL') {
          manager.next(room, host);
        }
      }
    }
    return { manager, room };
  }

  const snapshotSizes = {};
  for (const players of [12, 50]) {
    for (const [label, rounds] of [['lobby', 0], ['round1', 1], ['round5', 5], ['round10', 10]]) {
      const { room } = buildRoom(players, rounds);
      const bytes = Buffer.byteLength(JSON.stringify(serializeRoom(room)));
      snapshotSizes[`p${players}_${label}`] = bytes;
    }
  }

  // Broadcast / view serialization throughput for 100-player Round 10 room
  const { manager: mgr100, room: room100 } = buildRoom(100, 10);
  const viewIterations = 5;
  let viewBytes = 0;
  const viewStart = performance.now();
  for (let i = 0; i < viewIterations; i++) {
    if (typeof mgr100.serializeViews === 'function') {
      const frames = mgr100.serializeViews(room100, room100.players);
      for (const f of frames) viewBytes += Buffer.byteLength(f[1]);
    } else {
      for (const p of room100.players) {
        viewBytes += Buffer.byteLength(JSON.stringify(mgr100.view(room100, p)));
      }
    }
  }
  const viewTotalMs = Number((performance.now() - viewStart).toFixed(2));

  // Cold-start require cost for api/game.js
  const coldStartBegin = performance.now();
  delete require.cache[require.resolve(path.join(ROOT, 'api/game.js'))];
  delete require.cache[require.resolve(path.join(ROOT, 'server/serverless-game.cjs'))];
  delete require.cache[require.resolve(path.join(ROOT, 'server/supabase-room-store.cjs'))];
  require(path.join(ROOT, 'api/game.js'));
  const coldRequireMs = Number((performance.now() - coldStartBegin).toFixed(2));

  return {
    snapshotBytes: snapshotSizes,
    broadcast100PlayersR10: {
      iterations: viewIterations,
      totalMs: viewTotalMs,
      perBroadcastMs: Number((viewTotalMs / viewIterations).toFixed(2)),
      totalBytesPerBroadcast: Math.round(viewBytes / viewIterations)
    },
    coldRequireMs
  };
}

class PgliteBenchStore {
  constructor(db, metrics, capabilities, rpcRttMs = 4) {
    this.db = db;
    this.rpcRttMs = rpcRttMs;
    this.metrics = metrics;
    this.capabilities = capabilities;
    this.queue = Promise.resolve();
    this.clockOffsetMs = 0;
  }

  execSerialized(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async rpc(name, sql, params) {
    this.metrics.rpcCalls[name] = (this.metrics.rpcCalls[name] || 0) + 1;
    this.metrics.dbIngressBytes += Buffer.byteLength(JSON.stringify(params));
    if (this.rpcRttMs > 0) await new Promise(r => setTimeout(r, this.rpcRttMs));
    const res = await this.execSerialized(async () => {
      return (await this.db.query(sql, params)).rows[0].result;
    });
    if (res && typeof res.now === 'number') res.now += this.clockOffsetMs;
    this.metrics.dbEgressBytes += Buffer.byteLength(JSON.stringify(res));
    return res;
  }

  async limit(source, operation) {
    const res = await this.rpc('limit', 'select public.game_trial_limit($1,$2) as result', [source, operation]);
    if (!res.allowed) {
      const err = new Error('Rate limited'); err.code = 'RATE_LIMITED'; err.status = 429; err.public = true;
      throw err;
    }
  }

  async read(code, scope, requestId) {
    return this.rpc('read', 'select public.game_trial_read($1,$2,$3) as result', [code || null, scope || null, requestId || null]);
  }

  async readLimited({ code, scope, requestId, source, sourceOperation, sessionOperation = null }) {
    if (!this.capabilities.hasReadLimited) {
      await this.limit(source, sourceOperation);
      if (sessionOperation) await this.limit(scope, sessionOperation);
      return this.read(code, scope, requestId);
    }
    const res = await this.rpc(
      'read_limited',
      'select public.game_trial_read_limited($1,$2,$3,$4,$5,$6) as result',
      [code || null, scope || null, requestId || null, source, sourceOperation, sessionOperation]
    );
    if (res?.allowed === false) {
      const err = new Error('Rate limited'); err.code = 'RATE_LIMITED'; err.status = 429; err.public = true;
      throw err;
    }
    return res;
  }

  async touchPresence(code, playerId, seenAt) {
    if (!this.capabilities.hasTouchPresence) return { unsupported: true };
    return this.rpc(
      'touch_presence',
      'select public.game_trial_touch_presence($1,$2,$3) as result',
      [code, playerId, seenAt]
    );
  }

  async readIfChanged({ code, scope, requestId, source, sourceOperation, sessionOperation = null, knownVersion = null }) {
    if (!this.capabilities.hasReadIfChanged) {
      return this.readLimited({ code, scope, requestId, source, sourceOperation, sessionOperation });
    }
    const res = await this.rpc(
      'read_if_changed',
      'select public.game_trial_read_if_changed($1,$2,$3,$4,$5,$6,$7) as result',
      [code || null, scope || null, requestId || null, source, sourceOperation, sessionOperation, knownVersion]
    );
    if (res?.allowed === false) {
      const err = new Error('Rate limited'); err.code = 'RATE_LIMITED'; err.status = 429; err.public = true;
      throw err;
    }
    return res;
  }

  async commit(value) {
    const res = await this.rpc(
      'commit',
      'select public.game_trial_commit($1,$2,$3,$4,$5,$6,$7,$8,$9) as result',
      [value.code, value.expectedVersion, value.payload, value.scope, value.requestId, value.requestHash, value.response, value.source, value.operation]
    );
    if (res?.conflict) this.metrics.casConflicts++;
    if (res?.error === 'ADMISSION_LIMIT') {
      const err = new Error('Admission limit'); err.code = 'ADMISSION_LIMIT'; err.status = 429; err.public = true; throw err;
    }
    if (res?.error === 'SERVER_BUSY') {
      const err = new Error('Server busy'); err.code = 'SERVER_BUSY'; err.status = 503; err.public = true; throw err;
    }
    if (res && typeof res.now === 'number') res.now += this.clockOffsetMs;
    return res;
  }
}

async function setupPglite() {
  const PGlite = resolvePglite();
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create role service_role;');
  const migDir = path.join(ROOT, 'supabase', 'migrations');
  const files = fs.readdirSync(migDir).filter(f => f.endsWith('.sql')).sort();
  for (const file of files) {
    await db.exec(fs.readFileSync(path.join(migDir, file), 'utf8'));
  }
  const procs = (await db.query("select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and proname like 'game_trial_%'")).rows.map(r => r.proname);
  return {
    db,
    migrations: files,
    capabilities: {
      hasReadLimited: procs.includes('game_trial_read_limited'),
      hasTouchPresence: procs.includes('game_trial_touch_presence'),
      hasReadIfChanged: procs.includes('game_trial_read_if_changed')
    }
  };
}

async function runHttpScenario(name, { roomsCount, playersPerRoom, roundsToPlay, concurrency, heartbeatPolls, useGzip = false, useConditional = false }) {
  const { db, migrations, capabilities } = await setupPglite();
  const metrics = {
    completedMatches: 0,
    completedRounds: 0,
    releasedCompletedRooms: 0,
    rpcCalls: {},
    dbIngressBytes: 0,
    dbEgressBytes: 0,
    casConflicts: 0,
    httpStatuses: {},
    httpWireBytes: 0,
    httpJsonBytes: 0,
    failedOps: {}
  };
  const store = new PgliteBenchStore(db, metrics, capabilities);
  const { createServerlessHandler } = require(path.join(ROOT, 'server/serverless-game.cjs'));
  const handler = createServerlessHandler({ store });
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const lat = {};
  const recordLat = (op, ms) => { (lat[op] ||= []).push(ms); };

  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  async function req(op, route, session, body, extraHeaders = {}) {
    const start = performance.now();
    const payloadStr = body ? JSON.stringify({ requestId: randomUUID(), ...body }) : null;
    const headers = {
      'x-game-result-cache': '1',
      'Accept-Encoding': useGzip ? 'gzip' : 'identity',
      ...(payloadStr ? { 'Content-Type': 'application/json', Origin: origin, 'Content-Length': String(Buffer.byteLength(payloadStr)) } : {}),
      ...(session ? { Authorization: 'Bearer ' + session.token, 'x-room-code': session.roomCode } : {}),
      ...extraHeaders
    };
    const res = await new Promise((resolve, reject) => {
      const r = http.request(origin + route, { method: payloadStr ? 'POST' : 'GET', headers, agent }, response => {
        const chunks = [];
        response.on('data', c => chunks.push(c));
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, rawBuf: Buffer.concat(chunks) }));
      });
      r.on('error', reject);
      if (payloadStr) r.write(payloadStr);
      r.end();
    });
    recordLat(op, performance.now() - start);
    metrics.httpStatuses[res.status] = (metrics.httpStatuses[res.status] || 0) + 1;
    metrics.httpWireBytes += res.rawBuf.byteLength;
    const etag = res.headers.etag || null;
    let parsed = null;
    if (res.status !== 304 && res.rawBuf.byteLength > 0) {
      const decoded = res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(res.rawBuf) : res.rawBuf;
      metrics.httpJsonBytes += decoded.byteLength;
      parsed = JSON.parse(decoded.toString('utf8'));
    }
    return { status: res.status, value: parsed, etag };
  }

  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();

  try {
    const rooms = [];
    for (let r = 0; r < roomsCount; r++) {
      const created = await req('create', '/api/create', null, { name: `Host_${r}` });
      assert.equal(created.status, 200, JSON.stringify(created.value));
      rooms.push({ code: created.value.roomCode, host: created.value, players: [created.value] });
    }

    const joinTasks = [];
    for (const rm of rooms) {
      for (let p = 1; p < playersPerRoom; p++) {
        joinTasks.push({ rm, name: `P_${rm.code}_${p}` });
      }
    }
    await pool(joinTasks, concurrency, async task => {
      const res = await req('join', '/api/join', null, { roomCode: task.rm.code, name: task.name });
      if (res.status === 200) task.rm.players.push(res.value);
      else metrics.failedOps.join = (metrics.failedOps.join || 0) + 1;
    });

    const allSessions = rooms.flatMap(rm => rm.players);
    await pool(allSessions, concurrency, async s => {
      const r = await req('state', '/api/state?room=' + s.roomCode, s);
      if (r.status !== 200) metrics.failedOps.state = (metrics.failedOps.state || 0) + 1;
      if (r.etag) s.etag = r.etag;
    });

    for (let h = 0; h < heartbeatPolls; h++) {
      store.clockOffsetMs += 21000;
      await pool(allSessions, concurrency, async s => {
        const hdr = useConditional && s.etag ? { 'If-None-Match': s.etag } : {};
        const r = await req('state_hb', '/api/state?room=' + s.roomCode, s, null, hdr);
        if (![200, 304].includes(r.status)) metrics.failedOps.state_hb = (metrics.failedOps.state_hb || 0) + 1;
        if (r.etag) s.etag = r.etag;
      });
    }

    await pool(rooms, Math.min(concurrency, rooms.length), async rm => {
      let r = await req('start', '/api/action', rm.host, { type: 'start' });
      if (r.status !== 200) { metrics.failedOps.start = (metrics.failedOps.start || 0) + 1; r = await req('start', '/api/action', rm.host, { type: 'start' }); }
      assert.equal(r.status, 200, JSON.stringify(r.value));
    });

    for (let round = 1; round <= roundsToPlay; round++) {
      const stateMap = new Map();
      await pool(allSessions, concurrency, async s => {
        const r = await req('state', '/api/state?room=' + s.roomCode, s);
        if (r.status === 200) stateMap.set(s.playerId, r.value);
        else metrics.failedOps.state = (metrics.failedOps.state || 0) + 1;
      });

      await pool(allSessions, concurrency, async s => {
        const g = stateMap.get(s.playerId)?.game;
        if (!g || g.phase !== 'DEBATE') return;
        const r = await req('submit_debate', '/api/action', s, {
          type: 'submit',
          context: { gameId: g.gameId, round: g.round, phase: 'DEBATE' },
          payload: { text: `Nhận định vòng ${round}`, stance: 'UNSURE' }
        });
        if (r.status !== 200) metrics.failedOps.submit_debate = (metrics.failedOps.submit_debate || 0) + 1;
      });

      await pool(allSessions, concurrency, async s => {
        const hdr = useConditional && s.etag ? { 'If-None-Match': s.etag } : {};
        const r = await req('state', '/api/state?room=' + s.roomCode, s, null, hdr);
        if (r.status === 200 && r.etag) s.etag = r.etag;
      });

      await pool(allSessions, concurrency, async s => {
        const g = stateMap.get(s.playerId)?.game;
        if (!g || g.phase !== 'DEBATE') return;
        const r = await req('skip_discussion', '/api/action', s, {
          type: 'skip_discussion',
          context: { gameId: g.gameId, round: g.round, phase: 'DEBATE' }
        });
        if (r.status !== 200) metrics.failedOps.skip_discussion = (metrics.failedOps.skip_discussion || 0) + 1;
      });

      // Ensure every room is in BLIND_ACTION (in case a burst had 503 on skip_discussion)
      const roomStates = await Promise.all(rooms.map(rm => req('state', '/api/state?room=' + rm.code, rm.host)));
      if (roomStates.some(r => r.value?.game?.phase === 'DEBATE')) {
        store.clockOffsetMs += 125000;
        await Promise.all(rooms.map(rm => req('state', '/api/state?room=' + rm.code, rm.host)));
      }

      await pool(allSessions, concurrency, async s => {
        const g = stateMap.get(s.playerId)?.game;
        if (!g) return;
        const r = await req('submit_action', '/api/action', s, {
          type: 'submit',
          context: { gameId: g.gameId, round: g.round, phase: 'BLIND_ACTION' },
          payload: { action: { invest: false, bankAction: { type: 'NONE' } } }
        });
        if (r.status !== 200) metrics.failedOps.submit_action = (metrics.failedOps.submit_action || 0) + 1;
      });

      const blindStates = await Promise.all(rooms.map(rm => req('state', '/api/state?room=' + rm.code, rm.host)));
      if (blindStates.some(r => r.value?.game?.phase === 'BLIND_ACTION')) {
        store.clockOffsetMs += 65000;
        await Promise.all(rooms.map(rm => req('state', '/api/state?room=' + rm.code, rm.host)));
      }

      await pool(allSessions, concurrency, async s => {
        const r = await req('state', '/api/state?room=' + s.roomCode, s);
        if (r.status === 200) stateMap.set(s.playerId, r.value);
        else metrics.failedOps.state = (metrics.failedOps.state || 0) + 1;
      });

      if (round < roundsToPlay) {
        await pool(rooms, Math.min(concurrency, rooms.length), async rm => {
          let st = await req('state', '/api/state?room=' + rm.code, rm.host);
          const g = st.value?.game;
          if (!g || g.phase !== 'REVEAL') return;
          const r = await req('next', '/api/action', rm.host, {
            type: 'next',
            context: { gameId: g.gameId, round: g.round, phase: 'REVEAL' }
          });
          if (r.status !== 200) metrics.failedOps.next = (metrics.failedOps.next || 0) + 1;
        });
      }
    }

    const completed = new Set();
    await pool(rooms, Math.min(concurrency, rooms.length), async room => {
      const finalState = await req('state', '/api/state?room=' + room.code, room.host);
      const game = finalState.value?.game;
      if (game?.phase === 'GAME_OVER') {
        completed.add(room.code);
        metrics.completedMatches++;
        metrics.completedRounds += game.history.length;
      }
    });
    if (completed.size) {
      await pool(allSessions.filter(session => completed.has(session.roomCode)), concurrency, async s => {
        const r = await req('finish_leave', '/api/action', s, { type: 'finish_leave' });
        assert.equal(r.status, 200, JSON.stringify(r.value));
      });
      const { rows } = await db.query('select code from green_trap_trial.rooms where code=any($1::text[])', [[...completed]]);
      metrics.releasedCompletedRooms = completed.size - rows.length;
    }
  } finally {
    lag.disable();
    server.closeAllConnections();
    agent.destroy();
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }

  const wallMs = Number((performance.now() - wallStart).toFixed(2));
  const cpuUsed = process.cpuUsage(cpuStart);
  const totalRequests = Object.values(metrics.httpStatuses).reduce((a, b) => a + b, 0);
  const latencyMs = {};
  for (const [k, v] of Object.entries(lat)) latencyMs[k] = quantiles(v);

  return {
    name,
    migrationsCount: migrations.length,
    capabilities,
    roomsCount,
    playersPerRoom,
    roundsToPlay,
    concurrency,
    wallMs,
    reqPerSec: Number((totalRequests / (wallMs / 1000)).toFixed(2)),
    totalRequests,
    cpuMs: Number(((cpuUsed.user + cpuUsed.system) / 1000).toFixed(2)),
    eventLoopP95Ms: Number((lag.percentile(95) / 1e6).toFixed(2)),
    rssMiB: Number((process.memoryUsage().rss / 1048576).toFixed(2)),
    ...metrics,
    latencyMs
  };
}

(async () => {
  const micro = measureMicroBenchmarks();
  const s1 = await runHttpScenario('S1_1x12_full10rounds', { roomsCount: 1, playersPerRoom: 12, roundsToPlay: 10, concurrency: 6, heartbeatPolls: 2 });
  const s2 = await runHttpScenario('S2_1x25_burst', { roomsCount: 1, playersPerRoom: 25, roundsToPlay: 2, concurrency: 25, heartbeatPolls: 2 });
  const s3 = await runHttpScenario('S3_3x12_multiroom', { roomsCount: 3, playersPerRoom: 12, roundsToPlay: 3, concurrency: 18, heartbeatPolls: 2 });
  const s4 = await runHttpScenario('S4_1x12_gzip_conditional', { roomsCount: 1, playersPerRoom: 12, roundsToPlay: 10, concurrency: 6, heartbeatPolls: 2, useGzip: true, useConditional: true });
  const report = {
    repo: ROOT,
    timestamp: new Date().toISOString(),
    node: process.version,
    cpus: os.cpus().length,
    micro,
    scenarios: [s1, s2, s3, s4]
  };
  const json = JSON.stringify(report, null, 2);
  if (process.env.BENCH_OUT) fs.writeFileSync(process.env.BENCH_OUT, json);
  console.log(json);
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
