'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const playwrightPath = process.env.PLAYWRIGHT_MODULE_PATH;
const { server, manager } = require('../server/server.cjs');

let base;
test.before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

test('multi-browser gameplay flow passes cleanly in Chromium, WebKit (Safari), and Firefox', { skip: !playwrightPath, timeout: 120000 }, async () => {
  const pw = require(playwrightPath);
  const engines = [
    ['chromium', pw.chromium, { channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true }],
    ['webkit', pw.webkit, { headless: true }],
    ['firefox', pw.firefox, { headless: true }]
  ];

  for (const [label, launcher, launchOpts] of engines) {
    let browser;
    try {
      browser = await launcher.launch(launchOpts);
      const { room, player } = manager.create('Host-' + label);
      const { player: p2 } = manager.join(room.code, 'PeerA');
      const { player: p3 } = manager.join(room.code, 'PeerB');
      for (const peer of room.players) manager.connected(room, peer);

      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));

      await page.addInitScript(s => {
        sessionStorage.setItem('green-impact-multiplayer-session', JSON.stringify(s));
      }, { roomCode: room.code, playerId: player.id, token: player.secret });

      await page.goto(base);
      await page.locator('#rules-open').waitFor();
      await page.locator('#rules-open').click();
      await page.locator('#rules-close').click();

      await page.locator('#start').click();
      await page.locator('#statement-text').waitFor();
      await page.locator('#statement-text').fill('Du an can duoc kiem chung nguon goc phat thai ro rang.');
      await page.locator('#statement button[type=submit]').click();
      await page.locator('.gi-action-panel .note').waitFor();

      for (const peer of [p2, p3]) manager.skipDiscussion(room, peer);
      await page.locator('#skip-discussion').click();
      await page.locator('#action-form').waitFor();

      await page.locator('#invest').check();
      await Promise.all([
        page.waitForResponse(r => r.url().endsWith('/api/action') && r.status() === 200),
        page.locator('#lock-action').click()
      ]);
      for (const peer of [p2, p3]) manager.submit(room, peer, { action: { invest: true, bankAction: { type: 'NONE' } } });

      await page.locator('#next').waitFor({ timeout: 25000 });
      assert.deepEqual(errors, [], label + ' must have zero uncaught page errors');
      await context.close();
    } finally {
      await browser?.close();
    }
  }
});

