-- The signed Telegram identity shown on the dashboard (name, @username, photo).
-- Filled at sign-in from the verified widget payload or OIDC ID token; never a
-- phone number or session. Older sessions keep NULLs and still work.
ALTER TABLE sessions ADD COLUMN tg_name TEXT;
ALTER TABLE sessions ADD COLUMN tg_username TEXT;
ALTER TABLE sessions ADD COLUMN tg_photo_url TEXT;
