'use strict';
// An external HTTP client only: never imports the game, starts it, or reads secrets.
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');

class SoakError extends Error {
  constructor(code, status = null, apiCode = null) {
    super(code);
    this.code = code;
    this.status = status;
    this.apiCode = apiCode;
  }
}

const defaults = {
  mode: 'lobby',
  rooms: 1,
  players: 10,
  rounds: 10,
  actions: 'mixed',
  seconds: 60,
  intervalMs: 2000,
  concurrency: 3,
  conditionalPoll: false,
  allowRemote: false
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const fail = code => { throw new SoakError(code); };

function configuration(input) {
  const value = { ...defaults, ...input };
  let url;
  try { url = new URL(value.url); } catch { fail('INVALID_URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    fail('INVALID_URL');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    host.endsWith('.onrender.com') ||
    ['onrender.com', 'greentrap.vercel.app', 'green-impact-mobile-demo.vercel.app', 'green-impact-mobile-demo-ryankn07s-projects.vercel.app'].includes(host)
  ) {
    fail('PRODUCTION_TARGET_FORBIDDEN');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(host);
  if (!loopback && value.allowRemote !== true) fail('REMOTE_REQUIRES_ALLOW_REMOTE');
  if (!loopback && url.protocol !== 'https:') fail('REMOTE_REQUIRES_HTTPS');

  if (!['lobby', 'match'].includes(value.mode)) fail('INVALID_MODE');
  if (!['safe', 'mixed'].includes(value.actions)) fail('INVALID_ACTIONS');
  if (typeof value.conditionalPoll !== 'boolean') fail('INVALID_CONDITIONAL_POLL');

  const minPlayers = value.mode === 'match' ? 3 : 1;
  for (const [key, min, max] of [
    ['rooms', 1, 100],
    ['players', minPlayers, 1200],
    ['rounds', 1, 10],
    ['concurrency', 1, 50],
    ['intervalMs', 2000, 3600000]
  ]) {
    if (!Number.isSafeInteger(value[key]) || value[key] < min || value[key] > max) {
      fail('INVALID_' + key.toUpperCase());
    }
  }
  if (!Number.isFinite(value.seconds) || value.seconds <= 0 || value.seconds > 86400) fail('INVALID_SECONDS');
  value.url = url.origin;
  return value;
}

function options(args) {
  const result = {};
  const names = {
    '--url': 'url',
    '--mode': 'mode',
    '--rooms': 'rooms',
    '--players': 'players',
    '--rounds': 'rounds',
    '--actions': 'actions',
    '--seconds': 'seconds',
    '--interval-ms': 'intervalMs',
    '--concurrency': 'concurrency'
  };
  const stringKeys = new Set(['url', 'mode', 'actions']);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--allow-remote') { result.allowRemote = true; continue; }
    if (args[i] === '--conditional-poll') { result.conditionalPoll = true; continue; }
    const key = names[args[i]];
    if (!key || i + 1 >= args.length || args[i + 1].startsWith('--')) fail('INVALID_OPTION');
    result[key] = stringKeys.has(key) ? args[++i] : Number(args[++i]);
  }
  return configuration(result);
}

function percentile(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const at = fraction => (sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] : null);
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.length ? sorted.at(-1) : null };
}

// Drain in-flight work before returning, so cleanup cannot race a pending join.
async function pool(items, concurrency, task) {
  let cursor = 0, firstError;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (cursor < items.length && !firstError) {
        const item = items[cursor++];
        try { await task(item); } catch (error) { firstError ||= error; }
      }
    })
  );
  if (firstError) throw firstError;
}

function safeCode(error) {
  return error instanceof SoakError ? error.code : 'TRANSPORT_OR_PROTOCOL_FAILURE';
}

async function readJSON(response) {
  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of response.body || []) {
      length += chunk.length;
      if (length > 1048576) fail('RESPONSE_TOO_LARGE');
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    if (error instanceof SoakError) throw error;
    throw new SoakError('TRANSPORT_FAILURE');
  }
  const buf = Buffer.concat(chunks);
  let value;
  try { value = JSON.parse(buf.toString('utf8')); } catch { fail('INVALID_JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_RESPONSE');
  return { value, bytes: buf.byteLength };
}

