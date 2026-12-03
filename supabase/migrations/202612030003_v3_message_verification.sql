begin;

-- The dedicated VoiceBridge database already has identity/v3_messages.sql.
-- Additive migration: existing messages keep null idempotency keys.
alter table public.v3_messages add column if not exists idempotency_key uuid;
create unique index if not exists v3_messages_send_key
  on public.v3_messages(sender_id, idempotency_key) where idempotency_key is not null;
revoke insert on public.v3_messages from service_role;

create or replace function public.v3_message_list(
  p_user uuid, p_before_time timestamptz default null, p_before_id uuid default null
) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id, 'body', m.body, 'created_at', m.created_at,
    'direction', case when m.sender_id = p_user then 'outgoing' else 'incoming' end,
    'peerPun', peer.pun
  ) order by m.created_at desc, m.id desc), '[]'::jsonb)
  from (
    select msg.* from public.v3_messages msg
    where p_user in (msg.sender_id, msg.recipient_id)
      and (p_before_time is null or (msg.created_at, msg.id) < (p_before_time, p_before_id))
    order by msg.created_at desc, msg.id desc limit 101
  ) m
  join public.v3_identities peer
    on peer.user_id = case when m.sender_id = p_user then m.recipient_id else m.sender_id end;
$$;
revoke all on function public.v3_message_list(uuid,timestamptz,uuid) from public, anon, authenticated;
grant execute on function public.v3_message_list(uuid,timestamptz,uuid) to service_role;

create or replace function public.v3_message_send(
  p_sender uuid, p_pun text, p_body text, p_key uuid
) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  peer_id uuid;
  item public.v3_messages%rowtype;
  accepted_at timestamptz;
  result text := 'created';
begin
  if p_sender is null or p_key is null or p_pun is null or p_pun !~ '^[1-9][0-9]{9}$'
    or p_body is null or char_length(p_body) not between 1 and 2000 then
    return jsonb_build_object('status', 'invalid');
  end if;

  -- Serialize rate and replay decisions on the sender, across API instances.
  perform pg_advisory_xact_lock(hashtextextended('v3-message:' || p_sender::text, 0));
  select user_id into peer_id from public.v3_identities where pun = p_pun;
  select * into item from public.v3_messages where sender_id = p_sender and idempotency_key = p_key;
  if found then
    if item.recipient_id is distinct from peer_id or item.body <> p_body then
      return jsonb_build_object('status', 'conflict');
    end if;
    result := 'replayed';
  else
    if not exists(select 1 from public.v3_identities where user_id = p_sender) then
      return jsonb_build_object('status', 'identity_required');
    end if;
    if peer_id is null or peer_id = p_sender then
      return jsonb_build_object('status', 'recipient_unavailable');
    end if;
    accepted_at := clock_timestamp();
    if (select count(*) from (
      select 1 from public.v3_messages
      where sender_id = p_sender and created_at >= accepted_at - interval '1 minute'
      limit 20
    ) recent) >= 20 then
      return jsonb_build_object('status', 'limited');
    end if;
    insert into public.v3_messages (sender_id, recipient_id, body, idempotency_key, created_at)
    values (p_sender, peer_id, p_body, p_key, accepted_at) returning * into item;
  end if;

  return jsonb_build_object('status', result, 'message', jsonb_build_object(
    'id', item.id, 'body', item.body, 'created_at', item.created_at,
    'direction', 'outgoing', 'peerPun', p_pun
  ));
end;
$$;
revoke all on function public.v3_message_send(uuid,text,text,uuid) from public, anon, authenticated;
grant execute on function public.v3_message_send(uuid,text,text,uuid) to service_role;

create table if not exists public.v3_verification_challenges (
  id uuid primary key,
  user_id uuid not null references public.v3_identities(user_id) on delete cascade,
  purpose text not null check (purpose ~ '^[a-z][a-z0-9-]{0,47}$'),
  code_digest text check (code_digest ~ '^[0-9a-f]{64}$'),
  sealed_code text check (length(sealed_code) <= 128),
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  attempts smallint not null default 0 check (attempts between 0 and 5),
  consumed_at timestamptz,
  check (expires_at > issued_at),
  check ((code_digest is null) = (sealed_code is null))
);
create index if not exists v3_verification_user_time
  on public.v3_verification_challenges(user_id, issued_at desc);
create index if not exists v3_verification_expires
  on public.v3_verification_challenges(expires_at);
alter table public.v3_verification_challenges enable row level security;
revoke all on public.v3_verification_challenges from public, anon, authenticated, service_role;

create table if not exists public.v3_verification_audit (
  id bigint generated always as identity primary key,
  challenge_id uuid not null,
  event text not null check (event in ('issued','consumed','wrong','expired','locked','replay','superseded')),
  occurred_at timestamptz not null
);
create index if not exists v3_verification_audit_time on public.v3_verification_audit(occurred_at);
create index if not exists v3_verification_audit_challenge on public.v3_verification_audit(challenge_id, event);
alter table public.v3_verification_audit enable row level security;
revoke all on public.v3_verification_audit from public, anon, authenticated, service_role;

