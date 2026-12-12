ALTER TABLE events
  ADD COLUMN IF NOT EXISTS announcement_tweet TEXT;