test('legacy Safari/iOS and Android WebView API fallbacks work without modern Web APIs', { skip: !playwrightPath, timeout: 60000 }, async () => {
  const { chromium } = require(playwrightPath);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    await page.addInitScript(() => {
      // Simulate old Safari / Android WebView missing modern APIs & throwing sessionStorage
      try { delete AbortSignal.timeout; } catch {}
      try { delete AbortSignal.any; } catch {}
      try { Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true }); } catch {}
      try { delete Array.prototype.at; } catch {}
      try { delete Array.prototype.findLast; } catch {}
      try { delete HTMLDialogElement.prototype.showModal; } catch {}
      try { delete HTMLDialogElement.prototype.close; } catch {}
      try { delete window.ResizeObserver; } catch {}
      try { delete window.IntersectionObserver; } catch {}
      try { delete Animation.prototype.finished; } catch {}
      try { delete MediaQueryList.prototype.addEventListener; } catch {}
      try { Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }); } catch {}
      try { Object.defineProperty(Response.prototype, 'body', { get() { return null; }, configurable: true }); } catch {}
      try {
        const err = new DOMException('Blocked', 'SecurityError');
        Object.defineProperty(window, 'sessionStorage', {
          get() { throw err; },
          configurable: true
        });
      } catch {}
      document.execCommand = cmd => cmd === 'copy';
    });

    await page.goto(base);
    await page.locator('#create-name').waitFor();
    await page.locator('#create-name').fill('LegacyUser');
    await page.locator('#form-create button[type=submit]').click();
    await page.locator('#copy').waitFor({ timeout: 10000 });
    await page.waitForFunction(() => document.getElementById('connection').textContent.includes('Trực tuyến'));

    // Copy fallback + Rules dialog fallback + Tutorial dialog fallback
    await page.locator('#copy').click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('Đã sao chép'));
    await page.locator('#rules-open').click();
    assert.equal(await page.locator('#rules-dialog').evaluate(el => el.classList.contains('gi-dialog-fallback-open')), true);
    await page.locator('#rules-close').click();
    assert.equal(await page.locator('#rules-dialog').evaluate(el => el.hasAttribute('open')), false);

    // Ending page fallback without IntersectionObserver
    await page.goto(base + '/ending.html?ending=good&project=PROJ_01');
    await page.locator('.gi-ending-screen.ending-entered').waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('reconnect preserves drafts/selections, handles removed targets, and distinguishes accepted commands from sync errors', { skip: !playwrightPath, timeout: 60000 }, async () => {
  const { chromium } = require(playwrightPath);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const { room, player } = manager.create('DraftHost');
    const { player: p2 } = manager.join(room.code, 'PeerTwo');
    const { player: p3 } = manager.join(room.code, 'PeerThree');
    const { player: p4 } = manager.join(room.code, 'PeerFour');
    const { player: p5 } = manager.join(room.code, 'PeerFive');
    for (const peer of room.players) manager.connected(room, peer);
    manager.start(room, player);

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));

    await page.addInitScript(s => {
      sessionStorage.setItem('green-impact-multiplayer-session', JSON.stringify(s));
    }, { roomCode: room.code, playerId: player.id, token: player.secret });

    await page.goto(base);
    await page.locator('#statement-text').waitFor();
    await page.locator('#stance').selectOption('OPPOSE');
    await page.locator('#statement-text').fill('Ban nhap quan trong khong duoc mat khi rot mang.');

    // Offline -> Online reconnect keeps statement draft
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await page.waitForFunction(() => document.getElementById('connection').textContent.includes('Mất kết nối'));
    assert.equal(await page.locator('#statement-text').inputValue(), 'Ban nhap quan trong khong duoc mat khi rot mang.');

    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.waitForFunction(() => document.getElementById('connection').textContent.includes('Trực tuyến'));
    assert.equal(await page.locator('#statement-text').inputValue(), 'Ban nhap quan trong khong duoc mat khi rot mang.');
    assert.equal(await page.locator('#stance').inputValue(), 'OPPOSE');

    // Test 400 explicit rejection keeps draft intact
    let rejectOnce = true;
    await page.route('**/api/action', route => {
      if (rejectOnce) {
        rejectOnce = false;
        return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'INVALID_STATEMENT', message: 'Ý kiến bị từ chối thử nghiệm.' }) });
      }
      return route.continue();
    });
    await page.locator('#statement button[type=submit]').click();
    await page.waitForFunction(() => document.getElementById('toast').textContent.includes('Ý kiến bị từ chối thử nghiệm'));
    assert.equal(await page.locator('#statement-text').inputValue(), 'Ban nhap quan trong khong duoc mat khi rot mang.');

    // Test server-accepted (200 OK) followed by /api/state 503 sync failure
    let failStateCount = 2;
    await page.route('**/api/state*', route => {
      if (failStateCount > 0) {
        failStateCount--;
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'SYNC_TEMP_FAIL', message: 'Tam mat dong bo' }) });
      }
      return route.continue();
    });
    await page.locator('#statement button[type=submit]').click();
    await page.waitForFunction(() =>
      document.getElementById('toast').dataset.kind === 'info' &&
      document.getElementById('toast').textContent.includes('Máy chủ đã chấp nhận lệnh')
    );
    await page.locator('.gi-action-panel .note').waitFor({ timeout: 10000 });
    await page.unroute('**/api/action');
    await page.unroute('**/api/state*');

    // Advance to BLIND_ACTION and verify actionDraft preservation + removed target fallback
    for (const peer of [p2, p3, p4, p5]) manager.skipDiscussion(room, peer);
    await page.locator('#skip-discussion').click();
    await page.locator('#action-form').waitFor();
    const kickTarget = room.state.players.find(p => p.id !== player.id && room.state.players.filter(x => x.role === p.role).length >= 2);
    assert.ok(kickTarget, 'found removable non-host player without ending match');
    await page.locator('#invest').check();
    await page.locator('#bank').selectOption('EXPEL');
    await page.locator('#target').selectOption(kickTarget.id);
    await page.locator('#amount').selectOption('2');

    // Remove kickTarget while player has them drafted -> form re-renders without kickTarget, draft falls back safely
    manager.kick(room, player, kickTarget.id);
    await page.waitForFunction(targetId => {
      const sel = document.getElementById('target');
      return sel && !Array.from(sel.options).some(o => o.value === targetId);
    }, kickTarget.id);
    assert.equal(await page.locator('#invest').isChecked(), true);
    assert.equal(await page.locator('#bank').inputValue(), 'EXPEL');
    assert.equal(await page.locator('#target').inputValue(), '');
    assert.equal(await page.locator('#lock-action').isDisabled(), true);
    assert.equal(await page.locator('#amount').inputValue(), '2');

    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
  }
});

