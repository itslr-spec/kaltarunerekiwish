-- Шаг 1: пользователи, приглашения, сессии, защита от подбора пароля.
-- Время везде хранится как миллисекунды Unix (Date.now()).

CREATE TABLE users (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  username       TEXT    NOT NULL,
  username_lower TEXT    NOT NULL UNIQUE,
  password_hash  TEXT    NOT NULL,
  role           TEXT    NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  theme          TEXT    NOT NULL DEFAULT 'auto',
  accent         TEXT,
  disabled       INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  last_login_at  INTEGER
);

-- Одноразовые ссылки. Сам код нигде не хранится, только его хеш:
-- показать ссылку можно только в момент создания.
-- kind = 'signup' — регистрация нового человека,
-- kind = 'reset'  — сброс пароля для user_id.
CREATE TABLE invites (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash  TEXT    NOT NULL UNIQUE,
  kind       TEXT    NOT NULL CHECK (kind IN ('signup', 'reset')),
  user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
  note       TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  used_by    INTEGER REFERENCES users(id)
);

CREATE TABLE sessions (
  token_hash TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE login_attempts (
  username_lower TEXT    NOT NULL,
  ts             INTEGER NOT NULL
);
CREATE INDEX idx_login_attempts ON login_attempts(username_lower, ts);
