begin;

create schema if not exists voicebridge_private;
revoke all on schema voicebridge_private from public, anon, authenticated;

-- Phase 2 was originally applied outside the committed migration stream.
-- Preserve the existing table and data on deployed projects; create it for fresh installs.
create table if not exists public.v3_identities (
  user_id uuid primary key references auth.users(id) on delete cascade,
  pun text not null unique check (pun ~ '^[1-9][0-9]{9}$'),
  created_at timestamptz not null default now()
);
alter table public.v3_identities enable row level security;

-- Registry has no link to an account, email, phone, or profile. Account deletion
-- cascades to the active identity while leaving its number unavailable forever.
create table voicebridge_private.v3_pun_registry (
  pun text primary key check (pun ~ '^[1-9][0-9]{9}$')
);
alter table voicebridge_private.v3_pun_registry enable row level security;
revoke all on voicebridge_private.v3_pun_registry from public, anon, authenticated, service_role;
insert into voicebridge_private.v3_pun_registry (pun) select pun from public.v3_identities;
alter table public.v3_identities
  add constraint v3_identity_registered_pun foreign key (pun) references voicebridge_private.v3_pun_registry(pun);

create function voicebridge_private.v3_pun_immutable()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if tg_op = 'UPDATE' then
    if old.user_id is distinct from new.user_id or old.pun is distinct from new.pun then
      raise exception 'An issued identity is immutable' using errcode = '23514';
    end if;
  else
    insert into voicebridge_private.v3_pun_registry(pun) values (new.pun);
  end if;
  return new;
end;
$$;
revoke all on function voicebridge_private.v3_pun_immutable() from public, anon, authenticated, service_role;
create trigger v3_protect_issued_pun before insert or update on public.v3_identities
  for each row execute function voicebridge_private.v3_pun_immutable();

create function public.v3_first_party_session()
returns boolean
language sql
stable
security definer
set search_path = pg_catalog
as $$
  select exists (
    select 1
    from auth.sessions s
    join auth.users u on u.id = s.user_id
    where (select auth.jwt()->>'role') = 'authenticated'
      and (select auth.jwt()->>'is_anonymous') = 'false'
      and not (select auth.jwt() ? 'client_id')
      and (select auth.uid()) = u.id
      and s.id = case
        when (select auth.jwt()->>'session_id') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        then (select auth.jwt()->>'session_id')::uuid end
      and (s.not_after is null or s.not_after > now())
      and not u.is_anonymous
      and (u.email_confirmed_at is not null or u.phone_confirmed_at is not null)
  );
$$;
revoke all on function public.v3_first_party_session() from public, anon, authenticated, service_role;
grant execute on function public.v3_first_party_session() to authenticated;

revoke all on public.v3_identities from public, anon, authenticated, service_role;
grant select on public.v3_identities to authenticated, service_role;
drop policy if exists v3_read_own_identity on public.v3_identities;
create policy v3_read_own_identity on public.v3_identities for select to authenticated
  using ((select auth.uid()) = user_id);
-- Restrictive policies complement rather than loosen any previously applied policies.
do $$
declare
  target text;
begin
  foreach target in array array['v3_identities','v3_calls','v3_messages','v3_contacts'] loop
    if to_regclass(format('public.%I', target)) is not null then
      execute format('create policy v3_native_session_required on public.%I as restrictive for all to authenticated
        using ((select public.v3_first_party_session())) with check ((select public.v3_first_party_session()))', target);
    end if;
  end loop;
end;
$$;

create function public.v3_allocate_pun(requester uuid, candidate text)
returns text
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  assigned text;
begin
  if not exists (
    select 1 from auth.users where id = requester and not is_anonymous
      and (email_confirmed_at is not null or phone_confirmed_at is not null)
    for key share
  ) then
    raise exception 'Verified account required' using errcode = '42501';
  end if;

  -- Repeated and concurrent allocations for this user return the same persisted number.
  perform pg_advisory_xact_lock(hashtextextended('voicebridge-pun:' || requester::text, 0));
  select pun into assigned from public.v3_identities where user_id = requester;
  if found then return assigned; end if;
  if candidate is null or candidate !~ '^[1-9][0-9]{9}$' then
    raise exception 'Invalid PUN candidate' using errcode = '22023';
  end if;

  begin
    insert into public.v3_identities(user_id, pun) values (requester, candidate)
      returning pun into assigned;
  exception when unique_violation then
    return null;
  end;
  return assigned;
end;
$$;
revoke all on function public.v3_allocate_pun(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.v3_allocate_pun(uuid, text) to service_role;

create table voicebridge_private.v3_lookup_rate (
  user_id uuid primary key references auth.users(id) on delete cascade,
  minute_bucket bigint not null,
  day_bucket bigint not null,
  minute_count integer not null,
  day_count integer not null
);
alter table voicebridge_private.v3_lookup_rate enable row level security;
revoke all on voicebridge_private.v3_lookup_rate from public, anon, authenticated, service_role;

create function public.v3_lookup_identity(requester uuid, number text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  t double precision := extract(epoch from now());
  minute bigint := floor(t / 60);
  day bigint := floor(t / 86400);
  recent integer;
  today integer;
begin
  if not exists (select 1 from public.v3_identities where user_id = requester) then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if number is null or number !~ '^[1-9][0-9]{9}$' then
    raise exception 'Invalid PUN' using errcode = '22023';
  end if;
  insert into voicebridge_private.v3_lookup_rate as r
      (user_id, minute_bucket, day_bucket, minute_count, day_count)
    values (requester, minute, day, 1, 1)
    on conflict (user_id) do update set
      minute_count = case when r.minute_bucket = excluded.minute_bucket then least(r.minute_count + 1, 21) else 1 end,
      day_count = case when r.day_bucket = excluded.day_bucket then least(r.day_count + 1, 121) else 1 end,
      minute_bucket = excluded.minute_bucket,
      day_bucket = excluded.day_bucket
    returning minute_count, day_count into recent, today;
  if recent > 20 or today > 120 then
    return jsonb_build_object('status', 'rate');
  end if;

  if exists (select 1 from public.v3_identities where pun = number) then
    return jsonb_build_object('status', 'ok', 'pun', number);
  end if;
  return jsonb_build_object('status', 'unavailable');
end;
$$;
revoke all on function public.v3_lookup_identity(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.v3_lookup_identity(uuid, text) to service_role;

commit;
