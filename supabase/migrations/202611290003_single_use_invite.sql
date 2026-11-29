begin;
alter function public.voicebridge_room(text, jsonb) rename to voicebridge_room_v2_baseline;
revoke all on function public.voicebridge_room_v2_baseline(text, jsonb) from public, anon, authenticated, service_role;

create function public.voicebridge_room(op text, args jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  room_id uuid;
  result jsonb;
begin
  if op in ('check', 'join') and args->'singleUse' = 'true'::jsonb then
    select r.id into room_id from voicebridge_private.rooms r
      where r.invite_hash = args->>'inviteHash' for update;
    if room_id is not null and
       exists (select from voicebridge_private.members m where m.room = room_id and m.role = 'guest') and
       not exists (select from voicebridge_private.members m where m.room = room_id and m.role = 'guest'
         and m.left_at is null and m.lease_until > clock_timestamp()) then
      -- Apply the normal rate and expiration path, including pending provider cleanup.
      result := public.voicebridge_room_v2_baseline('check', args);
      if result->>'code' = 'ok' then return result || '{"code":"gone"}'::jsonb; end if;
      return result;
    end if;
  end if;
  return public.voicebridge_room_v2_baseline(op, args);
end
$$;
revoke all on function public.voicebridge_room(text, jsonb) from public, anon, authenticated;
grant execute on function public.voicebridge_room(text, jsonb) to service_role;
notify pgrst, 'reload schema';
commit;
