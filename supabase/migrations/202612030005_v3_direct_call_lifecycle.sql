begin;

-- The hosted project has a historical calls table. Keep its records and extend it.
create table if not exists public.v3_calls (
  id uuid primary key default gen_random_uuid(),
  caller_id uuid not null references auth.users(id) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  state text not null default 'ringing' check (state in ('ringing','accepted','declined','cancelled','missed','ended')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '45 seconds',
  check (caller_id <> recipient_id)
);

alter table public.v3_calls enable row level security;
revoke insert, update, delete, truncate, references, trigger on public.v3_calls from public, anon, authenticated;
grant select on public.v3_calls to service_role;
alter table public.v3_calls
  add column if not exists mode text not null default 'normal' check (mode in ('normal','multilingual')),
  add column if not exists accepted_at timestamptz,
  add column if not exists ended_at timestamptz,
  add column if not exists caller_lease_until timestamptz,
  add column if not exists recipient_lease_until timestamptz,
  add column if not exists media_closed_at timestamptz;
update public.v3_calls set accepted_at = updated_at, caller_lease_until = updated_at + interval '120 seconds',
  recipient_lease_until = updated_at + interval '120 seconds'
  where state = 'accepted' and accepted_at is null;
create index if not exists v3_calls_caller_timeline on public.v3_calls (caller_id, created_at desc);
create index if not exists v3_calls_recipient_timeline on public.v3_calls (recipient_id, created_at desc);
create index if not exists v3_calls_cleanup on public.v3_calls (updated_at)
  where state = 'ended' and accepted_at is not null and media_closed_at is null;

create table voicebridge_private.v3_dial_rate (
  actor uuid primary key,
  bucket bigint not null,
  attempts integer not null
);
alter table voicebridge_private.v3_dial_rate enable row level security;

create function public.voicebridge_v3_call(actor uuid, op text, args jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  stamp timestamptz := clock_timestamp();
  entry public.v3_calls%rowtype;
  peer uuid;
  first_lock bigint;
  second_lock bigint;
  next_state text;
  minute_bucket bigint := floor(extract(epoch from stamp) / 60);
  attempts_used integer;
  answer jsonb;
  cleanup jsonb;
begin
  if actor is null and op not in ('sweep','media_closed') then
    return jsonb_build_object('code','forbidden');
  end if;

  if op = 'media_closed' then
    update public.v3_calls set media_closed_at = stamp
      where id = (args->>'id')::uuid and state = 'ended' and media_closed_at is null;
    return jsonb_build_object('code','ok');
  end if;

  if op = 'dial' then
    if args->>'mode' is null or args->>'mode' not in ('normal','multilingual') then
      return jsonb_build_object('code','invalid');
    end if;
    if not exists (select from public.v3_identities where user_id = actor) then
      return jsonb_build_object('code','forbidden');
    end if;
    insert into voicebridge_private.v3_dial_rate as counters(actor,bucket,attempts)
      values (actor,minute_bucket,1)
      on conflict on constraint v3_dial_rate_pkey do update set attempts =
        case when counters.bucket = excluded.bucket then counters.attempts+1 else 1 end, bucket = excluded.bucket
      returning attempts into attempts_used;
    if attempts_used > 8 then return jsonb_build_object('code','rate'); end if;
    select user_id into peer from public.v3_identities where pun = args->>'pun';
    if peer is null or peer = actor then return jsonb_build_object('code','unavailable'); end if;
    first_lock := hashtextextended(actor::text, 3901);
    second_lock := hashtextextended(peer::text, 3901);
    perform pg_advisory_xact_lock(least(first_lock, second_lock));
    perform pg_advisory_xact_lock(greatest(first_lock, second_lock));
    stamp := clock_timestamp();
    if exists (select from public.v3_calls
      where (caller_id in (actor, peer) or recipient_id in (actor, peer)) and (
        (state = 'ringing' and expires_at > stamp) or
        (state = 'accepted' and caller_lease_until > stamp and recipient_lease_until > stamp)
      )) then return jsonb_build_object('code','busy'); end if;

    insert into public.v3_calls(caller_id, recipient_id, state, mode, expires_at)
      values (actor, peer, 'ringing', args->>'mode', stamp + interval '45 seconds') returning * into entry;
    return jsonb_build_object('code','ok','call',to_jsonb(entry) || jsonb_build_object('peerPun',args->>'pun'));
  end if;

  if op in ('list','sweep') then
    if op = 'sweep' then delete from voicebridge_private.v3_dial_rate where bucket < minute_bucket - 1440; end if;
    update public.v3_calls set state = 'missed', updated_at = stamp, ended_at = stamp
      where state = 'ringing' and expires_at <= stamp and (op = 'sweep' or actor in (caller_id,recipient_id));
    update public.v3_calls set state = 'ended', updated_at = stamp, ended_at = stamp
      where state = 'accepted' and (caller_lease_until <= stamp or recipient_lease_until <= stamp)
        and (op = 'sweep' or actor in (caller_id,recipient_id));
    select coalesce(jsonb_agg(id),'[]'::jsonb) into cleanup from (
      select id from public.v3_calls where state = 'ended' and accepted_at is not null and media_closed_at is null
        and (op = 'sweep' or actor in (caller_id,recipient_id))
      order by updated_at limit 8
    ) due;
    if op = 'sweep' then return jsonb_build_object('code','ok','cleanup',cleanup); end if;

    select coalesce(jsonb_agg(to_jsonb(t) order by t.created_at desc),'[]'::jsonb) into answer from (
      select c.id,c.caller_id,c.recipient_id,c.state,c.mode,c.created_at,c.updated_at,c.expires_at,c.accepted_at,c.ended_at,
        peer_id.pun as "peerPun"
      from public.v3_calls c
      left join public.v3_identities peer_id on peer_id.user_id = case when c.caller_id = actor then c.recipient_id else c.caller_id end
      where actor in (c.caller_id,c.recipient_id)
      order by c.created_at desc,c.id desc limit 50
    ) t;
    return jsonb_build_object('code','ok','calls',answer,'cleanup',cleanup);
  end if;

  if op not in ('media','heartbeat','end','accept','decline','cancel') then
    return jsonb_build_object('code','invalid');
  end if;
  select * into entry from public.v3_calls where id = (args->>'id')::uuid and actor in (caller_id,recipient_id);
  if not found then return jsonb_build_object('code','unavailable'); end if;
  if op in ('accept','heartbeat') then
    first_lock := hashtextextended(entry.caller_id::text, 3901);
    second_lock := hashtextextended(entry.recipient_id::text, 3901);
    perform pg_advisory_xact_lock(least(first_lock, second_lock));
    perform pg_advisory_xact_lock(greatest(first_lock, second_lock));
  end if;
  select * into entry from public.v3_calls where id = entry.id and actor in (caller_id,recipient_id) for update;
  if not found then return jsonb_build_object('code','unavailable'); end if;
  stamp := clock_timestamp();
  if entry.state = 'accepted' and (entry.caller_lease_until <= stamp or entry.recipient_lease_until <= stamp) then
    update public.v3_calls set state = 'ended', updated_at = stamp, ended_at = stamp where id = entry.id;
    return jsonb_build_object('code','closed','cleanup',jsonb_build_array(entry.id));
  end if;
  if op = 'media' then
    if entry.state <> 'accepted' then return jsonb_build_object('code','forbidden'); end if;
    return jsonb_build_object('code','ok','call',to_jsonb(entry));
  end if;
  if op = 'heartbeat' and entry.state = 'accepted' then
    update public.v3_calls set
      caller_lease_until = case when caller_id = actor then stamp + interval '120 seconds' else caller_lease_until end,
      recipient_lease_until = case when recipient_id = actor then stamp + interval '120 seconds' else recipient_lease_until end
      where id = entry.id returning * into entry;
    return jsonb_build_object('code','ok','call',to_jsonb(entry));
  end if;

  if entry.state = 'ringing' then
    if entry.expires_at <= stamp then next_state := 'missed';
    elsif op = 'accept' and entry.recipient_id = actor then next_state := 'accepted';
    elsif op = 'decline' and entry.recipient_id = actor then next_state := 'declined';
    elsif op = 'cancel' and entry.caller_id = actor then next_state := 'cancelled';
    end if;
  elsif entry.state = 'accepted' and op = 'end' then next_state := 'ended';
  elsif entry.state = 'ended' and op = 'end' then
    return jsonb_build_object('code','ok','call',to_jsonb(entry),'cleanup',jsonb_build_array(entry.id));
  end if;
  if next_state is null then return jsonb_build_object('code','closed'); end if;

  update public.v3_calls set state = next_state, updated_at = stamp,
    accepted_at = case when next_state = 'accepted' then stamp else accepted_at end,
    caller_lease_until = case when next_state = 'accepted' then stamp + interval '120 seconds' else caller_lease_until end,
    recipient_lease_until = case when next_state = 'accepted' then stamp + interval '120 seconds' else recipient_lease_until end,
    ended_at = case when next_state <> 'accepted' then stamp else null end
    where id = entry.id returning * into entry;
  return jsonb_build_object('code','ok','call',to_jsonb(entry),
    'cleanup',case when next_state = 'ended' then jsonb_build_array(entry.id) else '[]'::jsonb end);
end
$$;
revoke all on function public.voicebridge_v3_call(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.voicebridge_v3_call(uuid,text,jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
