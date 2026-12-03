-- Applied to dedicated VoiceBridge database; migration record only.
alter table public.v3_calls add column mode text not null default 'normal' check (mode in ('normal','multilingual'));
