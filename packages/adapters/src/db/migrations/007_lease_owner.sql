-- Lease fencing: every IN_PROGRESS reservation records the fencing token of the executor that holds it.
-- putIfAbsent and the lease takeover (UPDATE ... WHERE lease_until < now()) set it; the heartbeat renews the
-- lease only WHERE lease_owner = $me, and completion only succeeds
--   WHERE status = 'IN_PROGRESS' AND lease_owner = $me
-- so an executor that lost its lease (slow but alive) can never overwrite the outcome of the one that took over.
-- Rows reserved before this migration have no owner; a takeover assigns one.
ALTER TABLE idempotency_keys ADD COLUMN IF NOT EXISTS lease_owner TEXT;
