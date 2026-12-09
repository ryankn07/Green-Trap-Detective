-- Result capture stays off until the owner approves retention and scheduled purge.
create table if not exists green_trap_trial.result_recovery_settings (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false
);
insert into green_trap_trial.result_recovery_settings default values on conflict (singleton) do nothing;
alter table green_trap_trial.result_recovery_settings enable row level security;
revoke all on green_trap_trial.result_recovery_settings from public, anon, authenticated, service_role;

create table if not exists green_trap_trial.ended_games (
  game_id uuid primary key,
  room_code text not null,
  ending jsonb not null,
  expires_at timestamptz not null
);

create table if not exists green_trap_trial.ended_game_players (
  game_id uuid not null references green_trap_trial.ended_games(game_id) on delete cascade,
  token_hash text not null,
  player_id uuid not null,
  primary key (game_id, token_hash)
);

create index if not exists ended_games_expiry on green_trap_trial.ended_games(expires_at);
create index if not exists ended_game_players_token on green_trap_trial.ended_game_players(token_hash);
alter table green_trap_trial.ended_games enable row level security;
alter table green_trap_trial.ended_game_players enable row level security;
revoke all on green_trap_trial.ended_games, green_trap_trial.ended_game_players from public, anon, authenticated;

create or replace function green_trap_trial.capture_ending() returns trigger
language plpgsql security definer set search_path = '' set lock_timeout = '150ms' as $$
declare
  room jsonb := new.payload#>'{rooms,0}';
  game jsonb := room->'state';
  match_id uuid;
  ending jsonb;
  roster jsonb;
  roles jsonb;
  rounds jsonb;
  protectors integer;
  saboteurs integer;
begin
  if not exists (select 1 from green_trap_trial.result_recovery_settings where singleton and enabled) then
    return new;
  end if;
  match_id := (game->>'gameId')::uuid;
  select jsonb_agg(jsonb_build_object(
      'id', p->'id', 'name', p->'name', 'removed', coalesce(p->'removed', 'false'::jsonb)
    ) order by n)
    into roster from jsonb_array_elements(room->'players') with ordinality as members(p,n);
  select jsonb_agg(jsonb_build_object(
      'id', p->'id', 'role', p->'role', 'isAlive', p->'isAlive',
      'eliminatedReason', p->'eliminatedReason',
      'eliminatedByPlayerIds', coalesce(p->'eliminatedByPlayerIds', '[]'::jsonb)
    ) order by n)
    into roles from jsonb_array_elements(game->'players') with ordinality as members(p,n);
  select coalesce(jsonb_agg(jsonb_build_object(
      'round', h->'round', 'projectId', h->'projectId', 'projectTitle', h->'projectTitle',
      'verdictLabel', h->'verdictLabel', 'explanation', h->'explanation',
      'approved', h->'approved', 'investorCount', h->'investorCount',
      'eligibleCount', h->'eligibleCount', 'requiredVotes', h->'requiredVotes',
      'newlyEliminatedIds', h->'newlyEliminatedIds'
    ) order by n), '[]'::jsonb),
    count(*) filter (where h->>'approved' = 'true' and h->>'alignment' = 'PROTECTOR'),
    count(*) filter (where h->>'approved' = 'true' and h->>'alignment' <> 'PROTECTOR')
    into rounds, protectors, saboteurs
    from jsonb_array_elements(game->'history') with ordinality as turns(h,n);
  ending := jsonb_build_object(
    'room', jsonb_build_object('code',new.code, 'hostId',room->'hostId',
      'revision',room->'revision', 'players',roster, 'reactions','[]'::jsonb),
    'game', jsonb_build_object('gameId',match_id, 'phase','GAME_OVER',
      'round',game->'round', 'roundLimit',game->'roundLimit', 'players',roles, 'history',rounds,
      'outcome',jsonb_build_object('winner',game#>'{outcome,winner}', 'reason',game#>'{outcome,reason}'),
      'approvedProtectorCount',protectors, 'approvedSaboteurCount',saboteurs)
  );
  insert into green_trap_trial.ended_games(game_id, room_code, ending, expires_at)
    values (match_id,new.code,ending,clock_timestamp()+interval '24 hours')
    on conflict (game_id) do nothing;
  if not found then return new; end if;
  insert into green_trap_trial.ended_game_players(game_id, token_hash, player_id)
    select match_id, encode(sha256(convert_to(p->>'secret','UTF8')),'hex'), (p->>'id')::uuid
    from jsonb_array_elements(room->'players') p
    where coalesce(p->>'removed','false') <> 'true';
  return new;
exception when others then
  -- The subtransaction rolls back both archive inserts. Preserve room release.
  raise log 'Green Trap ending archive failed (SQLSTATE %)', sqlstate;
  return new;
end;
$$;

drop trigger if exists capture_ending on green_trap_trial.rooms;
create trigger capture_ending after update of payload on green_trap_trial.rooms
  for each row when (
    old.payload#>>'{rooms,0,state,phase}' is distinct from 'GAME_OVER'
    and new.payload#>>'{rooms,0,state,phase}' = 'GAME_OVER'
  ) execute function green_trap_trial.capture_ending();

create or replace function public.game_trial_result(room_code text, token_hash text, source_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  result jsonb;
begin
  if room_code is null or room_code !~ '^[A-Z2-9]{6}$'
    or token_hash is null or token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid result request';
  end if;
  if public.game_trial_limit(source_hash,'api')->>'allowed' <> 'true'
    or public.game_trial_limit(token_hash,'state')->>'allowed' <> 'true' then
    return '{"allowed":false}'::jsonb;
  end if;
  if not exists (select 1 from green_trap_trial.result_recovery_settings where singleton and enabled) then
    return '{"allowed":true,"result":null}'::jsonb;
  end if;
  select e.ending || jsonb_build_object(
    'game', (e.ending->'game') || jsonb_build_object('myPlayer',jsonb_build_object('id',p.player_id)),
    'resultExpiresAt',floor(extract(epoch from e.expires_at)*1000)
  ) into result
  from green_trap_trial.ended_game_players p join green_trap_trial.ended_games e using(game_id)
  where e.room_code=game_trial_result.room_code
    and p.token_hash=game_trial_result.token_hash and e.expires_at>clock_timestamp()
  order by e.expires_at desc limit 1;
  return jsonb_build_object('allowed',true,'result',result);
end;
$$;

-- Called by the retention job in staging. Reads deny expired results independently.
create or replace function green_trap_trial.purge_ended_games() returns bigint
language sql security definer set search_path = '' as $$
  with expired as (
    delete from green_trap_trial.ended_games
      where expires_at <= clock_timestamp() returning 1
  ) select count(*) from expired;
$$;

revoke all on function green_trap_trial.capture_ending() from public, anon, authenticated;
revoke all on function green_trap_trial.purge_ended_games() from public, anon, authenticated;
revoke all on function public.game_trial_result(text,text,text) from public, anon, authenticated;
grant execute on function public.game_trial_result(text,text,text) to service_role;
