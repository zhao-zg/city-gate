-- 热更新观测：按统计日汇总各安装的热更活动计数（与 open 上报分开存储）
CREATE TABLE IF NOT EXISTS hot_update_daily (
  app TEXT NOT NULL,
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  app_version TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  content_checks INTEGER NOT NULL DEFAULT 0,
  content_updates INTEGER NOT NULL DEFAULT 0,
  content_failures INTEGER NOT NULL DEFAULT 0,
  shell_checks INTEGER NOT NULL DEFAULT 0,
  shell_installs INTEGER NOT NULL DEFAULT 0,
  shell_failures INTEGER NOT NULL DEFAULT 0,
  shell_rollbacks INTEGER NOT NULL DEFAULT 0,
  shell_version TEXT NOT NULL DEFAULT '',
  content_version TEXT NOT NULL DEFAULT '',
  storage_bytes INTEGER NOT NULL DEFAULT 0,
  shell_pending INTEGER NOT NULL DEFAULT 0,
  first_report_at INTEGER NOT NULL,
  last_report_at INTEGER NOT NULL,
  PRIMARY KEY (app, day, install_id)
);

CREATE INDEX IF NOT EXISTS idx_hot_update_daily_day ON hot_update_daily(day);

-- 安装表仅保存最近一次 hot 上报的关键状态（当前壳/内容版本、存储占用、是否有待确认升级）
ALTER TABLE installations ADD COLUMN hot_shell_version TEXT NOT NULL DEFAULT '';
ALTER TABLE installations ADD COLUMN hot_content_version TEXT NOT NULL DEFAULT '';
ALTER TABLE installations ADD COLUMN hot_storage_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE installations ADD COLUMN hot_shell_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE installations ADD COLUMN hot_last_report_at INTEGER;
