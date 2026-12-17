-- Anonymous usage statistics for bible / cx / books.
-- No GPS coordinates, user content, or accounts are stored.
-- Best-effort connection/original-IP metadata is added by migration 0002.
-- The installation key is an Android system ID (scoped to app signing key) on native
-- Android and a generated UUID on the web; it is not a user identity.

CREATE TABLE IF NOT EXISTS installations (
  app TEXT NOT NULL,
  install_id TEXT NOT NULL,
  id_source TEXT NOT NULL DEFAULT 'uuid',
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  first_day TEXT NOT NULL,
  last_day TEXT NOT NULL,
  first_version TEXT,
  last_version TEXT,
  platform TEXT,
  os_name TEXT,
  os_version TEXT,
  device_manufacturer TEXT,
  device_model TEXT,
  webview_version TEXT,
  screen_width INTEGER,
  screen_height INTEGER,
  dpr REAL,
  locale TEXT,
  language TEXT,
  timezone TEXT,
  network TEXT,
  is_native INTEGER,
  is_pwa INTEGER,
  country TEXT,
  region TEXT,
  city TEXT,
  colo TEXT,
  asn INTEGER,
  PRIMARY KEY (app, install_id)
);

CREATE TABLE IF NOT EXISTS daily_usage (
  app TEXT NOT NULL,
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  version TEXT,
  platform TEXT,
  first_report_at INTEGER NOT NULL,
  last_report_at INTEGER NOT NULL,
  active_ms INTEGER NOT NULL DEFAULT 0,
  session_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app, day, install_id)
);

CREATE TABLE IF NOT EXISTS auth_throttle (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  failures INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_daily_day_app ON daily_usage(day, app);
CREATE INDEX IF NOT EXISTS idx_daily_app_install ON daily_usage(app, install_id, day);
CREATE INDEX IF NOT EXISTS idx_inst_first ON installations(app, first_day);
CREATE INDEX IF NOT EXISTS idx_inst_last ON installations(app, last_day);