create or replace function public.v3_verification_issue(
  p_id uuid, p_user uuid, p_purpose text, p_digest text, p_sealed text
) returns text
language plpgsql security definer set search_path = pg_catalog as $$
declare issued timestamptz;
begin
  if p_id is null or p_user is null or p_purpose is null or p_purpose !~ '^[a-z][a-z0-9-]{0,47}$'
    or p_digest is null or p_digest !~ '^[0-9a-f]{64}$'
    or p_sealed is null or length(p_sealed) not between 1 and 128 then return 'invalid'; end if;
  perform pg_advisory_xact_lock(hashtextextended('v3-verify:' || p_user::text, 0));
  if not exists(select 1 from public.v3_identities where user_id = p_user) then
    return 'recipient_unavailable';
  end if;
  issued := clock_timestamp();
  if exists (select 1 from public.v3_verification_challenges
      where user_id = p_user and issued_at >= issued - interval '1 minute')
    or (select count(*) from (select 1 from public.v3_verification_challenges
      where user_id = p_user and issued_at >= issued - interval '1 hour' limit 6) recent) >= 6 then
    return 'limited';
  end if;

  -- Resend invalidates every still-active code for the same account and purpose.
  with superseded as (
    update public.v3_verification_challenges set code_digest = null, sealed_code = null
    where user_id = p_user and purpose = p_purpose and expires_at > issued and code_digest is not null
    returning id
  )
  insert into public.v3_verification_audit (challenge_id, event, occurred_at)
    select id, 'superseded', issued from superseded;
  insert into public.v3_verification_challenges(id,user_id,purpose,code_digest,sealed_code,issued_at,expires_at)
    values (p_id,p_user,p_purpose,p_digest,p_sealed,issued,issued + interval '5 minutes');
  insert into public.v3_verification_audit(challenge_id,event,occurred_at) values (p_id,'issued',issued);
  return 'issued';
end;
$$;
revoke all on function public.v3_verification_issue(uuid,uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.v3_verification_issue(uuid,uuid,text,text,text) to service_role;

create or replace function public.v3_verification_inbox(p_user uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'purpose', c.purpose, 'sealedCode', c.sealed_code, 'expiresAt', c.expires_at
  ) order by c.issued_at desc), '[]'::jsonb)
  from public.v3_verification_challenges c
  where c.user_id = p_user and c.expires_at > statement_timestamp() and c.sealed_code is not null;
$$;
revoke all on function public.v3_verification_inbox(uuid) from public, anon, authenticated;
grant execute on function public.v3_verification_inbox(uuid) to service_role;

create or replace function public.v3_verification_consume(p_id uuid, p_user uuid, p_purpose text, p_digest text)
returns text
language plpgsql security definer set search_path = pg_catalog as $$
declare
  challenge public.v3_verification_challenges%rowtype;
  result text;
  checked_at timestamptz;
begin
  if p_digest is null or p_digest !~ '^[0-9a-f]{64}$' then return 'invalid'; end if;
  select * into challenge from public.v3_verification_challenges
    where id = p_id and user_id = p_user and purpose = p_purpose for update;
  if not found then return 'invalid'; end if;
  checked_at := clock_timestamp();

  if challenge.consumed_at is not null then
    result := 'replay';
  elsif challenge.expires_at <= checked_at then
    result := 'expired';
    if challenge.code_digest is not null then
      update public.v3_verification_challenges set code_digest = null, sealed_code = null where id = p_id;
    end if;
  elsif challenge.attempts >= 5 then
    result := 'locked';
  elsif challenge.code_digest is null then
    return 'invalid';
  elsif challenge.code_digest = p_digest then
    result := 'consumed';
    update public.v3_verification_challenges
      set consumed_at = checked_at, code_digest = null, sealed_code = null where id = p_id;
  else
    result := case when challenge.attempts = 4 then 'locked' else 'wrong' end;
    update public.v3_verification_challenges set
      attempts = challenge.attempts + 1,
      code_digest = case when result = 'locked' then null else code_digest end,
      sealed_code = case when result = 'locked' then null else sealed_code end
      where id = p_id;
  end if;

  -- Log only the first occurrence of a terminal failure. Never store a code or token.
  insert into public.v3_verification_audit(challenge_id,event,occurred_at)
    select p_id,result,checked_at where result in ('wrong','consumed')
      or not exists(select 1 from public.v3_verification_audit where challenge_id = p_id and event = result);
  return result;
end;
$$;
revoke all on function public.v3_verification_consume(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.v3_verification_consume(uuid,uuid,text,text) to service_role;

create or replace function public.v3_verification_cleanup() returns void
language plpgsql security definer set search_path = pg_catalog as $$
declare cutoff timestamptz := clock_timestamp();
begin
  update public.v3_verification_challenges set code_digest = null, sealed_code = null
    where expires_at <= cutoff and code_digest is not null;
  delete from public.v3_verification_challenges where expires_at <= cutoff - interval '1 day';
  delete from public.v3_verification_audit where occurred_at <= cutoff - interval '30 days';
end;
$$;
revoke all on function public.v3_verification_cleanup() from public, anon, authenticated;
grant execute on function public.v3_verification_cleanup() to service_role;

commit;
