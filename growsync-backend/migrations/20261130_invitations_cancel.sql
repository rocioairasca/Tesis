-- Adds auditable cancellation fields to invitations (aditiva, forward-only).
-- Cancelled invitations are soft-deleted: row is kept for audit, token is invalidated.
ALTER TABLE invitations
  ADD COLUMN IF NOT EXISTS cancelled_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_by   UUID REFERENCES users(id) ON DELETE SET NULL;
