-- Badges MelloID awards (as opposed to the collectible badges people add to
-- their own profile), and when each profile was first created.
CREATE TABLE IF NOT EXISTS issued_badges (
  owner_telegram_id TEXT NOT NULL,
  badge_key TEXT NOT NULL CHECK (length(badge_key) BETWEEN 1 AND 32),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 48),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 160),
  issued_by TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  PRIMARY KEY (owner_telegram_id, badge_key)
);

ALTER TABLE profiles ADD COLUMN created_at TEXT;
UPDATE profiles SET created_at = updated_at WHERE created_at IS NULL;
