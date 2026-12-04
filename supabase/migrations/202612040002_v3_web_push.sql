begin;

create table voicebridge_private.v3_push_devices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth_key text not null,
  expires_at timestamptz,
  preferences jsonb not null,
  updated_at timestamptz not null default now()
);
create index v3_push_device_owner on voicebridge_private.v3_push_devices(owner_id);
alter table voicebridge_private.v3_push_devices enable row level security;

create table voicebridge_private.v3_push_jobs (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references voicebridge_private.v3_push_devices(id) on delete cascade,
  kind text not null check (kind in ('call', 'missed', 'message')),
  object_id uuid not null,
  available_at timestamptz not null,
  expires_at timestamptz not null,
  attempts int not null default 0,
  lease uuid,
  completed boolean not null default false,
  unique (device_id, kind, object_id)
);
create index v3_push_pending on voicebridge_private.v3_push_jobs(available_at) where not completed;
alter table voicebridge_private.v3_push_jobs enable row level security;
revoke all on voicebridge_private.v3_push_devices, voicebridge_private.v3_push_jobs from public, anon, authenticated;

create function public.v3_push_device(p_owner uuid, p_action text, p_data jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  device voicebridge_private.v3_push_devices%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner::text, 7340));
  select * into device from voicebridge_private.v3_push_devices where endpoint = p_data->>'endpoint';
  if p_action = 'remove' then
    delete from voicebridge_private.v3_push_devices where endpoint = p_data->>'endpoint' and owner_id = p_owner;
    return jsonb_build_object('status', 'ok');
  end if;
  if p_action <> 'register' then return jsonb_build_object('status', 'invalid'); end if;
  if device.id is not null and device.owner_id <> p_owner then return jsonb_build_object('status', 'conflict'); end if;
  delete from voicebridge_private.v3_push_devices where owner_id = p_owner
    and (expires_at <= now() or updated_at < now() - interval '90 days');
  if device.id is null and (select count(*) from voicebridge_private.v3_push_devices where owner_id = p_owner) >= 8 then
    return jsonb_build_object('status', 'limited');
  end if;
  if device.id is not null and device.updated_at > now() - interval '2 seconds' then
    return jsonb_build_object('status', 'limited');
  end if;
  insert into voicebridge_private.v3_push_devices as saved(owner_id, endpoint, p256dh, auth_key, expires_at, preferences)
    values (p_owner, p_data->>'endpoint', p_data->>'p256dh', p_data->>'auth', (p_data->>'expiresAt')::timestamptz, p_data->'preferences')
    on conflict (endpoint) do update set p256dh = excluded.p256dh, auth_key = excluded.auth_key,
      expires_at = excluded.expires_at, preferences = excluded.preferences, updated_at = now()
    where saved.owner_id = excluded.owner_id
    returning * into device;
  return jsonb_build_object('status', case when device.id is null then 'conflict' else 'ok' end);
end $$;

create function voicebridge_private.v3_push_enqueue()
returns trigger language plpgsql security definer set search_path = pg_catalog as $$
begin
  if tg_table_name = 'v3_messages' then
    insert into voicebridge_private.v3_push_jobs(device_id, kind, object_id, available_at, expires_at)
      select id, 'message', new.id, now(), now() + interval '15 minutes' from voicebridge_private.v3_push_devices
      where owner_id = new.recipient_id and preferences->>'message' = 'true';
  elsif new.state = 'ringing' then
    insert into voicebridge_private.v3_push_jobs(device_id, kind, object_id, available_at, expires_at)
      select d.id, event.kind, new.id, event.available_at, event.expires_at
      from voicebridge_private.v3_push_devices d
      cross join lateral (values ('call', now(), new.expires_at),
        ('missed', new.expires_at, new.expires_at + interval '15 minutes')) event(kind, available_at, expires_at)
      where d.owner_id = new.recipient_id and d.preferences->>event.kind = 'true';
  end if;
  return new;
end $$;

create trigger v3_push_message after insert on public.v3_messages
for each row execute function voicebridge_private.v3_push_enqueue();
create trigger v3_push_call after insert on public.v3_calls
for each row execute function voicebridge_private.v3_push_enqueue();

create function public.v3_push_claim(p_object uuid default null)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare result jsonb;
begin
  with selected as (
    select id from voicebridge_private.v3_push_jobs
    where not completed and attempts < 4 and available_at <= now() and expires_at > now()
      and (p_object is null or object_id = p_object)
    order by available_at limit 16 for update skip locked
  ), claimed as (
    update voicebridge_private.v3_push_jobs j
      set attempts = j.attempts + 1, lease = gen_random_uuid(), available_at = now() + interval '25 seconds'
    from selected where j.id = selected.id returning j.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', j.id, 'lease', j.lease, 'attempts', j.attempts, 'kind', j.kind, 'objectId', j.object_id,
    'expiresAt', j.expires_at, 'owner', d.owner_id, 'endpoint', d.endpoint, 'p256dh', d.p256dh, 'auth', d.auth_key,
    'sound', d.preferences->'sound', 'vibrate', d.preferences->'vibrate',
    'pun', peer.pun,
    'preview', case when j.kind = 'message' and d.preferences->>'preview' = 'true' then left(m.body, 100) end,
    'deliver', coalesce(d.preferences->>j.kind = 'true' and (d.expires_at is null or d.expires_at > now())
      and d.updated_at > now() - interval '90 days' and (case j.kind
      when 'call' then c.state = 'ringing' and c.expires_at > now()
      when 'missed' then c.state = 'missed' or (c.state = 'ringing' and c.expires_at <= now())
      when 'message' then m.id is not null end), false)
  )), '[]'::jsonb) into result
  from claimed j join voicebridge_private.v3_push_devices d on d.id = j.device_id
  left join public.v3_calls c on j.kind <> 'message' and c.id = j.object_id and c.recipient_id = d.owner_id
  left join public.v3_messages m on j.kind = 'message' and m.id = j.object_id and m.recipient_id = d.owner_id
  left join public.v3_identities peer on peer.user_id = coalesce(c.caller_id, m.sender_id);
  return result;
end $$;

create function public.v3_push_finish(p_id uuid, p_lease uuid, p_result text, p_delay integer)
returns void language plpgsql security definer set search_path = pg_catalog as $$
declare device uuid;
begin
  if p_result = 'invalid' then
    select device_id into device from voicebridge_private.v3_push_jobs where id = p_id and lease = p_lease for update;
    delete from voicebridge_private.v3_push_devices where id = device;
  else
    update voicebridge_private.v3_push_jobs
      set completed = p_result <> 'retry' or attempts >= 4, lease = null,
          available_at = now() + make_interval(secs => greatest(1, least(p_delay, 300)))
      where id = p_id and lease = p_lease;
  end if;
end $$;

create function public.v3_push_prune()
returns void language sql security definer set search_path = pg_catalog as $$
  delete from voicebridge_private.v3_push_jobs where expires_at <= now();
  delete from voicebridge_private.v3_push_devices where expires_at <= now() or updated_at < now() - interval '90 days';
$$;

revoke all on function public.v3_push_device(uuid,text,jsonb), public.v3_push_claim(uuid),
  public.v3_push_finish(uuid,uuid,text,integer), public.v3_push_prune() from public, anon, authenticated;
grant execute on function public.v3_push_device(uuid,text,jsonb), public.v3_push_claim(uuid),
  public.v3_push_finish(uuid,uuid,text,integer), public.v3_push_prune() to service_role;
notify pgrst, 'reload schema';
commit;
