-- Шаг 3: игры из Steam. У желания может быть источник (сейчас только 'steam') и его номер.
-- Скриншоты, трейлеры и описание не копируются в желание: они лежат в кэше и обновляются раз в сутки.

ALTER TABLE wishes ADD COLUMN source TEXT;
ALTER TABLE wishes ADD COLUMN source_id TEXT;

CREATE TABLE game_cache (
  source     TEXT    NOT NULL,
  source_id  TEXT    NOT NULL,
  json       TEXT    NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (source, source_id)
);
