-- fpl-project: three runs a night (04:00, 05:00, 06:00 UTC) instead of one.
--
-- FPL intermittently answers our requests with a 403 (18 of ~1400 runs between
-- July and December 2026). With one run a day, a single refusal left the app on
-- day-old projections; on 30 and 31 December it happened two nights running and
-- served pre-GW18 numbers into the GW19 deadline.
--
-- fetchJson now retries a 403 too, but the block may cover a whole invocation, in
-- which case only a separate run helps: no recorded 403 was followed by another
-- failed run. Repeats are safe, as each upserts the same (player_id, gw) rows and
-- skips gameweeks whose deadline has passed.
--
-- Only the schedule changes. cron.schedule upserts by job name, so the command is
-- repeated verbatim from 20260726120000. Do NOT unschedule first.

select cron.schedule(
  'fpl-project',
  '0 4-6 * * *',
  $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url')
               || '/functions/v1/fpl-project',
    headers := jsonb_build_object(
      'Authorization',   'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_anon_key'),
      'x-ingest-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'ingest_shared_secret'),
      'Content-Type',    'application/json'
    ),
    body    := '{}'::jsonb
  );
  $$
);
