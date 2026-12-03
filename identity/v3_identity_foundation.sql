-- Applied to the dedicated VoiceBridge database; do not reapply blindly.
create table public.v3_identities (
 user_id uuid primary key references auth.users(id) on delete cascade,
 pun text not null unique check (pun ~ '^[1-9][0-9]{9}$'),
 created_at timestamptz not null default now()
);
alter table public.v3_identities enable row level security;
revoke all on public.v3_identities from public, anon, authenticated, service_role;
grant select on public.v3_identities to authenticated;
grant select, insert on public.v3_identities to service_role;
create policy v3_read_own_identity on public.v3_identities for select to authenticated using ((select auth.uid()) = user_id and coalesce((select auth.jwt()->>'is_anonymous'),'false') = 'false');
