'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const sqlPath = process.env.PGLITE_MODULE_PATH;
const browserPath = process.env.PLAYWRIGHT_MODULE_PATH;
const root = path.resolve(process.env.RECOVERY_SOURCE || path.join(__dirname, '..'));
const recoveryMigration = '20261209_result_recovery.sql';
const candidate = fs.existsSync(path.join(root, 'supabase/migrations', recoveryMigration));
const browserTest = { skip: !sqlPath || !browserPath };
const { createServerlessHandler } = require(path.join(root, 'server/serverless-game.cjs'));
const { SupabaseRoomStore } = require(path.join(root, 'server/supabase-room-store.cjs'));
const mime = { '.css': 'text/css', '.js': 'application/javascript', '.html': 'text/html' };
const sessionKey = 'green-impact-multiplayer-session';
const cacheKey = 'green-impact-finished-game';

async function fixture(t, { pollMigration = false } = {}) {
  const { PGlite } = require(sqlPath);
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('create role anon; create role authenticated; create role service_role');
  const migrations = fs.readdirSync(path.join(root, 'supabase/migrations')).sort();
  for (const name of migrations) {
    if (!pollMigration && ['20261106_poll_read_efficiency.sql', '20261208_backend_perf_and_reliability.sql'].includes(name)) continue;
    await db.exec(fs.readFileSync(path.join(root, 'supabase/migrations', name), 'utf8'));
  }
  if (candidate) {
    const settings = await db.query('select enabled from green_trap_trial.result_recovery_settings');
    assert.equal(settings.rows[0].enabled, false);
    await db.exec('update green_trap_trial.result_recovery_settings set enabled = true');
    await db.exec(fs.readFileSync(path.join(root, 'supabase/migrations', recoveryMigration), 'utf8'));
    const afterReapply = await db.query('select enabled from green_trap_trial.result_recovery_settings');
    assert.equal(afterReapply.rows[0].enabled, true, 're-applying result recovery migration must be idempotent');
  }
  const calls = [];
  const rpc = async (url, options) => {
    assert.equal(new URL(url).origin, 'https://local-fixture.invalid');
    const name = new URL(url).pathname.split('/').at(-1);
    assert.match(name, /^game_trial_[a-z_]+$/);
    calls.push(name);
    const values = Object.values(JSON.parse(options.body));
    const parameters = values.map((_, i) => '$' + (i + 1)).join(', ');
    try {
      const { rows } = await db.query('select public.' + name + '(' + parameters + ') as value', values);
      return Response.json(rows[0].value);
    } catch (error) {
      if (error.code === '42883') return Response.json({ code: 'PGRST202' }, { status: 404 });
      throw error;
    }
  };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://local').pathname;
    if (pathname.startsWith('/api/')) {
      const store = new SupabaseRoomStore({ url: 'https://local-fixture.invalid', key: 'fixture', fetch: rpc });
      return createServerlessHandler({ store })(req, res);
    }
    const base = path.join(root, '.web-dist');
    const file = path.resolve(base, '.' + (pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function request(route, session, body) {
    const headers = { 'x-game-result-cache': '1' };
    if (session) Object.assign(headers, {
      Authorization: 'Bearer ' + session.token, 'x-room-code': session.roomCode,
    });
    if (body) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin });
    const response = await fetch(origin + '/api/' + route, {
      method: body ? 'POST' : 'GET', headers,
      body: body ? JSON.stringify({ requestId: randomUUID(), ...body }) : undefined,
    });
    return { status: response.status, cache: response.headers.get('cache-control'), value: await response.json() };
  }
  async function ok(route, session, body) {
    const response = await request(route, session, body);
    assert.equal(response.status, 200, route + ': ' + JSON.stringify(response.value.error));
    return response.value;
  }
  return { db, origin, request, ok, calls };
}

async function play(f) {
  const host = await f.ok('create', null, { name: 'Chủ phòng QA' });
  const guests = [];
  for (const name of ['Mất mạng QA', 'Có mạng QA', 'Đã thu hồi QA']) {
    guests.push(await f.ok('join', null, { roomCode: host.roomCode, name }));
  }
  await f.ok('action', host, { type: 'start' });
  return { host, guests, first: await f.ok('state', host) };
}

