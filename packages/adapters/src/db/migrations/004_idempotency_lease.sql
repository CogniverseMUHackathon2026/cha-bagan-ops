-- Idempotency leases: a reservation (IN_PROGRESS) is held until lease_until, on the database clock so every
-- API instance agrees. If the executor dies mid-action the lease runs out and a later submission with the
-- same key and the same args digest takes the reservation over with one atomic
--   UPDATE ... WHERE status = 'IN_PROGRESS' AND args_digest = $d AND lease_until < now() RETURNING key
-- (exactly one claimant wins; the takeover is appended to replays as {"kind": "lease_recovered"}).
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;

-- Reservations made before leases existed get the default 60 s lease from their last update, so a key left
-- IN_PROGRESS by a dead worker before this migration becomes recoverable too.
UPDATE idempotency_keys
   SET lease_until = updated_at + interval '60 seconds'
 WHERE status = 'IN_PROGRESS' AND lease_until IS NULL;

CREATE INDEX IF NOT EXISTS idempotency_keys_lease_idx ON idempotency_keys (lease_until) WHERE status = 'IN_PROGRESS';
