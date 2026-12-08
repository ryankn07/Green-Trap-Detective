'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

test('20261208 migration maintains admission metadata, monotonic presence touch, conditional read, conflict record and strict privileges', { skip: !process.env.PGLITE_MODULE_PATH }, async () => {
  const { PGlite } = require(process.env.PGLITE_MODULE_PATH);
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role;');
    const dir = path.join(__dirname, '../supabase/migrations');
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      await db.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
    }
    // Re-applying the new migration must be idempotent.
    await db.exec(fs.readFileSync(path.join(dir, '20261208_backend_perf_and_reliability.sql'), 'utf8'));

    const source = 'a'.repeat(64);
    const otherSource = 'b'.repeat(64);
    const scope = 'c'.repeat(64);
    const hash = 'd'.repeat(64);

    const commit = async (code, expectedVersion, payload, operation = 'write', requestId = null, src = source) => {
      return (await db.query(
        'select public.game_trial_commit($1,$2,$3,$4,$5,$6,$7,$8,$9) as result',
        [code, expectedVersion, payload, scope, requestId, requestId ? hash : null, requestId ? { ok: true } : null, src, operation]
      )).rows[0].result;
    };

    const roomPayload = (code, players, phase = null, presence = { p1: 1000 }, deadline = null) => ({
      version: 1,
      rooms: [{
        code,
        admissionSource: source,
        players,
        deadline,
        state: phase ? { phase } : null
      }],
      presence,
      completionProtocol: 1
    });

    // 1. Direct 4-column insert triggers metadata population
    const fourColPayload = roomPayload('AAAAAA', [{ id: 'p1', admissionSource: source }, { id: 'p2', admissionSource: otherSource, removed: true }]);
    await db.query("insert into green_trap_trial.rooms values ('AAAAAA', 1, $1, clock_timestamp() + interval '1 hour')", [fourColPayload]);
    const meta1 = (await db.query("select room_phase, admission_source, active_seat_count, source_seat_counts from green_trap_trial.rooms where code = 'AAAAAA'")).rows[0];
    assert.equal(meta1.room_phase, null);
    assert.equal(meta1.admission_source, source);
    assert.equal(meta1.active_seat_count, 1);
    assert.deepEqual(meta1.source_seat_counts, { [source]: 1 });

    // 2. Touch presence updates payload['presence'] monotonically without bumping version or recomputing metadata
    const touchOk = (await db.query("select public.game_trial_touch_presence('AAAAAA', 'p1', 5000) as r")).rows[0].r;
    assert.deepEqual(touchOk, { updated: true });
    const touchOlder = (await db.query("select public.game_trial_touch_presence('AAAAAA', 'p1', 3000) as r")).rows[0].r;
    assert.deepEqual(touchOlder, { updated: true });
    const touchRemoved = (await db.query("select public.game_trial_touch_presence('AAAAAA', 'p2', 6000) as r")).rows[0].r;
    assert.deepEqual(touchRemoved, { updated: false });
    const touchUnknown = (await db.query("select public.game_trial_touch_presence('AAAAAA', 'missing', 6000) as r")).rows[0].r;
    assert.deepEqual(touchUnknown, { updated: false });
    const rowAfterTouch = (await db.query("select version, payload->'presence' as presence from green_trap_trial.rooms where code = 'AAAAAA'")).rows[0];
    assert.equal(Number(rowAfterTouch.version), 1, 'touch_presence must not increment version');
    assert.equal(Number(rowAfterTouch.presence.p1), 5000, 'older touch timestamp must not regress newer one');

    // 3. Concurrent commit preserves higher presence timestamp from touch_presence while deleting removed keys
    const staleCommitPayload = roomPayload('AAAAAA', [
      { id: 'p1', admissionSource: source },
      { id: 'p3', admissionSource: otherSource }
    ], 'DEBATE', { p1: 2000, p3: 5100 }, Date.now() + 60000);
    // Simulate p2 removed -> omitted from presence
    const committed = await commit('AAAAAA', 1, staleCommitPayload, 'join', randomUUID(), otherSource);
    assert.ok(committed.receipt);
    const rowAfterCommit = (await db.query("select version, room_phase, active_seat_count, source_seat_counts, payload->'presence' as presence from green_trap_trial.rooms where code = 'AAAAAA'")).rows[0];
    assert.equal(Number(rowAfterCommit.version), 2);
    assert.equal(rowAfterCommit.room_phase, 'DEBATE');
    assert.equal(rowAfterCommit.active_seat_count, 2);
    assert.deepEqual(rowAfterCommit.source_seat_counts, { [source]: 1, [otherSource]: 1 });
    assert.equal(Number(rowAfterCommit.presence.p1), 5000, 'commit must preserve newer concurrent touch_presence timestamp');
    assert.equal(Number(rowAfterCommit.presence.p3), 5100);
    assert.equal(rowAfterCommit.presence.p2, undefined);

    // 4. CAS conflict returns current version/payload and DB timestamp
    const conflict = await commit('AAAAAA', 1, staleCommitPayload, 'write');
    assert.equal(conflict.conflict, true);
    assert.equal(conflict.record.version, 2);
    assert.equal(Number.isFinite(conflict.now), true);
    assert.equal(conflict.record.payload.rooms[0].state.phase, 'DEBATE');

    // 5. Conditional read skips payload when version matches and deadline is in the future
    const condHit = (await db.query(
      'select public.game_trial_read_if_changed($1,$2,$3,$4,$5,$6,$7) as r',
      ['AAAAAA', scope, null, source, 'api', 'state', 2]
    )).rows[0].r;
    assert.equal(condHit.allowed, true);
    assert.equal(condHit.unchanged, true);
    assert.equal(condHit.version, 2);
    assert.equal(condHit.record, undefined);

    const condMissVersion = (await db.query(
      'select public.game_trial_read_if_changed($1,$2,$3,$4,$5,$6,$7) as r',
      ['AAAAAA', scope, null, source, 'api', 'state', 1]
    )).rows[0].r;
    assert.equal(condMissVersion.allowed, true);
    assert.equal(condMissVersion.unchanged, undefined);
    assert.equal(condMissVersion.record.version, 2);

    // Expired deadline forces full read even when version matches
    const expiredPayload = roomPayload('AAAAAA', [{ id: 'p1', admissionSource: source }], 'DEBATE', { p1: 5000 }, 1000);
    await commit('AAAAAA', 2, expiredPayload, 'write');
    const condExpiredDeadline = (await db.query(
      'select public.game_trial_read_if_changed($1,$2,$3,$4,$5,$6,$7) as r',
      ['AAAAAA', scope, null, source, 'api', 'state', 3]
    )).rows[0].r;
    assert.equal(condExpiredDeadline.unchanged, undefined);
    assert.equal(condExpiredDeadline.record.version, 3);

    // 6. touch_presence refuses GAME_OVER rooms
    await commit('AAAAAA', 3, roomPayload('AAAAAA', [{ id: 'p1', admissionSource: source }], 'GAME_OVER', { p1: 5000 }), 'write');
    const touchGameOver = (await db.query("select public.game_trial_touch_presence('AAAAAA', 'p1', 9000) as r")).rows[0].r;
    assert.deepEqual(touchGameOver, { updated: false });

    // 7. Admission ceilings still enforce 10 rooms/source and 300 seats/source via denormalized columns
    const floodSource = 'e'.repeat(64);
    for (let i = 0; i < 10; i++) {
      const code = 'BBBB' + String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26));
      const res = await commit(code, 0, { version: 1, rooms: [{ code, admissionSource: floodSource, players: [{ id: 'h' + i, admissionSource: floodSource }], state: null }] }, 'create', null, floodSource);
      assert.equal(res.committed, true);
    }
    const deniedRoom = await commit('CCCCCC', 0, { version: 1, rooms: [{ code: 'CCCCCC', admissionSource: floodSource, players: [{ id: 'hx', admissionSource: floodSource }], state: null }] }, 'create', null, floodSource);
    assert.equal(deniedRoom.error, 'ADMISSION_LIMIT');

    // 8. Privilege checks: service_role only
    for (const fn of [
      'public.game_trial_read_if_changed(text,text,uuid,text,text,text,bigint)',
      'public.game_trial_touch_presence(text,text,bigint)',
      'green_trap_trial.sync_room_admission_meta()'
    ]) {
      for (const role of ['anon', 'authenticated']) {
        const priv = (await db.query('select has_function_privilege($1, $2, \'EXECUTE\') as ok', [role, fn])).rows[0].ok;
        assert.equal(priv, false, `${role} must not execute ${fn}`);
      }
      if (fn.startsWith('public.')) {
        const svc = (await db.query('select has_function_privilege(\'service_role\', $1, \'EXECUTE\') as ok', [fn])).rows[0].ok;
        assert.equal(svc, true, `service_role must execute ${fn}`);
      }
    }
  } finally {
    await db.close();
  }
});
