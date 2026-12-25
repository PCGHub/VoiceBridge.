#!/usr/bin/env python3
"""Render the fresh VoiceBridge call-side acceptance schema, never migrate live.
Consume only on an independently verified new empty Supabase test project.
No credentials or data are copied; historical migrations remain unchanged.
"""
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]

def render():
    baselines = [ROOT / 'identity/v3_identity_foundation.sql', ROOT / 'identity/v3_messages.sql', ROOT / 'supabase/acceptance/v3-contact-profile-baseline.sql']
    migrations = sorted((ROOT / 'supabase/migrations').glob('*.sql'))
    assert len(migrations) == 9, 'Review the migration inventory before applying this bootstrap'
    paths = [*baselines, *migrations, ROOT / 'supabase/local-migrations/20261214143100_v3_sponsorship_outbox.sql']
    text = """begin;
do $$
begin
  if to_regclass('auth.users') is null or to_regclass('auth.sessions') is null then
    raise exception 'Requires Supabase Auth, not a plain Neon database';
  end if;
  if to_regnamespace('voicebridge_private') is not null or exists (select 1 from pg_tables where schemaname='public' and tablename like 'v3_%') or exists (select 1 from auth.users) then
    raise exception 'Refusing non-empty or shared VoiceBridge database';
  end if;
end
$$;
"""
    for p in paths:
        s = p.read_text()
        s = re.sub(r'(?mi)^begin;\s*\n', '', s, count=1)
        s = re.sub(r'(?mi)^commit;\s*$', '', s, count=1)
        text += f'\n-- Source: {p.relative_to(ROOT)}\n{s.strip()}\n'
    text += """
-- Verify critical authorization boundaries, do not seed any users or PUNs.
do $$
begin
  if exists (select from pg_tables where (schemaname='public' and tablename like 'v3_%' or schemaname='voicebridge_private') and not rowsecurity) then
    raise exception 'Acceptance database contains an unprotected table';
  end if;
  if has_function_privilege('anon','public.v3_claim_sponsorship()','EXECUTE')
     or has_function_privilege('authenticated','public.v3_claim_sponsorship()','EXECUTE')
     or not has_function_privilege('service_role','public.v3_claim_sponsorship()','EXECUTE') then
    raise exception 'Unexpected outbox permission';
  end if;
end
$$;
commit;
"""
    return text

if __name__ == '__main__':
    sys.stdout.write(render())