async function sessionPage(browser, origin, session) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.addInitScript(({ key, settings }) => {
    if (!sessionStorage.getItem(key) && !sessionStorage.getItem('qa-session-seeded')) {
      sessionStorage.setItem(key, JSON.stringify(settings));
      sessionStorage.setItem('qa-session-seeded', '1');
    }
  }, { key: sessionKey, settings: session });
  await page.goto(origin);
  return { context, page };
}

test('client offline before GAME_OVER recovers even after the two-minute room record expires', browserTest, async t => {
  const f = await fixture(t);
  const { host, guests, first } = await play(f);
  const states = await Promise.all(guests.map(p => f.ok('state', p)));
  const kickedIndex = states.findIndex(s => s.game.myPlayer.role === 'PROTECTOR');
  const [kicked] = guests.splice(kickedIndex, 1);
  const [offline, connected] = guests;
  await f.ok('action', host, { type: 'kick', targetId: kicked.playerId });
  assert.equal((await f.ok('state', host)).game.phase, 'DEBATE');

  const { chromium } = require(browserPath);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const lost = await sessionPage(browser, f.origin, offline);
  await lost.page.locator('.gi-game-grid').waitFor();
  await lost.context.setOffline(true);
  assert.equal(await lost.page.evaluate(key => sessionStorage.getItem(key), cacheKey), null);

  for (let i = 1; i < 10; i++) await f.ok('create', null, { name: 'Quota QA ' + i });
  assert.equal((await f.request('create', null, { name: 'Trước kết thúc' })).status, 429);
  // Advance only the game's clock in the local fixture. Real catch-up completes the match.
  await f.db.query(`update green_trap_trial.rooms set payload=jsonb_set(payload,'{rooms,0,deadline}',
    to_jsonb((extract(epoch from clock_timestamp())*1000)::bigint-35*60000)) where code=$1`, [host.roomCode]);
  const ending = await f.ok('state', connected);
  assert.equal(ending.game.phase, 'GAME_OVER');
  assert.equal(ending.game.gameId, first.game.gameId);
  assert.equal((await f.request('create', null, { name: 'Sau kết thúc' })).status, 200);
  const row = async () => (await f.db.query(
    'select expires_at, payload from green_trap_trial.rooms where code=$1', [host.roomCode],
  )).rows[0];
  const terminal = await row();
  assert.equal(terminal.payload.completionProtocol, 1);
  assert.ok(new Date(terminal.expires_at).getTime() - Date.now() <= 120_000);
  assert.ok(new Date(terminal.expires_at).getTime() - Date.now() > 100_000);
  assert.equal((await f.request('state', kicked)).status, 401);

  const control = await sessionPage(browser, f.origin, connected);
  await control.page.locator('.gi-ending-screen').waitFor();
  assert.ok(await control.page.evaluate(key => sessionStorage.getItem(key), cacheKey));
  await f.db.query(`update green_trap_trial.rooms set expires_at=clock_timestamp()-interval '1 second'
    where code=$1`, [host.roomCode]);
  assert.equal((await f.request('state', offline)).status, 404);
  await control.page.reload();
  await control.page.locator('.gi-ending-screen').waitFor();
  assert.equal(await lost.page.evaluate(key => sessionStorage.getItem(key), cacheKey), null);
  await lost.context.setOffline(false);
  await lost.page.locator('.gi-ending-screen, #return-home').first().waitFor();
  assert.equal(await lost.page.locator('.gi-ending-screen').count(), 1,
    'late return must render ending instead of the expired-room screen');
  assert.equal(await lost.page.locator('.gi-ending-screen').getAttribute('data-ending'),
    await control.page.locator('.gi-ending-screen').getAttribute('data-ending'));
  const observed = await lost.page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), cacheKey);
  assert.equal(observed.view.game.gameId, first.game.gameId);
  assert.equal(observed.view.game.myPlayer.id, offline.playerId);
  await lost.page.reload();
  await lost.page.locator('.gi-ending-screen').waitFor();
  assert.ok(candidate, 'a matching local candidate migration must be loaded');
});

test('an ordinary unchanged poll makes four RPC calls with legacy fallback versus one with the migration', { skip: !sqlPath }, async t => {
  for (const pollMigration of [false, true]) {
    const f = await fixture(t, { pollMigration });
    const host = await f.ok('create', null, { name: 'Đếm RPC' });
    f.calls.length = 0;
    await f.ok('state', host);
    assert.deepEqual(f.calls, pollMigration ? ['game_trial_read_limited'] :
      ['game_trial_read_limited', 'game_trial_limit', 'game_trial_limit', 'game_trial_read']);
  }
});

