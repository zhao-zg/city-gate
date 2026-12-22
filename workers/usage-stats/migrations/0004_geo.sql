-- Offline geo resolution for usage reports.
-- country/region/city remain the raw Cloudflare request.cf values; geo_* holds
-- the preferred result (ip2region for CN IPs, Cloudflare as fallback) and is
-- refreshed on every report.

ALTER TABLE installations ADD COLUMN geo_country TEXT;
ALTER TABLE installations ADD COLUMN geo_region TEXT;
ALTER TABLE installations ADD COLUMN geo_city TEXT;
ALTER TABLE installations ADD COLUMN geo_isp TEXT;
ALTER TABLE installations ADD COLUMN geo_source TEXT;
ALTER TABLE installations ADD COLUMN geo_ip TEXT;
ALTER TABLE installations ADD COLUMN geo_updated_at INTEGER;
