-- Both the outbox join and its exact-one-row check look up all present mappings.
-- Do not restrict the index to policy-verified rows: unverified duplicates must still count.
do $migration$
begin
  perform set_config('lock_timeout', '2s', true);
  create index tracker_rows_present_invoice_identity
    on ar_private.tracker_rows (region, hotel, account_id, invoice_id)
    where present;
end
$migration$;
