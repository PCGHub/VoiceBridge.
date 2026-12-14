-- Apply after the staged outbox migration in a disposable database.
begin;
do $$
declare
  actor constant uuid := '93000000-0000-4000-8000-000000000001';
  peer constant uuid := '93000000-0000-4000-8000-000000000002';
  fixture_call uuid;
  old_revision bigint;
  new_revision bigint;
  terminal_state text;
begin
  if has_function_privilege('authenticated','public.v3_claim_sponsorship()','execute')
    or has_function_privilege('anon','public.v3_ack_sponsorship(uuid,bigint)','execute') then
    raise exception 'Browser can access sponsorship outbox';
  end if;
  insert into auth.users(id) values (actor),(peer);
  foreach terminal_state in array array['accepted','declined','cancelled','ended','missed'] loop
    fixture_call := gen_random_uuid();
    insert into public.v3_calls(id,caller_id,recipient_id,state,mode,expires_at)
      values(fixture_call,actor,peer,'ringing','normal',clock_timestamp()+interval '1 minute');
    select revision into strict old_revision from public.v3_claim_sponsorship() c where c.call_id =fixture_call;
    if exists(select from public.v3_claim_sponsorship() c where c.call_id =fixture_call) then
      raise exception 'Duplicate claim during lease';
    end if;
    begin
      update public.v3_calls set state=terminal_state where id=fixture_call;
      raise exception 'fixture interrupted transaction';
    exception when raise_exception then
      if sqlerrm <> 'fixture interrupted transaction' then raise; end if;
    end;
    if (select o.revision from public.v3_sponsorship_outbox o where o.call_id=fixture_call) <> old_revision
      or (select state from public.v3_calls where id=fixture_call) <> 'ringing' then
      raise exception 'Interrupted transaction left a partial update';
    end if;
    update public.v3_calls set state=terminal_state where id=fixture_call;
    perform public.v3_ack_sponsorship(fixture_call,old_revision);
    select revision into strict new_revision from public.v3_claim_sponsorship() c
      where c.call_id =fixture_call and c.operation = 'cancel';
    if new_revision <= old_revision then raise exception 'Stale ACK lost terminal event'; end if;
    update public.v3_sponsorship_outbox o set retry_at=clock_timestamp() where o.call_id=fixture_call;
    if not exists(select from public.v3_claim_sponsorship() c where c.call_id=fixture_call and c.revision=new_revision) then
      raise exception 'Expired claim could not be retried';
    end if;
    perform public.v3_ack_sponsorship(fixture_call,new_revision);
  end loop;
end;
$$;
rollback;
