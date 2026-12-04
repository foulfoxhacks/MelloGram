-- MelloControl: moderation of public profiles, reports against them, and an
-- audit log of every MelloID admin action.

-- 'hidden' keeps a profile out of public view until an admin restores it.
-- The owner still sees and can edit it.
ALTER TABLE profiles ADD COLUMN moderation TEXT NOT NULL DEFAULT 'ok' CHECK (moderation IN ('ok', 'hidden'));

CREATE TABLE IF NOT EXISTS profile_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  reporter_telegram_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('spam', 'scam', 'impersonation', 'abuse', 'illegal', 'other')),
  detail TEXT NOT NULL DEFAULT '' CHECK (length(detail) <= 500),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS profile_reports_open ON profile_reports (status, created_at);
CREATE INDEX IF NOT EXISTS profile_reports_slug ON profile_reports (slug, status);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_telegram_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_audit_at ON admin_audit (at);
