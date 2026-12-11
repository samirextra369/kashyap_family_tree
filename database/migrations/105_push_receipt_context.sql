-- NTF-09: safe client context on device receipts (06 s6). Receipts live on notification_dispatches
-- (device_received_at, migration 090), so they follow that table's 90-day retention row.
ALTER TABLE notification_dispatches
  ADD COLUMN IF NOT EXISTS device_app_state VARCHAR(12)
    CHECK (device_app_state IS NULL OR device_app_state IN ('foreground','background','opened')),
  ADD COLUMN IF NOT EXISTS device_opened_at TIMESTAMPTZ;
