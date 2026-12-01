begin;
-- Earlier app revisions continue creating rooms with the original policy.
alter table voicebridge_private.rooms add column recovery_v22 boolean not null default false;

create or replace function public.voicebridge_room_v2_baseline(op text, args jsonb)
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
    insert into voicebridge_private.rooms (id, invite_hash, invite_expires, status, recovery_v22)
      values ((args->>'room')::uuid, invite_key, t + case when args->'recoveryV22' = 'true'::jsonb then interval '60 minutes' else interval '30 minutes' end,
        'provisioning', coalesce(args->'recoveryV22' = 'true'::jsonb, false))
      returning * into r;
    insert into voicebridge_private.members (id, room, hash, role, name, language, lease_until)
      values ((member->>'id')::uuid, r.id, member->>'hash', 'host',
        member->>'name', member->>'language', t + case when r.recovery_v22 then interval '5 minutes' else interval '75 seconds' end);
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
        member->>'name', member->>'language', t + case when r.recovery_v22 then interval '5 minutes' else interval '75 seconds' end);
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
    update voicebridge_private.members set lease_until = t + case when r.recovery_v22 then interval '5 minutes' else interval '75 seconds' end where id = m.id;
  end if;
  return result || jsonb_build_object('code', 'ok', 'member',
    jsonb_build_object('id', m.id, 'name', m.name, 'language', m.language));
end;
$$;

revoke all on function public.voicebridge_room_v2_baseline(text, jsonb) from public, anon, authenticated, service_role;
notify pgrst, 'reload schema';
commit;
