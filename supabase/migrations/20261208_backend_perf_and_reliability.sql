-- Additive backend reliability, query efficiency, presence-heartbeat and
-- conditional-read optimizations. Preserves all existing RPC signatures,
-- quotas, privacy rules, CAS semantics and service_role-only privileges.

alter table green_trap_trial.rooms
  add column if not exists room_phase text,
  add column if not exists admission_source text,
  add column if not exists active_seat_count integer,
  add column if not exists source_seat_counts jsonb;

create or replace function green_trap_trial.sync_room_admission_meta() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  p_item jsonb;
  src text;
  total_active integer := 0;
  by_source jsonb := '{}'::jsonb;
begin
  -- Presence heartbeats update payload['presence'] without incrementing version.
  if TG_OP = 'UPDATE' and OLD.active_seat_count is not null and NEW.version = OLD.version then
    return NEW;
  end if;
  NEW.room_phase := NEW.payload#>>'{rooms,0,state,phase}';
  NEW.admission_source := NEW.payload#>>'{rooms,0,admissionSource}';
  if jsonb_typeof(NEW.payload#>'{rooms,0,players}') = 'array' then
    for p_item in select value from jsonb_array_elements(NEW.payload#>'{rooms,0,players}') loop
      if coalesce(p_item->>'removed', 'false') <> 'true' then
        total_active := total_active + 1;
        src := p_item->>'admissionSource';
        if src is not null then
          by_source := jsonb_set(
            by_source,
            array[src],
            to_jsonb(coalesce((by_source->>src)::integer, 0) + 1),
            true
          );
        end if;
      end if;
    end loop;
  end if;
  NEW.active_seat_count := total_active;
  NEW.source_seat_counts := by_source;
  return NEW;
end;
$$;
revoke all on function green_trap_trial.sync_room_admission_meta() from public, anon, authenticated;

drop trigger if exists trg_sync_room_admission_meta on green_trap_trial.rooms;
create trigger trg_sync_room_admission_meta
  before insert or update of payload on green_trap_trial.rooms
  for each row execute function green_trap_trial.sync_room_admission_meta();

update green_trap_trial.rooms
  set payload = payload
  where active_seat_count is null;

create index if not exists trial_room_active_expiry
  on green_trap_trial.rooms(expires_at)
  where room_phase is distinct from 'GAME_OVER';

create or replace function public.game_trial_read(room_code text, scope_hash text, request_id uuid) returns jsonb
language sql security definer set search_path = '' as $$
  select jsonb_build_object(
    'now', floor(extract(epoch from clock_timestamp()) * 1000),
    'record', case when room_code is not null then (
      select jsonb_build_object('version', r.version, 'payload', r.payload)
      from green_trap_trial.rooms r
      where r.code = room_code and r.expires_at > clock_timestamp()
    ) else null end,
    'receipt', case when scope_hash is not null and game_trial_read.request_id is not null then (
      select jsonb_build_object('requestHash', p.request_hash, 'response', p.response)
      from green_trap_trial.receipts p
      where p.scope = scope_hash and p.request_id = game_trial_read.request_id
        and p.created_at > clock_timestamp() - interval '1 hour'
    ) else null end
  );
$$;
revoke all on function public.game_trial_read(text,text,uuid) from public, anon, authenticated;
grant execute on function public.game_trial_read(text,text,uuid) to service_role;

create or replace function public.game_trial_read_limited(
  room_code text, scope_hash text, request_id uuid, source_hash text,
  source_operation text, session_operation text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  bucket bigint := floor(extract(epoch from clock_timestamp()) / 60);
  source_max integer;
  session_max integer;
  count_hits integer;
begin
  if source_hash is null or source_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid source'; end if;
  if scope_hash is null or scope_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid scope'; end if;
  source_max := case source_operation when 'create' then 30 when 'join' then 180 when 'api' then 3000 else null end;
  if source_max is null then raise exception 'Invalid source operation'; end if;
  if session_operation is not null then
    if source_operation <> 'api' or session_operation not in ('state', 'action') then
      raise exception 'Invalid session operation';
    end if;
    session_max := case session_operation when 'state' then 120 when 'action' then 60 end;
  end if;

  perform green_trap_trial.prune_expired();

  insert into green_trap_trial.rate_buckets as b(source, operation, bucket_window, hits)
    values (source_hash, source_operation, bucket, 1)
    on conflict on constraint rate_buckets_pkey do update set hits = least(b.hits + 1, source_max + 1)
    returning hits into count_hits;
  if count_hits > source_max then return '{"allowed":false}'::jsonb; end if;

  if session_operation is not null then
    insert into green_trap_trial.rate_buckets as b(source, operation, bucket_window, hits)
      values (scope_hash, session_operation, bucket, 1)
      on conflict on constraint rate_buckets_pkey do update set hits = least(b.hits + 1, session_max + 1)
      returning hits into count_hits;
    if count_hits > session_max then return '{"allowed":false}'::jsonb; end if;
  end if;

  return public.game_trial_read(room_code, scope_hash, request_id) || '{"allowed":true}'::jsonb;
end;
$$;
revoke all on function public.game_trial_read_limited(text,text,uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.game_trial_read_limited(text,text,uuid,text,text,text) to service_role;

create or replace function public.game_trial_read_if_changed(
  room_code text, scope_hash text, request_id uuid, source_hash text,
  source_operation text, session_operation text, known_version bigint
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  bucket bigint := floor(extract(epoch from clock_timestamp()) / 60);
  now_ms bigint;
  source_max integer;
  session_max integer;
  count_hits integer;
  r_version bigint;
  r_payload jsonb;
  r_phase text;
  r_found boolean := false;
  deadline_text text;
begin
  if room_code is not null and room_code !~ '^[A-Z2-9]{6}$' then raise exception 'Invalid room'; end if;
  if known_version is not null and known_version < 0 then raise exception 'Invalid version'; end if;
  if source_hash is null or source_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid source'; end if;
  if scope_hash is null or scope_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid scope'; end if;
  source_max := case source_operation when 'create' then 30 when 'join' then 180 when 'api' then 3000 else null end;
  if source_max is null then raise exception 'Invalid source operation'; end if;
  if session_operation is not null then
    if source_operation <> 'api' or session_operation not in ('state', 'action') then
      raise exception 'Invalid session operation';
    end if;
    session_max := case session_operation when 'state' then 120 when 'action' then 60 end;
  end if;

  perform green_trap_trial.prune_expired();

  insert into green_trap_trial.rate_buckets as b(source, operation, bucket_window, hits)
    values (source_hash, source_operation, bucket, 1)
    on conflict on constraint rate_buckets_pkey do update set hits = least(b.hits + 1, source_max + 1)
    returning hits into count_hits;
  if count_hits > source_max then return '{"allowed":false}'::jsonb; end if;

  if session_operation is not null then
    insert into green_trap_trial.rate_buckets as b(source, operation, bucket_window, hits)
      values (scope_hash, session_operation, bucket, 1)
      on conflict on constraint rate_buckets_pkey do update set hits = least(b.hits + 1, session_max + 1)
      returning hits into count_hits;
    if count_hits > session_max then return '{"allowed":false}'::jsonb; end if;
  end if;

  if room_code is not null then
    select r.version, r.payload, r.room_phase, r.payload#>>'{rooms,0,deadline}'
      into r_version, r_payload, r_phase, deadline_text
      from green_trap_trial.rooms r
      where r.code = room_code and r.expires_at > clock_timestamp();
    r_found := found;
  end if;

  now_ms := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  if r_found
     and known_version is not null
     and r_version = known_version
     and game_trial_read_if_changed.request_id is null
     and (deadline_text is null or (deadline_text ~ '^[0-9]+$' and deadline_text::bigint > now_ms))
     and exists (
       select 1
       from jsonb_array_elements(r_payload#>'{rooms,0,players}') p
       where coalesce(p->>'removed', 'false') <> 'true'
         and p->>'secret' ~ '^[a-f0-9]{64}$'
         and pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p->>'secret', 'utf8')), 'hex') = scope_hash
     )
     and not exists (
       select 1
       from jsonb_array_elements(r_payload#>'{rooms,0,players}') p
       cross join lateral (
         select coalesce(nullif(r_payload#>>array['presence', p->>'id'], '')::bigint, 0) as last_seen
       ) ls
       where coalesce(p->>'removed', 'false') <> 'true'
         and coalesce(
           case
             when jsonb_typeof(r_payload->'online') = 'object' and (r_payload->'online') ? (p->>'id')
               then (r_payload->'online'->>(p->>'id'))::boolean
             else null
           end,
           ls.last_seen > 0
         ) is distinct from (ls.last_seen > now_ms - 45000)
     )
     and not (
       r_phase is null
       and jsonb_typeof(r_payload#>'{rooms,0,social,events}') = 'array'
       and exists (
         select 1
         from jsonb_array_elements(r_payload#>'{rooms,0,social,events}') e
         where coalesce(nullif(e->>'at', '')::bigint, 0) > now_ms - 45000
       )
     ) then
    return jsonb_build_object(
      'allowed', true,
      'now', now_ms,
      'unchanged', true,
      'version', r_version,
      'revision', coalesce(nullif(r_payload#>>'{rooms,0,revision}', '')::bigint, 0)
    );
  end if;

  return jsonb_build_object(
    'allowed', true,
    'now', now_ms,
    'record', case when r_found then jsonb_build_object('version', r_version, 'payload', r_payload) else null end,
    'receipt', case when game_trial_read_if_changed.request_id is not null then (
      select jsonb_build_object('requestHash', p.request_hash, 'response', p.response)
      from green_trap_trial.receipts p
      where p.scope = scope_hash and p.request_id = game_trial_read_if_changed.request_id
        and p.created_at > clock_timestamp() - interval '1 hour'
    ) else null end
  );
end;
$$;
revoke all on function public.game_trial_read_if_changed(text,text,uuid,text,text,text,bigint) from public, anon, authenticated;
grant execute on function public.game_trial_read_if_changed(text,text,uuid,text,text,text,bigint) to service_role;

create or replace function public.game_trial_touch_presence(room_code text, player_id text, seen_at bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  updated_code text;
begin
  if room_code is null or room_code !~ '^[A-Z2-9]{6}$' then raise exception 'Invalid room'; end if;
  if player_id is null or length(player_id) < 1 or length(player_id) > 128 then raise exception 'Invalid player'; end if;
  if seen_at is null or seen_at <= 0 then raise exception 'Invalid timestamp'; end if;

  update green_trap_trial.rooms r
    set payload = jsonb_set(
      case
        when jsonb_typeof(r.payload->'presence') = 'object' then r.payload
        else jsonb_set(r.payload, '{presence}', '{}'::jsonb, true)
      end,
      array['presence', player_id],
      to_jsonb(greatest(coalesce((r.payload#>>array['presence', player_id])::bigint, 0), seen_at)),
      true
    ),
    expires_at = greatest(r.expires_at, clock_timestamp() + interval '4 hours')
    where r.code = room_code
      and r.expires_at > clock_timestamp()
      and r.room_phase is distinct from 'GAME_OVER'
      and exists (
        select 1 from jsonb_array_elements(r.payload#>'{rooms,0,players}') p
        where p->>'id' = player_id and coalesce(p->>'removed', 'false') <> 'true'
      )
    returning r.code into updated_code;

  return jsonb_build_object('updated', updated_code is not null);
end;
$$;
revoke all on function public.game_trial_touch_presence(text,text,bigint) from public, anon, authenticated;
grant execute on function public.game_trial_touch_presence(text,text,bigint) to service_role;

create or replace function public.game_trial_commit(
  room_code text, expected_version bigint, new_payload jsonb, scope_hash text,
  request_id uuid, request_hash text, public_response jsonb, source_hash text, operation text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  old_version bigint;
  old_phase text;
  old_payload jsonb;
  previous green_trap_trial.receipts%rowtype;
  room_count integer;
  seat_count integer;
  source_rooms integer;
  source_seats integer;
  room_expiry timestamptz;
  merged_payload jsonb;
  merged_presence jsonb;
  merged_online jsonb;
  now_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  if room_code is null or room_code !~ '^[A-Z2-9]{6}$' or expected_version < 0 or source_hash is null or source_hash !~ '^[a-f0-9]{64}$' or operation not in ('create', 'join', 'write') then
    raise exception 'Invalid commit';
  end if;
  if request_id is not null and (scope_hash is null or scope_hash !~ '^[a-f0-9]{64}$' or request_hash is null or request_hash !~ '^[a-f0-9]{64}$' or public_response is null) then
    raise exception 'Invalid receipt';
  end if;
  if new_payload is not null and (
    jsonb_typeof(new_payload) is distinct from 'object' or new_payload->>'version' is distinct from '1'
    or jsonb_typeof(new_payload->'rooms') is distinct from 'array' or jsonb_array_length(new_payload->'rooms') is distinct from 1
    or new_payload#>>'{rooms,0,code}' is distinct from room_code
    or jsonb_typeof(new_payload#>'{rooms,0,players}') is distinct from 'array'
    or jsonb_array_length(new_payload#>'{rooms,0,players}') < 1
  ) then
    raise exception 'Invalid payload';
  end if;

  if operation in ('create', 'join') then perform pg_catalog.pg_advisory_xact_lock(107902, 1); end if;

  delete from green_trap_trial.rooms r where r.code = room_code and r.expires_at <= clock_timestamp();
  if request_id is not null then
    delete from green_trap_trial.receipts p
      where p.scope = scope_hash and p.request_id = game_trial_commit.request_id
      and p.created_at <= clock_timestamp() - interval '1 hour';
  end if;

  select r.version, r.room_phase, r.payload
    into old_version, old_phase, old_payload
    from green_trap_trial.rooms r
    where r.code = room_code
    for update;

  if request_id is not null then
    select p.* into previous from green_trap_trial.receipts p
      where p.scope = scope_hash and p.request_id = game_trial_commit.request_id
      and p.created_at > clock_timestamp() - interval '1 hour';
    if found then
      return jsonb_build_object('receipt', jsonb_build_object('requestHash', previous.request_hash, 'response', previous.response));
    end if;
  end if;

  if coalesce(old_version, 0) <> expected_version
     or (old_phase = 'GAME_OVER' and new_payload is not null and new_payload#>>'{rooms,0,state,phase}' is distinct from 'GAME_OVER') then
    return jsonb_build_object(
      'conflict', true,
      'now', floor(extract(epoch from clock_timestamp()) * 1000)::bigint,
      'record', case when old_version is not null then jsonb_build_object('version', old_version, 'payload', old_payload) else null end
    );
  end if;

  if operation in ('create', 'join') then
    select
      count(*)::integer,
      count(*) filter (where r.admission_source = source_hash)::integer,
      coalesce(sum(r.active_seat_count), 0)::integer,
      coalesce(sum((r.source_seat_counts->>source_hash)::integer), 0)::integer
      into room_count, source_rooms, seat_count, source_seats
      from green_trap_trial.rooms r
      where r.expires_at > clock_timestamp() and r.room_phase is distinct from 'GAME_OVER';
    if seat_count >= 1200 or (operation = 'create' and room_count >= 100) then return '{"error":"SERVER_BUSY"}'::jsonb; end if;
    if source_seats >= 300 or (operation = 'create' and source_rooms >= 10) then return '{"error":"ADMISSION_LIMIT"}'::jsonb; end if;
  end if;

  room_expiry := clock_timestamp() + interval '4 hours';
  if new_payload#>>'{rooms,0,state,phase}' = 'GAME_OVER' and new_payload->>'completionProtocol' = '1' then
    room_expiry := clock_timestamp() + interval '2 minutes';
    select least(room_expiry, r.expires_at) into room_expiry
      from green_trap_trial.rooms r where r.code = room_code;
    room_expiry := coalesce(room_expiry, clock_timestamp() + interval '2 minutes');
  end if;

  if new_payload is null then
    delete from green_trap_trial.rooms r where r.code = room_code;
  elsif old_version is null then
    insert into green_trap_trial.rooms(code, version, payload, expires_at)
      values (room_code, 1, new_payload, room_expiry);
  else
    merged_payload := new_payload;
    if jsonb_typeof(old_payload->'presence') = 'object' and jsonb_typeof(new_payload->'presence') = 'object' then
      select coalesce(jsonb_object_agg(e.key, to_jsonb(greatest(
        coalesce((e.value#>>'{}')::bigint, 0),
        coalesce((old_payload->'presence'->>e.key)::bigint, 0)
      ))), '{}'::jsonb)
      into merged_presence
      from jsonb_each(new_payload->'presence') as e;
      merged_payload := jsonb_set(new_payload, '{presence}', merged_presence, true);
      if jsonb_typeof(merged_payload->'online') = 'object' then
        select coalesce(jsonb_object_agg(
          o.key,
          case
            when merged_presence ? o.key
             and coalesce((old_payload->'presence'->>o.key)::bigint, 0) > coalesce((new_payload->'presence'->>o.key)::bigint, 0)
             and coalesce((merged_presence->>o.key)::bigint, 0) > now_ms - 45000
              then 'true'::jsonb
            else o.value
          end
        ), '{}'::jsonb)
        into merged_online
        from jsonb_each(merged_payload->'online') as o;
        merged_payload := jsonb_set(merged_payload, '{online}', merged_online, true);
      end if;
    end if;
    update green_trap_trial.rooms r
      set version = old_version + 1, payload = merged_payload, expires_at = room_expiry
      where r.code = room_code;
  end if;

  if request_id is null then return '{"committed":true}'::jsonb; end if;
  insert into green_trap_trial.receipts(scope, request_id, request_hash, response)
    values (scope_hash, request_id, request_hash, public_response);
  return jsonb_build_object('receipt', jsonb_build_object('requestHash', request_hash, 'response', public_response));
end;
$$;
revoke all on function public.game_trial_commit(text,bigint,jsonb,text,uuid,text,jsonb,text,text) from public, anon, authenticated;
grant execute on function public.game_trial_commit(text,bigint,jsonb,text,uuid,text,jsonb,text,text) to service_role;
