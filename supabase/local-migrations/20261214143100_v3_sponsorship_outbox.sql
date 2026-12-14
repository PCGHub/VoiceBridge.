-- Dedicated VoiceBridge acceptance database only.
create table public.v3_sponsorship_outbox (
  call_id uuid primary key,
  caller_id uuid not null,
  recipient_id uuid not null,
  expires_at timestamptz not null,
  operation text not null check (operation in ('invite','cancel')),
  revision bigint not null default 1,
  pending boolean not null default true,
  retry_at timestamptz not null default clock_timestamp()
);
alter table public.v3_sponsorship_outbox enable row level security;
revoke all on public.v3_sponsorship_outbox from public, anon, authenticated, service_role;
create index v3_sponsorship_pending on public.v3_sponsorship_outbox (retry_at) where pending;

create function public.v3_capture_sponsorship() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  if new.mode <> 'normal' then return new; end if;
  if tg_op = 'UPDATE' and old.state = new.state then return new; end if;
  insert into public.v3_sponsorship_outbox (call_id, caller_id, recipient_id, expires_at, operation)
    values (new.id, new.caller_id, new.recipient_id, new.expires_at, case when new.state = 'ringing' then 'invite' else 'cancel' end)
    on conflict (call_id) do update
      set operation = 'cancel', revision = v3_sponsorship_outbox.revision + 1,
          pending = true, retry_at = clock_timestamp()
      where v3_sponsorship_outbox.operation = 'invite';
  return new;
end;
$$;
revoke all on function public.v3_capture_sponsorship() from public, anon, authenticated, service_role;
create trigger v3_capture_sponsorship after insert or update of state on public.v3_calls
  for each row execute function public.v3_capture_sponsorship();

-- Claim a short retry window. A crash leaves the row eligible again. Concurrent
-- claims skip locked rows, and acknowledgments are scoped to the exact revision.
create function public.v3_claim_sponsorship() returns setof public.v3_sponsorship_outbox
language sql security definer set search_path = pg_catalog as $$
  with candidates as (
    select call_id from public.v3_sponsorship_outbox
      where (pending and retry_at <= clock_timestamp())
        or (operation = 'invite' and expires_at <= clock_timestamp())
      order by retry_at limit 8 for update skip locked
  )
  update public.v3_sponsorship_outbox o set
    operation = case when o.expires_at <= clock_timestamp() then 'cancel' else o.operation end,
    revision = o.revision + case when o.operation = 'invite' and o.expires_at <= clock_timestamp() then 1 else 0 end,
    retry_at = clock_timestamp() + interval '30 seconds', pending = true
    from candidates c where o.call_id = c.call_id returning o.*;
$$;
create function public.v3_ack_sponsorship(event_call uuid, event_revision bigint) returns void
language sql security definer set search_path = pg_catalog as $$
  update public.v3_sponsorship_outbox set pending = false
    where call_id = event_call and revision = event_revision;
$$;
revoke all on function public.v3_claim_sponsorship(), public.v3_ack_sponsorship(uuid,bigint)
  from public, anon, authenticated;
grant execute on function public.v3_claim_sponsorship(), public.v3_ack_sponsorship(uuid,bigint) to service_role;