test('weak-network mode optimizes media loading and recovers images/videos when online returns', { skip: !playwrightPath, timeout: 60000 }, async () => {
  const { chromium } = require(playwrightPath);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    const hdRequests = [];
    page.on('request', req => {
      const u = new URL(req.url()).pathname;
      if (u.includes('/cards-hd-webp/PROJ_11') || u.includes('/cards-hd-webp/PROJ_25')) hdRequests.push(u);
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'connection', {
        value: { saveData: true, effectiveType: '2g', downlink: 0.3 },
        configurable: true
      });
    });

    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.locator('.welcome-card-left img').waitFor();
    assert.equal(await page.locator('.welcome-card-left source').count(), 0, 'constrained mode strips side-card heavy WebP source');
    assert.equal(await page.locator('.welcome-card-right source').count(), 0, 'constrained mode strips side-card heavy WebP source');
    await page.waitForFunction(() => [...document.querySelectorAll('.welcome-card-left img,.welcome-card-right img')]
      .every(img => img.complete && img.naturalWidth > 0 && img.currentSrc.endsWith('.png')));
    assert.deepEqual(hdRequests, [], 'no speculative HD side-card request may precede the PNG');
    assert.equal(await page.locator('.welcome-card-left').getAttribute('data-card-id'), 'PROJ_11');
    assert.equal(await page.locator('.welcome-card-right').getAttribute('data-card-id'), 'PROJ_25');

    // Fast desktop network loads WebP for side cards without double-downloading PNG
    const desktopContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const desktopPage = await desktopContext.newPage();
    const pngSideRequests = [];
    desktopPage.on('request', req => {
      const u = new URL(req.url()).pathname;
      if (u === '/cards/PROJ_11.png' || u === '/cards/PROJ_25.png') pngSideRequests.push(u);
    });
    await desktopPage.goto(base, { waitUntil: 'load' });
    await desktopPage.waitForFunction(() =>
      document.querySelector('.welcome-card-left img')?.currentSrc.endsWith('/cards-hd-webp/PROJ_11.webp')
      && document.querySelector('.welcome-card-right img')?.currentSrc.endsWith('/cards-hd-webp/PROJ_25.webp')
      && document.querySelector('.welcome-card-left img').naturalWidth > 0
      && document.querySelector('.welcome-card-right img').naturalWidth > 0
    );
    assert.deepEqual(pngSideRequests, [], 'fast network must not double-download side-card PNG before WebP');
    await desktopContext.close();

    // Constrained ending sets preload="none"
    await page.goto(base + '/ending.html?ending=good&project=PROJ_01');
    assert.equal(await page.locator('#ending-video').getAttribute('preload'), 'none');

    // Avatar WebP -> PNG fallback
    const { room, player } = manager.create('MediaHost');
    manager.join(room.code, 'MediaPeer');
    manager.setAvatar(room, player, 'a02');
    for (const p of room.players) manager.connected(room, p);

    const page2 = await context.newPage();
    await page2.route('**/social/avatars/a02.webp', route => route.fulfill({ status: 404, body: '' }));
    await page2.addInitScript(s => {
      sessionStorage.setItem('green-impact-multiplayer-session', JSON.stringify(s));
    }, { roomCode: room.code, playerId: player.id, token: player.secret });
    await page2.goto(base);
    await page2.waitForFunction(() => {
      const img = document.querySelector('.lobby-members picture.avatar-artwork img');
      return img && img.complete && img.naturalWidth > 0 && img.currentSrc.endsWith('/social/avatars/a02.png');
    });

    await context.close();
  } finally {
    await browser.close();
  }
});