test('browser sends a session ETag, advances the clock on 304 and receives a due phase as 200', browserTest, async t => {
  const f = await fixture(t, { pollMigration: true });
  const { host } = await play(f);
  const { chromium } = require(browserPath);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const { page } = await sessionPage(browser, f.origin, host);
  const isState = r => new URL(r.url()).pathname === '/api/state';
  await page.locator('#phase-progress').waitFor();
  const remaining = await page.locator('#phase-progress').evaluate(el => el.value);
  const unchanged = await page.waitForResponse(r => isState(r) && r.status() === 304);
  assert.ok(unchanged.request().headers()['if-none-match']);
  assert.ok(Number(unchanged.headers()['x-server-time']) > 0);
  await page.waitForFunction(v => document.getElementById('phase-progress').value < v, remaining);
  assert.equal(await page.locator('#connection').textContent(), '● Trực tuyến');
  const due = page.waitForResponse(r => isState(r) && r.status() === 200);
  await f.db.query(`update green_trap_trial.rooms set payload=jsonb_set(payload,'{rooms,0,deadline}',
    to_jsonb((extract(epoch from clock_timestamp())*1000)::bigint-1000)) where code=$1`, [host.roomCode]);
  assert.equal((await (await due).json()).game.phase, 'BLIND_ACTION');
  await page.locator('#lock-action').waitFor();
  assert.ok(f.calls.includes('game_trial_read_if_changed'));
});

test('browser keeps monotonic clock on Vercel-style 304 without X-Server-Time across reconnect, background tab, and phase transition', browserTest, async t => {
  const f = await fixture(t, { pollMigration: true });
  const { host } = await play(f);
  const { chromium } = require(browserPath);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));

  // Simulate Vercel Edge stripping custom X-Server-Time header on HTTP 304 responses.
  await page.route('**/api/state*', async route => {
    const res = await route.fetch();
    if (res.status() === 304) {
      const h = res.headers();
      return route.fulfill({
        status: 304,
        headers: {
          etag: h.etag || '',
          'cache-control': 'no-store',
          date: new Date().toUTCString(),
          vary: 'Accept-Encoding',
        },
        body: '',
      });
    }
    return route.fulfill({ response: res });
  });

  await page.addInitScript(({ key, settings }) => {
    if (!sessionStorage.getItem(key) && !sessionStorage.getItem('qa-session-seeded')) {
      sessionStorage.setItem(key, JSON.stringify(settings));
      sessionStorage.setItem('qa-session-seeded', '1');
    }
  }, { key: sessionKey, settings: host });
  await page.goto(f.origin);

  const isState = r => new URL(r.url()).pathname === '/api/state';
  await page.locator('#phase-progress').waitFor();
  const t0 = await page.locator('#phase-progress').evaluate(el => el.value);

  for (let i = 0; i < 2; i++) {
    const r304 = await page.waitForResponse(r => isState(r) && r.status() === 304);
    assert.ok(r304.request().headers()['if-none-match']);
    assert.equal(r304.headers()['x-server-time'], undefined);
  }
  const t1 = await page.locator('#phase-progress').evaluate(el => el.value);
  assert.ok(t1 < t0, `Expected monotonic drain (${t1} < ${t0})`);
  assert.equal(await page.locator('#connection').textContent(), '● Trực tuyến');
  assert.equal(await page.evaluate(() => document.body.dataset.connectionState), 'online');
  assert.equal(await page.locator('#toast.show').count(), 0);

  // Reconnect check: offline -> online preserves draft and recovers via 304 without X-Server-Time.
  const draft = 'Du thao giu nguyen qua reconnect va Vercel 304';
  await page.locator('#statement-text').fill(draft);
  await context.setOffline(true);
  await page.waitForFunction(() => document.body.dataset.connectionState === 'offline');
  const reconnect304 = page.waitForResponse(r => isState(r) && r.status() === 304);
  await context.setOffline(false);
  assert.equal((await reconnect304).headers()['x-server-time'], undefined);
  // The online event restarts polling after the first recovery response.
  // Wait for the visible status too, not just the connection-state attribute.
  await page.waitForFunction(() => document.body.dataset.connectionState === 'online'
    && document.querySelector('#connection')?.textContent === '● Trực tuyến');
  assert.equal(await page.locator('#statement-text').inputValue(), draft);
  const t2 = await page.locator('#phase-progress').evaluate(el => el.value);
  assert.ok(t2 <= t1, `Expected monotonic clock across reconnect (${t2} <= ${t1})`);

  // Background tab check: hide tab 1.3s, restore foreground, verify foreground 304 stays online & accurate.
  const beforeHidden = await page.locator('#phase-progress').evaluate(el => el.value);
  await page.evaluate(() => {
    window.__qaHidden = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__qaHidden });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(1300);
  const fg304 = page.waitForResponse(r => isState(r) && r.status() === 304);
  await page.evaluate(() => {
    window.__qaHidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal((await fg304).headers()['x-server-time'], undefined);
  await page.waitForTimeout(100);
  const afterHidden = await page.locator('#phase-progress').evaluate(el => el.value);
  assert.ok(beforeHidden - afterHidden >= 0.8, `Expected >=0.8s drain while hidden (got ${beforeHidden - afterHidden})`);
  assert.equal(await page.locator('#connection').textContent(), '● Trực tuyến');

  // Phase transition check: due deadline delivers BLIND_ACTION 200 and syncs deadline cleanly.
  const due = page.waitForResponse(r => isState(r) && r.status() === 200);
  await f.db.query(`update green_trap_trial.rooms set payload=jsonb_set(payload,'{rooms,0,deadline}',
    to_jsonb((extract(epoch from clock_timestamp())*1000)::bigint-1000)) where code=$1`, [host.roomCode]);
  assert.equal((await (await due).json()).game.phase, 'BLIND_ACTION');
  await page.locator('#lock-action').waitFor();
  const blindProgress = await page.locator('#phase-progress').evaluate(el => el.value);
  assert.ok(blindProgress > 40 && blindProgress <= 60, `Expected synced BLIND_ACTION deadline, got ${blindProgress}`);
  assert.equal(await page.locator('#connection').textContent(), '● Trực tuyến');
  assert.deepEqual(pageErrors, []);
});

