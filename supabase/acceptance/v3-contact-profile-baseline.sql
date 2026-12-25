-- Fresh, dedicated Phase 6 acceptance project only. Schema-only baseline
-- reconstructed from public catalog metadata; no existing account rows copied.
create table public.v3_contacts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  contact_pun text not null check (contact_pun ~ '^[1-9][0-9]{9}$'),
  contact_name text not null check (char_length(contact_name) between 1 and 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id,contact_pun)
);
create table public.v3_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 100),
  avatar_path text,
  ringtone text not null default '460',
  message_font text not null default 'system-ui',
  message_color text not null default 'blue',
  message_text_size text not null default 'normal',
  vibration_enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.v3_contacts enable row level security;
alter table public.v3_profiles enable row level security;
revoke all on public.v3_contacts, public.v3_profiles from public,anon,authenticated,service_role;
grant select,insert,update,delete on public.v3_contacts, public.v3_profiles to authenticated;
grant select,insert,update,delete,references,trigger,truncate on public.v3_contacts, public.v3_profiles to service_role;
create policy v3_contacts_owner_access on public.v3_contacts for all to authenticated
  using (user_id = (select auth.uid()) and (select auth.jwt()->>'client_id') is null)
  with check (user_id = (select auth.uid()) and (select auth.jwt()->>'client_id') is null);
create policy v3_profiles_owner_access on public.v3_profiles for all to authenticated
  using (user_id = (select auth.uid()) and (select auth.jwt()->>'client_id') is null)
  with check (user_id = (select auth.uid()) and (select auth.jwt()->>'client_id') is null);
