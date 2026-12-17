-- Best-effort connection/proxy metadata for reports.
-- ip = address Cloudflare saw; original_ip = forwarded-chain origin when present;
-- is_proxy = 1 when forwarding headers or a corporate-proxy signal are present.
ALTER TABLE installations ADD COLUMN ip TEXT;
ALTER TABLE installations ADD COLUMN original_ip TEXT;
ALTER TABLE installations ADD COLUMN is_proxy INTEGER;

CREATE INDEX IF NOT EXISTS idx_inst_proxy ON installations(app, is_proxy);
