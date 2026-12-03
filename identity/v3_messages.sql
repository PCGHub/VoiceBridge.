create table public.v3_messages (
id uuid primary key default gen_random_uuid(),
sender_id uuid not null references public.v3_identities(user_id) on delete cascade,
recipient_id uuid not null references public.v3_identities(user_id) on delete cascade,
body text not null check(char_length(body) between 1 and 2000),
created_at timestamptz not null default now(),
check(sender_id<>recipient_id));
create index v3_messages_inbox on public.v3_messages(recipient_id,created_at desc);
create index v3_messages_sent on public.v3_messages(sender_id,created_at desc);
alter table public.v3_messages enable row level security;
revoke all on public.v3_messages from public,anon,authenticated,service_role;
grant select on public.v3_messages to authenticated;
grant select,insert on public.v3_messages to service_role;
create policy v3_message_participants on public.v3_messages for select to authenticated using ((select auth.uid()) in (sender_id,recipient_id) and coalesce((select auth.jwt()->>'is_anonymous'),'false')='false');