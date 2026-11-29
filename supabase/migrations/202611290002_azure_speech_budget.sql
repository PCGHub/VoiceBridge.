begin;
create table voicebridge_private.azure_budget (
  id integer primary key check (id = 1),
  month text,
  seconds integer not null default 0,
  characters integer not null default 0,
  lease uuid,
  deadline timestamptz
);
alter table voicebridge_private.azure_budget enable row level security;
insert into voicebridge_private.azure_budget(id) values (1);

create function public.voicebridge_azure_budget(lease_id uuid, audio_seconds integer)
returns text language plpgsql security definer set search_path = pg_catalog as $$
declare
  budget voicebridge_private.azure_budget%rowtype;
  month_key text := to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM');
begin
  if lease_id is null or audio_seconds is null or audio_seconds < 0 or audio_seconds > 6 then
    raise exception 'Invalid speech budget operation';
  end if;
  if audio_seconds = 0 then
    update voicebridge_private.azure_budget set lease = null, deadline = null where lease = lease_id;
    return 'ok';
  end if;
  select * into strict budget from voicebridge_private.azure_budget where id = 1 for update;
  if budget.deadline > clock_timestamp() then return 'busy'; end if;
  if budget.month is distinct from month_key then
    budget.seconds := 0;
    budget.characters := 0;
  end if;
  if budget.seconds + audio_seconds > 14400 or budget.characters + 400 > 400000 then
    return 'quota';
  end if;
  update voicebridge_private.azure_budget set month = month_key, seconds = budget.seconds + audio_seconds,
    characters = budget.characters + 400, lease = lease_id, deadline = clock_timestamp() + interval '25 seconds'
    where id = 1;
  return 'ok';
end
$$;
revoke all on function public.voicebridge_azure_budget(uuid, integer) from public, anon, authenticated;
grant execute on function public.voicebridge_azure_budget(uuid, integer) to service_role;
notify pgrst, 'reload schema';
commit;