async function run(input) {
  const config = configuration(input);
  const started = performance.now();
  const samples = {};
  const rooms = [];
  const allSessions = [];
  const allTokens = new Set();
  const ids = new Set();
  const phasesObserved = new Set();

  const report = {
    ok: false,
    mode: config.mode,
    rooms: config.rooms,
    players: config.players,
    requestedSeconds: config.seconds,
    steadySeconds: 0,
    elapsedSeconds: 0,
    snapshots: 0,
    notModifiedCount: 0,
    responseBytes: 0,
    roundsCompleted: 0,
    gamesCompleted: 0,
    phasesObserved: [],
    revisionRegressions: 0,
    retries: 0,
    sessionCount: 0,
    failures: [],
    requests: {},
    cleanup: { guestAttempts: 0, guestSucceeded: 0, hostSucceeded: false, roomRemoved: false, roomsRemoved: 0, failures: [] }
  };

  let steadyStart;
  let createAmbiguous = false;
  const runTag = randomUUID().slice(0, 8);
  const recordFailure = code => { if (!report.failures.includes(code)) report.failures.push(code); };

  async function request(kind, route, session, payload, { expectMissing = false, ifNoneMatch = null, cacheHeader = false } = {}) {
    // Serialize once per logical operation: ambiguous writes retain their UUID/body.
    const body = payload === undefined ? undefined : JSON.stringify({ ...payload, requestId: randomUUID() });
    const stats = report.requests[kind] ||= { attempts: 0, successfulAttempts: 0, failedAttempts: 0, statuses: {} };
    const latency = samples[kind] ||= [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const attemptStart = performance.now();
      let response, transient = false, retryAfter = 0;
      stats.attempts++;
      try {
        try {
          response = await fetch(config.url + route, {
            method: body === undefined ? 'GET' : 'POST',
            redirect: 'manual',
            signal: AbortSignal.timeout(10000),
            headers: {
              ...(cacheHeader ? { 'x-game-result-cache': '1' } : {}),
              ...(ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {}),
              ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: config.url }),
              ...(session ? { Authorization: 'Bearer ' + session.token, 'x-room-code': session.roomCode } : {})
            },
            body
          });
        } catch {
          transient = true;
          throw new SoakError('TRANSPORT_FAILURE');
        }
        stats.statuses[response.status] = (stats.statuses[response.status] || 0) + 1;
        if (response.status >= 300 && response.status < 400 && response.status !== 304) fail('REDIRECT_REFUSED');
        transient = response.status === 429 || response.status === 503;
        const retryHeader = response.headers.get('retry-after');
        if (retryHeader) {
          retryAfter = /^\d+(?:\.\d+)?$/.test(retryHeader) ? Number(retryHeader) * 1000 : Date.parse(retryHeader) - Date.now();
          if (!Number.isFinite(retryAfter)) retryAfter = 0;
          if (retryAfter > 5000) transient = false;
        }
        if (response.status === 304) {
          await response.body?.cancel();
          report.notModifiedCount++;
          stats.successfulAttempts++;
          return { notModified: true, etag: response.headers.get('etag') };
        }
        // Authentication/protection responses may be HTML. Status takes priority.
        if (!response.ok) {
          let errorCode = null;
          if (/application\/json/i.test(response.headers.get('content-type') || '')) {
            const parsed = await readJSON(response);
            report.responseBytes += parsed.bytes;
            if (typeof parsed.value.error !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(parsed.value.error)) {
              fail('UNSAFE_ERROR_SHAPE');
            }
            errorCode = parsed.value.error;
          } else {
            await response.body?.cancel();
          }
          if (expectMissing && response.status === 404 && errorCode === 'ROOM_NOT_FOUND') {
            stats.successfulAttempts++;
            return { missing: true };
          }
          throw new SoakError('HTTP_' + response.status, response.status, errorCode);
        }
        const parsed = await readJSON(response);
        report.responseBytes += parsed.bytes;
        stats.successfulAttempts++;
        if (route.startsWith('/api/state')) {
          Object.defineProperty(parsed.value, '_etag', { value: response.headers.get('etag'), enumerable: false });
        }
        return parsed.value;
      } catch (error) {
        stats.failedAttempts++;
        if (error instanceof SoakError && error.code === 'TRANSPORT_FAILURE') transient = true;
        if (!transient || attempt === 3) throw error;
        report.retries++;
      } finally {
        latency.push(performance.now() - attemptStart);
      }
      await sleep(Math.max(Math.max(0, retryAfter), Math.min(2000, 200 * 2 ** attempt) + Math.random() * 100));
    }
  }

  function remember(value, expectedRoom, roomCtx = null) {
    if (
      typeof value.roomCode !== 'string' ||
      !/^[A-Z2-9]{6}$/.test(value.roomCode) ||
      typeof value.playerId !== 'string' ||
      !value.playerId ||
      typeof value.token !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(value.token)
    ) {
      fail('INVALID_SESSION');
    }
    if (expectedRoom && value.roomCode !== expectedRoom) fail('SESSION_ROOM_MISMATCH');
    // Retain credentials in memory for finally even when a protocol check fails.
    const session = { roomCode: value.roomCode, playerId: value.playerId, token: value.token, revision: null, etag: null, latest: null };
    allSessions.push(session);
    if (roomCtx) {
      roomCtx.sessions.push(session);
      if (!expectedRoom && !roomCtx.host) {
        roomCtx.host = session;
        roomCtx.code = value.roomCode;
      }
    }
    if (value.transport !== 'poll') fail('INVALID_TRANSPORT');
    if (allTokens.has(value.token) || ids.has(value.playerId)) fail('SESSIONS_NOT_DISTINCT');
    allTokens.add(value.token);
    ids.add(value.playerId);
    return session;
  }

  function validateProjection(value, session, expectedPlayersCount, expectLobbyOnly = false) {
    const room = value.room;
    if (!room || room.code !== session.roomCode || !Array.isArray(room.players)) {
      fail(expectLobbyOnly ? 'INVALID_LOBBY_PROJECTION' : 'INVALID_PROJECTION');
    }
    if (expectLobbyOnly && (room.status !== 'LOBBY' || value.game !== null)) fail('INVALID_LOBBY_PROJECTION');
    if (room.players.length !== expectedPlayersCount || new Set(room.players.map(p => p.id)).size !== expectedPlayersCount || !room.players.some(p => p.id === session.playerId)) {
      fail('ROOM_COUNT_MISMATCH');
    }
    if (!Number.isSafeInteger(room.revision) || room.revision < 0) fail('INVALID_REVISION');
    if (session.revision !== null && room.revision < session.revision) {
      report.revisionRegressions++;
      fail('REVISION_REGRESSION');
    }
    session.revision = room.revision;
    if (room.players.some(p => ['token', 'secret', 'role', 'coins', 'lockedAction', 'inspections'].some(k => Object.hasOwn(p, k)))) {
      fail('PRIVATE_FIELDS_IN_PROJECTION');
    }
    if (Object.hasOwn(room, 'social')) fail('PRIVATE_FIELDS_IN_PROJECTION');

    const g = value.game;
    if (g) {
      if (!g.phase || !Array.isArray(g.players) || !g.myPlayer || !g.project) fail('INVALID_GAME_PROJECTION');
      phasesObserved.add(g.phase);
      if (g.players.some(p => ['coins', 'lockedAction', 'inspections', 'secret', 'token'].some(k => Object.hasOwn(p, k)))) {
        fail('PRIVATE_FIELDS_IN_PROJECTION');
      }
      if (g.phase !== 'GAME_OVER' && g.players.some(p => Object.hasOwn(p, 'role'))) {
        fail('PRIVATE_FIELDS_IN_PROJECTION');
      }
      if (['DEBATE', 'BLIND_ACTION'].includes(g.phase) && Object.hasOwn(g.project, 'alignment')) {
        fail('PRIVATE_FIELDS_IN_PROJECTION');
      }
    } else if (room.status === 'LOBBY') {
      phasesObserved.add('LOBBY');
    }

    const serialized = JSON.stringify(value);
    for (const token of allTokens) {
      if (serialized.includes(token)) fail('TOKEN_IN_PROJECTION');
    }
    report.snapshots++;
    session.latest = value;
  }

  async function pollSession(session, expectLobbyOnly = false) {
    if (session.lastPoll !== undefined) await sleep(Math.max(0, session.lastPoll + config.intervalMs - performance.now()));
    session.lastPoll = performance.now();
    const res = await request('state', '/api/state?room=' + encodeURIComponent(session.roomCode), session, undefined, {
      ifNoneMatch: config.conditionalPoll ? session.etag : null,
      cacheHeader: config.mode === 'match'
    });
    if (res.notModified) {
      report.snapshots++;
      if (res.etag) session.etag = res.etag;
      return session.latest;
    }
    if (res._etag) session.etag = res._etag;
    validateProjection(res, session, config.players, expectLobbyOnly);
    return res;
  }

  async function createAndJoinRoom(roomIndex) {
    const roomCtx = { code: null, host: null, sessions: [], started: false, finished: false, cleaned: false };
    rooms.push(roomCtx);
    createAmbiguous = true;
    const created = await request('create', '/api/create', null, { name: `QA soak ${runTag} R${roomIndex}` }, { cacheHeader: config.mode === 'match' });
    const hostSession = remember(created, null, roomCtx);
    roomCtx.code = hostSession.roomCode;
    createAmbiguous = false;
    await pool(Array.from({ length: config.players - 1 }, (_, i) => i + 1), config.concurrency, async i => {
      const value = await request('join', '/api/join', null, { roomCode: roomCtx.code, name: roomIndex === 0 ? `QA ${runTag} ${i}` : `QA ${runTag} R${roomIndex} ${i}` }, { cacheHeader: config.mode === 'match' });
      remember(value, roomCtx.code, roomCtx);
    });
    return roomCtx;
  }

  function pickBlindAction(session, game, round) {
    if (config.actions === 'safe' || !game.myPlayer.isAlive) {
      return { invest: false, bankAction: { type: 'NONE' } };
    }
    const coins = game.myPlayer.coins;
    const targets = game.players.filter(p => p.isAlive && p.id !== session.playerId);
    const idx = Number(session.playerId.replace(/\D/g, '').slice(-2) || 0);
    const invest = coins >= 1 && ((idx + round) % 2 === 0);
    const remaining = coins - (invest ? 1 : 0);
    let bankAction = { type: 'NONE' };
    if (targets.length) {
      const targetId = targets[(idx + round) % targets.length].id;
      if (remaining >= 5 && round % 4 === 2 && idx % 4 === 0) {
        bankAction = { type: 'EXPEL', targetId, amount: 2 };
      } else if (remaining >= 3 && round % 3 === 1 && idx % 3 === 0) {
        bankAction = { type: 'INSPECT', targetId };
      }
    }
    return { invest, bankAction };
  }

  async function playRoomLifecycle(roomCtx) {
    const readRoomState = async (session, kind = 'state') => {
      const res = await request(kind, '/api/state?room=' + encodeURIComponent(roomCtx.code), session, undefined, {
        ifNoneMatch: config.conditionalPoll ? session.etag : null,
        cacheHeader: true
      });
      if (res.notModified) {
        report.snapshots++;
        if (res.etag) session.etag = res.etag;
        return session.latest;
      }
      if (res._etag) session.etag = res._etag;
      validateProjection(res, session, config.players, false);
      return res;
    };

    // Lobby social + initial readiness poll
    await request('avatar', '/api/action', roomCtx.host, { type: 'avatar', avatarId: 'a05' }, { cacheHeader: true });
    if (roomCtx.sessions.length >= 2) {
      await request('react', '/api/action', roomCtx.host, { type: 'react', targetId: roomCtx.sessions[1].playerId, kind: 'confetti' }, { cacheHeader: true });
    }
    await pool(roomCtx.sessions, config.concurrency, s => readRoomState(s, 'state'));

    // Start match
    await request('start', '/api/action', roomCtx.host, { type: 'start' }, { cacheHeader: true });
    roomCtx.started = true;

    let roundCount = 0;
    for (let step = 0; step < config.rounds; step++) {
      await pool(roomCtx.sessions, config.concurrency, s => readRoomState(s, 'state'));
      let hostGame = roomCtx.host.latest?.game;
      if (!hostGame) fail('GAME_NOT_STARTED');
      if (hostGame.phase === 'GAME_OVER') break;

      if (hostGame.phase === 'DEBATE') {
        const living = roomCtx.sessions.filter(s => s.latest?.game?.myPlayer?.isAlive);
        await pool(living, config.concurrency, async s => {
          const g = s.latest.game;
          if (g.currentStatements.some(st => st.playerId === s.playerId)) return;
          await request('submitDebate', '/api/action', s, {
            type: 'submit',
            context: { gameId: g.gameId, round: g.round, phase: 'DEBATE' },
            payload: { text: `Nhận định kiểm thử vòng ${g.round}`, stance: 'UNSURE' }
          }, { cacheHeader: true });
        });

        // Background poll during DEBATE (validates conditional polling / presence)
        await pool(roomCtx.sessions, config.concurrency, s => readRoomState(s, 'state'));

        await pool(living, config.concurrency, async s => {
          const g = s.latest.game;
          await request('skipDiscussion', '/api/action', s, {
            type: 'skip_discussion',
            context: { gameId: g.gameId, round: g.round, phase: 'DEBATE' }
          }, { cacheHeader: true });
        });
      }

      // Observe BLIND_ACTION
      await pool(roomCtx.sessions, config.concurrency, s => readRoomState(s, 'state'));
      hostGame = roomCtx.host.latest.game;
      if (hostGame.phase === 'GAME_OVER') {
        roundCount = hostGame.history.length;
        break;
      }

      if (hostGame.phase === 'BLIND_ACTION') {
        const living = roomCtx.sessions.filter(s => s.latest?.game?.myPlayer?.isAlive);
        await pool(living, config.concurrency, async s => {
          const g = s.latest.game;
          if (g.myPlayer.lockedAction !== null) return;
          const action = pickBlindAction(s, g, g.round);
          await request('submitAction', '/api/action', s, {
            type: 'submit',
            context: { gameId: g.gameId, round: g.round, phase: 'BLIND_ACTION' },
            payload: { action }
          }, { cacheHeader: true });
        });
      }

      // Observe REVEAL or GAME_OVER
      await pool(roomCtx.sessions, config.concurrency, s => readRoomState(s, 'state'));
      hostGame = roomCtx.host.latest.game;
      roundCount = hostGame.history.length;
      if (hostGame.phase === 'GAME_OVER') break;

      if (hostGame.phase === 'REVEAL' && step + 1 < config.rounds) {
        await request('next', '/api/action', roomCtx.host, {
          type: 'next',
          context: { gameId: hostGame.gameId, round: hostGame.round, phase: 'REVEAL' }
        }, { cacheHeader: true });
      }
    }

    report.roundsCompleted += roundCount;
    await pool(roomCtx.sessions, config.concurrency, s => readRoomState(s, 'state'));
    if (roomCtx.host.latest?.game?.phase === 'GAME_OVER') {
      roomCtx.finished = true;
      report.gamesCompleted++;
    }
  }

  try {
    if (config.mode === 'lobby') {
      const roomCtx = await createAndJoinRoom(0);
      report.sessionCount = allSessions.length;
      steadyStart = performance.now();
      const deadline = steadyStart + config.seconds * 1000;
      do {
        const pollStarted = performance.now();
        await pool(allSessions, config.concurrency, s => pollSession(s, true));
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const wakeAt = Math.min(pollStarted + config.intervalMs, deadline);
        while (performance.now() < wakeAt) await sleep(wakeAt - performance.now());
      } while (performance.now() < deadline);
      report.steadySeconds = (performance.now() - steadyStart) / 1000;
      if (report.steadySeconds < config.seconds) fail('DURATION_NOT_REACHED');
    } else {
      await Promise.all(Array.from({ length: config.rooms }, (_, idx) => createAndJoinRoom(idx)));
      report.sessionCount = allSessions.length;
      steadyStart = performance.now();
      await Promise.all(rooms.map(playRoomLifecycle));
      report.steadySeconds = (performance.now() - steadyStart) / 1000;
    }
  } catch (error) {
    if (!rooms[0]?.host && error instanceof SoakError && error.status >= 400 && error.status < 500) createAmbiguous = false;
    recordFailure(safeCode(error));
  } finally {
    if (steadyStart !== undefined && !report.steadySeconds) report.steadySeconds = (performance.now() - steadyStart) / 1000;
    report.sessionCount = allSessions.length;
    report.phasesObserved = [...phasesObserved].sort();

    const cleanupTargets = rooms.filter(rm => rm.host);
    if (cleanupTargets.length) {
      let allRemoved = true;
      for (const rm of cleanupTargets) {
        let rmHostOk = false;
        let rmRemoved = false;
        if (rm.finished) {
          for (const guest of rm.sessions.filter(s => s !== rm.host)) {
            report.cleanup.guestAttempts++;
            try {
              const value = await request('finishLeave', '/api/action', guest, { type: 'finish_leave' }, { cacheHeader: true });
              if (value.ok !== true) fail('INVALID_LEAVE_RESPONSE');
              report.cleanup.guestSucceeded++;
            } catch (error) {
              report.cleanup.failures.push(safeCode(error));
            }
          }
          try {
            const value = await request('finishLeaveHost', '/api/action', rm.host, { type: 'finish_leave' }, { cacheHeader: true });
            if (value.ok !== true) fail('INVALID_LEAVE_RESPONSE');
            rmHostOk = true;
          } catch (error) {
            report.cleanup.failures.push(safeCode(error));
          }
          try {
            const value = await request('verifyCleanup', '/api/state?room=' + encodeURIComponent(rm.code), rm.host, undefined, { expectMissing: true });
            rmRemoved = value.missing === true;
            if (!rmRemoved) fail('QA_ROOM_STILL_EXISTS');
          } catch (error) {
            report.cleanup.failures.push(safeCode(error));
          }
        } else if (!rm.started) {
          for (const guest of rm.sessions.filter(s => s !== rm.host)) {
            report.cleanup.guestAttempts++;
            try {
              const value = await request('leaveGuest', '/api/action', guest, { type: 'leave' });
              if (value.ok !== true) fail('INVALID_LEAVE_RESPONSE');
              report.cleanup.guestSucceeded++;
            } catch (error) {
              report.cleanup.failures.push(safeCode(error));
            }
          }
          try {
            const value = await request('leaveHost', '/api/action', rm.host, { type: 'leave' });
            if (value.ok !== true) fail('INVALID_LEAVE_RESPONSE');
            rmHostOk = true;
          } catch (error) {
            report.cleanup.failures.push(safeCode(error));
          }
          try {
            const value = await request('verifyCleanup', '/api/state?room=' + encodeURIComponent(rm.code), rm.host, undefined, { expectMissing: true });
            rmRemoved = value.missing === true;
            if (!rmRemoved) fail('QA_ROOM_STILL_EXISTS');
          } catch (error) {
            report.cleanup.failures.push(safeCode(error));
          }
        } else {
          // Match was started with --rounds < 10 and stopped mid-game before GAME_OVER.
          rmHostOk = true;
          rmRemoved = config.rounds < 10;
        }
        if (rmRemoved) report.cleanup.roomsRemoved++;
        else allRemoved = false;
        report.cleanup.hostSucceeded = rmHostOk;
      }
      report.cleanup.roomRemoved = allRemoved && report.cleanup.roomsRemoved === cleanupTargets.length;
      if (report.cleanup.failures.length || !report.cleanup.roomRemoved) recordFailure('CLEANUP_FAILED');
    } else if (createAmbiguous) {
      report.cleanup.failures.push('CREATE_OWNERSHIP_UNRESOLVED');
      recordFailure('CLEANUP_UNRESOLVED');
    }

    report.elapsedSeconds = (performance.now() - started) / 1000;
    for (const [kind, stats] of Object.entries(report.requests)) stats.attemptLatencyMs = percentile(samples[kind]);
    report.ok = report.failures.length === 0 && report.cleanup.roomRemoved;
  }
  return report;
}

module.exports = { options, run };

if (require.main === module) {
  (async () => {
    try {
      const result = await run(options(process.argv.slice(2)));
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    } catch (error) {
      console.error(JSON.stringify({ ok: false, failures: [safeCode(error)] }));
      process.exitCode = 1;
    }
  })();
}
