begin;

create schema if not exists voicebridge_private;
revoke all on schema voicebridge_private from public, anon, authenticated;

create table voicebridge_private.rooms (
  id uuid primary key,
  invite_hash text not null unique check (invite_hash ~ '^[0-9a-f]{64}$'),
  invite_expires timestamptz not null,
  status text not null check (status in ('provisioning', 'open', 'ended')),
  deleted boolean not null default false
);

create table voicebridge_private.members (
  id uuid primary key,
  room uuid not null references voicebridge_private.rooms(id),
  hash text not null unique check (hash ~ '^[0-9a-f]{64}$'),
  role text not null check (role in ('host', 'guest')),
  name text not null,
  language text not null,
  lease_until timestamptz not null,
  left_at timestamptz,
  kicked boolean not null default false
);
create index members_room on voicebridge_private.members(room);
create unique index members_one_host on voicebridge_private.members(room) where role = 'host';
create unique index members_one_active_guest on voicebridge_private.members(room)
  where role = 'guest' and left_at is null;

create table voicebridge_private.room_rates (
  key text primary key,
  minute_bucket bigint not null,
  requests integer not null
);
create index room_rates_window on voicebridge_private.room_rates(minute_bucket);

alter table voicebridge_private.rooms enable row level security;
alter table voicebridge_private.members enable row level security;
alter table voicebridge_private.room_rates enable row level security;

create function voicebridge_private.cleanup(room voicebridge_private.rooms)
returns jsonb
language sql
set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'room', room.id,
    'delete', room.status = 'ended' and not room.deleted,
    'members', coalesce((
      select jsonb_agg(id) from voicebridge_private.members m where m.room = room.id and
        ((room.status = 'ended' and not room.deleted and not m.kicked) or
         (room.status = 'open' and m.left_at is not null and not m.kicked))
    ), '[]'::jsonb)
  );
$$;
revoke all on function voicebridge_private.cleanup(voicebridge_private.rooms) from public;