test('result preserves the winner, limits the projection and survives departure and code reuse', browserTest, async t => {
  const f = await fixture(t);
  const { host, guests, first } = await play(f);
  const sessions = [host, ...guests];
  const states = await Promise.all(sessions.map(p => f.ok('state', p)));
  const allies = sessions.filter((_, i) => states[i].game.myPlayer.role === first.game.myPlayer.role);
  const opponents = sessions.filter((_, i) => states[i].game.myPlayer.role !== first.game.myPlayer.role);
  const context = { gameId: first.game.gameId, phase: 'DEBATE', round: 1 };
  await f.ok('action', host, {
    type: 'submit', context, payload: { stance: 'UNSURE', text: 'Tuyên bố kiểm thử cần loại khỏi kho kết quả' },
  });
  const before = await f.request('result', host);
  assert.equal(before.status, 404);
  for (const opponent of opponents) await f.ok('action', host, { type: 'kick', targetId: opponent.playerId });
  const final = await f.ok('state', host);
  assert.equal(final.game.outcome.winner, first.game.myPlayer.role);
  const archive = await f.request('result', allies[0]);
  assert.equal(archive.status, 200);
  assert.equal(archive.cache, 'no-store');
  assert.deepEqual(archive.value.game.outcome, final.game.outcome);
  const { rows: grants } = await f.db.query('select token_hash, player_id from green_trap_trial.ended_game_players order by player_id');
  assert.deepEqual(grants.map(p => p.player_id).sort(), allies.map(p => p.playerId).sort());
  for (const row of grants) {
    assert.match(row.token_hash, /^[a-f0-9]{64}$/);
    assert.ok(!sessions.some(p => p.token === row.token_hash));
  }
  const json = JSON.stringify(archive.value);
  for (const forbidden of ['secret', 'coins', 'inspections', 'lockedAction', 'admissionSource',
    'statements', 'presence', 'token_hash', 'Tuyên bố kiểm thử']) assert.ok(!json.includes(forbidden), forbidden);
  for (const session of sessions) assert.ok(!json.includes(session.token));
  assert.match(archive.value.game.myPlayer.id, /^[a-f0-9-]+$/);
  assert.deepEqual(Object.keys(archive.value.game.myPlayer), ['id']);
  assert.equal((await f.request('result', opponents[0])).status, 404);
  assert.equal((await f.request('result', { ...host, token: '0'.repeat(64) })).status, 404);
  assert.equal((await f.request('result', { ...host, roomCode: 'ZZZZZZ' })).status, 404);
  assert.equal((await f.request('result')).status, 401);
  for (const role of ['anon', 'authenticated', 'service_role']) {
    const rights = await f.db.query(
      "select has_function_privilege($1,'public.game_trial_result(text,text,text)','EXECUTE') as run",
      [role],
    );
    assert.equal(rights.rows[0].run, role === 'service_role');
  }
  const { rows: tables } = await f.db.query(
    "select relrowsecurity from pg_class where oid in ('green_trap_trial.ended_game_players'::regclass,'green_trap_trial.ended_games'::regclass)",
  );
  assert.equal(tables.length, 2);
  assert.ok(tables.every(table => table.relrowsecurity));
  for (const player of allies) await f.ok('action', player, { type: 'finish_leave' });
  assert.equal((await f.request('state', host)).status, 404);
  assert.equal((await f.ok('result', host)).resultExpiresAt, archive.value.resultExpiresAt);

  const replacement = await f.ok('create', null, { name: 'Phòng mới cùng mã' });
  await f.db.query(`update green_trap_trial.rooms set code=$1,
    payload=jsonb_set(payload,'{rooms,0,code}',to_jsonb($1::text)) where code=$2`,
  [host.roomCode, replacement.roomCode]);
  assert.equal((await f.request('state', host)).status, 401);
  assert.equal((await f.request('result', { ...replacement, roomCode: host.roomCode })).status, 404);
  assert.equal((await f.ok('result', host)).game.gameId, first.game.gameId);

  const { chromium } = require(browserPath);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
  t.after(() => browser.close());
  const page = (await sessionPage(browser, f.origin, host)).page;
  const kind = final.game.outcome.winner === 'PROTECTOR' ? 'good' : 'bad';
  await page.locator('.gi-ending-screen[data-ending="' + kind + '"]').waitFor();
  assert.equal(await page.locator('#ending-video source').getAttribute('src'), '/endings/' + kind + '.mp4');
  assert.equal((await f.db.query('select count(*)::int as n from green_trap_trial.ended_games')).rows[0].n, 1);
  await f.db.exec("update green_trap_trial.ended_games set expires_at=clock_timestamp()-interval '1 second'");
  assert.equal((await f.request('result', host)).status, 404);
  await page.evaluate(key => {
    const cached = JSON.parse(sessionStorage.getItem(key));
    cached.view.resultExpiresAt = 1;
    sessionStorage.setItem(key, JSON.stringify(cached));
  }, cacheKey);
  await page.reload();
  await page.locator('#return-home').waitFor();
  assert.equal(await page.evaluate(key => sessionStorage.getItem(key), cacheKey), null);
  await f.db.exec('select green_trap_trial.purge_ended_games()');
  assert.equal((await f.db.query('select count(*)::int as n from green_trap_trial.ended_game_players')).rows[0].n, 0);
});

test('archive write failure rolls back the archive without retaining an active room or seat', { skip: !sqlPath }, async t => {
  const f = await fixture(t);
  const { host } = await play(f);
  for (let i = 1; i < 10; i++) await f.ok('create', null, { name: 'Phòng QA ' + i });
  await f.db.exec('alter table green_trap_trial.ended_game_players add check (false)');
  await f.db.query(`update green_trap_trial.rooms set payload=jsonb_set(payload,'{rooms,0,deadline}',
    to_jsonb((extract(epoch from clock_timestamp())*1000)::bigint-35*60000)) where code=$1`, [host.roomCode]);
  assert.equal((await f.ok('state', host)).game.phase, 'GAME_OVER');
  assert.equal((await f.request('create', null, { name: 'Phòng thay thế' })).status, 200);
  assert.equal((await f.request('result', host)).status, 404);
  assert.equal((await f.db.query('select count(*)::int as n from green_trap_trial.ended_games')).rows[0].n, 0);
});
