-- Шаг 1.5: дни рождения (только день и месяц, без года) и события админа.

ALTER TABLE users ADD COLUMN birth_day INTEGER;
ALTER TABLE users ADD COLUMN birth_month INTEGER;

-- Таймеры под конкретные даты, например распродажи в Steam.
-- event_date хранится как 'ГГГГ-ММ-ДД'. yearly = 1 — повторяется каждый год.
CREATE TABLE events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT    NOT NULL,
  event_date TEXT    NOT NULL,
  yearly     INTEGER NOT NULL DEFAULT 0,
  color      TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_events_date ON events(event_date);
