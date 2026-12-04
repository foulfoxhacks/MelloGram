-- MelloZone: community profiles that sit on top of Telegram groups and
-- channels. Telegram stays authoritative for the chats themselves; these
-- tables only hold the directory entry, MelloGram-side roles, announcements,
-- reports and a log of what managers did.

CREATE TABLE IF NOT EXISTS communities (
  slug TEXT PRIMARY KEY CHECK (length(slug) BETWEEN 3 AND 32),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 600),
  icon_url TEXT,
  banner_url TEXT,
  categories TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '[]',
  rules TEXT NOT NULL DEFAULT '' CHECK (length(rules) <= 4000),
  links TEXT NOT NULL DEFAULT '[]',
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'unlisted')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden')),
  featured INTEGER NOT NULL DEFAULT 0,
  owner_telegram_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS communities_listing ON communities (visibility, status, updated_at);
CREATE INDEX IF NOT EXISTS communities_owner ON communities (owner_telegram_id);

-- Telegram chats linked to a community. A link is only stored after the Bot
-- API listed the person linking it as the chat's creator or an admin.
CREATE TABLE IF NOT EXISTS community_chats (
  slug TEXT NOT NULL REFERENCES communities (slug) ON DELETE CASCADE,
  username TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('group', 'channel')),
  title TEXT NOT NULL DEFAULT '',
  member_count INTEGER,
  verified_by TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  PRIMARY KEY (slug, username)
);
CREATE INDEX IF NOT EXISTS community_chats_username ON community_chats (username);

CREATE TABLE IF NOT EXISTS community_roles (
  slug TEXT NOT NULL REFERENCES communities (slug) ON DELETE CASCADE,
  telegram_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'moderator', 'manager', 'developer', 'contributor', 'member', 'guest')),
  granted_by TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (slug, telegram_id)
);
CREATE INDEX IF NOT EXISTS community_roles_person ON community_roles (telegram_id);

CREATE TABLE IF NOT EXISTS community_announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL REFERENCES communities (slug) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  body TEXT NOT NULL CHECK (length(body) <= 2000),
  author_telegram_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS community_announcements_slug ON community_announcements (slug, created_at);

CREATE TABLE IF NOT EXISTS community_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL REFERENCES communities (slug) ON DELETE CASCADE,
  reporter_telegram_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('spam', 'scam', 'impersonation', 'abuse', 'illegal', 'other')),
  detail TEXT NOT NULL DEFAULT '' CHECK (length(detail) <= 500),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS community_reports_slug ON community_reports (slug, status);

CREATE TABLE IF NOT EXISTS community_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  actor_telegram_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS community_log_slug ON community_log (slug, at);

-- Page views per day, for community analytics (no visitor data is kept).
CREATE TABLE IF NOT EXISTS community_views (
  slug TEXT NOT NULL,
  day TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (slug, day)
);