create function public.voicebridge_room(op text, args jsonb)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  t timestamptz := clock_timestamp();
  minute bigint := floor(extract(epoch from t) / 60);
  r voicebridge_private.rooms%rowtype;
  m voicebridge_private.members%rowtype;
  member jsonb := args->'member';
  invite_key text := args->>'inviteHash';
  member_hash text := args->>'hash';
  rate_key text := args#>>'{rate,key}';
  rate_limit integer := (args#>>'{rate,limit}')::integer;
  n integer;
  result jsonb;
  work jsonb := '[]'::jsonb;
begin
  if op is null or op not in ('create', 'activate', 'abort', 'deleted', 'kicked',
      'join', 'check', 'heartbeat', 'token', 'leave', 'end', 'authorize', 'sweep') then
    raise exception 'Unsupported room operation' using errcode = '22023';
  end if;

  if rate_key is not null then
    insert into voicebridge_private.room_rates as rates (key, minute_bucket, requests)
      values (rate_key, minute, 1)
      on conflict (key) do update set requests = case
        when rates.minute_bucket = excluded.minute_bucket then rates.requests + 1 else 1 end,
        minute_bucket = excluded.minute_bucket
      returning requests into n;
    if n = 1 then
      delete from voicebridge_private.room_rates where minute_bucket < minute - 1;
    end if;
    if n > rate_limit then return jsonb_build_object('code', 'rate'); end if;
  end if;

  if op = 'create' then
    insert into voicebridge_private.rooms (id, invite_hash, invite_expires, status)
      values ((args->>'room')::uuid, invite_key, t + interval '30 minutes', 'provisioning')
      returning * into r;
    insert into voicebridge_private.members (id, room, hash, role, name, language, lease_until)
      values ((member->>'id')::uuid, r.id, member->>'hash', 'host',
        member->>'name', member->>'language', t + interval '75 seconds');
    return jsonb_build_object('code', 'ok', 'inviteExpiresAt',
      floor(extract(epoch from r.invite_expires) * 1000)::bigint);
  end if;

  if op = 'sweep' then
    for r in select rooms.* from voicebridge_private.rooms rooms where
      (rooms.status = 'ended' and not rooms.deleted) or (rooms.status <> 'ended' and exists (
        select 1 from voicebridge_private.members pm where pm.room = rooms.id and (
          (pm.role = 'host' and pm.lease_until <= t) or
          (pm.role = 'guest' and ((pm.left_at is null and pm.lease_until <= t) or
            (pm.left_at is not null and not pm.kicked)))
        )
      ))
      limit 10 for update of rooms skip locked
    loop
      if r.status <> 'ended' and not exists (
        select 1 from voicebridge_private.members
          where room = r.id and role = 'host' and left_at is null and lease_until > t
      ) then
        update voicebridge_private.rooms set status = 'ended' where id = r.id returning * into r;
      end if;
      update voicebridge_private.members set left_at = t
        where room = r.id and role = 'guest' and left_at is null and lease_until <= t;
      work := work || jsonb_build_array(voicebridge_private.cleanup(r));
    end loop;
    return jsonb_build_object('code', 'ok', 'work', work);
  end if;

  if invite_key is not null then
    select * into r from voicebridge_private.rooms rooms where rooms.invite_hash = invite_key for update;
  else
    select * into r from voicebridge_private.rooms where id = (args->>'room')::uuid for update;
  end if;
  if not found then
    return jsonb_build_object('code', case when invite_key is null then 'forbidden' else 'gone' end);
  end if;
  -- Refresh the timestamp after obtaining the shared room lock.
  t := clock_timestamp();

  case op
    when 'activate' then
      if r.status <> 'provisioning' then return jsonb_build_object('code', 'gone'); end if;
      update voicebridge_private.rooms set status = 'open' where id = r.id;
      return jsonb_build_object('code', 'ok');
    when 'abort' then
      update voicebridge_private.rooms set status = 'ended' where id = r.id;
      return jsonb_build_object('code', 'ok');
    when 'deleted' then
      update voicebridge_private.rooms set deleted = true where id = r.id and status = 'ended';
      return jsonb_build_object('code', 'ok');
    when 'kicked' then
      update voicebridge_private.members set kicked = true
        where room = r.id and id = (args->>'memberId')::uuid and left_at is not null;
      return jsonb_build_object('code', 'ok');
    else null;
  end case;

  if invite_key is null then
    if member_hash is not null then
      select * into m from voicebridge_private.members where room = r.id and hash = member_hash;
    elsif args->>'memberId' is not null then
      select * into m from voicebridge_private.members where room = r.id and id = (args->>'memberId')::uuid;
    end if;
    if m.id is null then return jsonb_build_object('code', 'forbidden'); end if;
  end if;

  if r.status = 'open' and not exists (
    select 1 from voicebridge_private.members
      where room = r.id and role = 'host' and left_at is null and lease_until > t
  ) then
    update voicebridge_private.rooms set status = 'ended' where id = r.id returning * into r;
  end if;
  if r.status <> 'open' then
    return jsonb_build_object('code', case
      when op = 'end' and m.role = 'host' and r.status = 'ended' then 'ok' else 'gone' end,
      'cleanup', voicebridge_private.cleanup(r));
  end if;

  update voicebridge_private.members set left_at = t
    where room = r.id and role = 'guest' and left_at is null and lease_until <= t;
  if invite_key is not null then
    result := jsonb_build_object('cleanup', voicebridge_private.cleanup(r));
    if r.invite_expires <= t then return result || jsonb_build_object('code', 'gone'); end if;
    if op = 'check' then return result || jsonb_build_object('code', 'ok'); end if;
    if exists (select 1 from voicebridge_private.members where room = r.id and role = 'guest' and left_at is null) then
      return result || jsonb_build_object('code', 'full');
    end if;
    insert into voicebridge_private.members (id, room, hash, role, name, language, lease_until)
      values ((member->>'id')::uuid, r.id, member->>'hash', 'guest',
        member->>'name', member->>'language', t + interval '75 seconds');
    return result || jsonb_build_object('code', 'ok', 'room', r.id);
  end if;

  if op = 'end' and m.role <> 'host' then return jsonb_build_object('code', 'forbidden'); end if;
  if op = 'end' or (op = 'leave' and m.role = 'host') then
    update voicebridge_private.rooms set status = 'ended' where id = r.id returning * into r;
    return jsonb_build_object('code', 'ok', 'ended', true, 'cleanup', voicebridge_private.cleanup(r));
  end if;
  if op = 'leave' then
    update voicebridge_private.members set left_at = t where id = m.id and left_at is null;
    return jsonb_build_object('code', 'ok', 'cleanup', voicebridge_private.cleanup(r));
  end if;

  result := jsonb_build_object('cleanup', voicebridge_private.cleanup(r));
  if m.left_at is not null or m.lease_until <= t then
    return result || jsonb_build_object('code', 'forbidden');
  end if;
  if op = 'heartbeat' then
    update voicebridge_private.members set lease_until = t + interval '75 seconds' where id = m.id;
  end if;
  return result || jsonb_build_object('code', 'ok', 'member',
    jsonb_build_object('id', m.id, 'name', m.name, 'language', m.language));
end;
$$;

revoke all on function public.voicebridge_room(text, jsonb) from public, anon, authenticated;
grant execute on function public.voicebridge_room(text, jsonb) to service_role;
commit;
