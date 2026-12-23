-- Client-probed public IPv4 reported by the app as an untrusted geo hint.
-- The server keeps its own observed ip / original_ip columns unchanged.

ALTER TABLE installations ADD COLUMN client_ipv4 TEXT;