test('lazy-loaded CSS/JS failures degrade safely and recover when online returns', { skip: !playwrightPath, timeout: 60000 }, async () => {
  const { chromium } = require(playwrightPath);
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    let failLazy = true;
    const requestedAfterRecovery = new Set();
    await context.route(/\/(?:ending-ui\.js|lobby-social\.js|card-ui\.js|ending\.css|action-fx\.css)$/, route => {
      const u = new URL(route.request().url()).pathname;
      if (failLazy) return route.fulfill({ status: 500, body: '' });
      requestedAfterRecovery.add(u);
      return route.continue();
    });

    // 1. Homepage: card-ui.js 500 still populates side-card fallback PNGs cleanly
    const homePage = await context.newPage();
    const homeErrors = [];
    homePage.on('pageerror', e => homeErrors.push(e.message));
    await homePage.goto(base, { waitUntil: 'load' });
    await homePage.waitForFunction(() =>
      [...document.querySelectorAll('.welcome-card-left img, .welcome-card-right img')]
        .every(img => img.complete && img.naturalWidth > 0 && /\/cards\/PROJ_(?:11|25)\.png$/.test(img.currentSrc))
    );
    assert.deepEqual(homeErrors, [], 'homepage side-card fallback must produce zero pageerrors');
    await homePage.close();

    // 2. Lobby: lobby-social.js 500 renders player avatar initial fallback with zero crash
    const { room, player } = manager.create('LazyHost');
    manager.setAvatar(room, player, 'a02');
    manager.connected(room, player);
    const lobbyPage = await context.newPage();
    const lobbyErrors = [];
    lobbyPage.on('pageerror', e => lobbyErrors.push(e.message));
    await lobbyPage.addInitScript(s => {
      sessionStorage.setItem('green-impact-multiplayer-session', JSON.stringify(s));
    }, { roomCode: room.code, playerId: player.id, token: player.secret });
    await lobbyPage.goto(base, { waitUntil: 'load' });
    await lobbyPage.locator('.lobby-members .person .avatar-artwork').waitFor();
    assert.deepEqual(lobbyErrors, [], 'lobby must render cleanly when lobby-social.js fails to load');
    await lobbyPage.close();

    // 3. Cached archive GAME_OVER: ending-ui.js 500 renders .gi-ending-fallback and upgrades on online recovery
    const endingPage = await context.newPage();
    const endingErrors = [];
    endingPage.on('pageerror', e => endingErrors.push(e.message));
    const pid = '11111111-1111-4111-8111-111111111111';
    const archiveView = {
      room: { code: 'RCVY99', hostId: pid, revision: 12, players: [{ id: pid, name: 'Archive QA', removed: false }], reactions: [] },
      game: {
        gameId: '22222222-2222-4222-8222-222222222222',
        phase: 'GAME_OVER',
        round: 10,
        roundLimit: 10,
        players: [{ id: pid, role: 'PROTECTOR', isAlive: true, eliminatedReason: null, eliminatedByPlayerIds: [] }],
        history: [],
        outcome: { winner: 'PROTECTOR', reason: 'TEN_ROUNDS' },
        approvedProtectorCount: 6,
        approvedSaboteurCount: 2,
        myPlayer: { id: pid }
      },
      resultExpiresAt: Date.now() + 60000,
      deadline: null,
      transport: 'archive'
    };
    await endingPage.addInitScript(({ s, cached }) => {
      sessionStorage.setItem('green-impact-multiplayer-session', JSON.stringify(s));
      sessionStorage.setItem('green-impact-finished-game', JSON.stringify(cached));
    }, {
      s: { roomCode: 'RCVY99', playerId: pid, token: 'a'.repeat(64) },
      cached: { roomCode: 'RCVY99', playerId: pid, view: archiveView }
    });
    await endingPage.goto(base, { waitUntil: 'load' });
    await endingPage.locator('.gi-ending-fallback #ending-title').waitFor();
    await endingPage.locator('.gi-ending-fallback #home').waitFor();
    assert.deepEqual(endingErrors, [], 'archive GAME_OVER fallback must not crash without ending-ui.js');

    // Network recovers -> online event reloads failed CSS/JS and upgrades ending screen
    failLazy = false;
    await endingPage.evaluate(() => window.dispatchEvent(new Event('online')));
    await endingPage.locator('.gi-ending-screen').waitFor();
    assert.deepEqual(endingErrors, [], 'online recovery must upgrade ending screen without pageerrors');
    for (const asset of ['/ending.css', '/action-fx.css', '/ending-ui.js', '/lobby-social.js', '/card-ui.js']) {
      assert.ok(requestedAfterRecovery.has(asset), asset + ' must be retried on online recovery');
    }

    await context.close();
  } finally {
    await browser.close();
  }
});
