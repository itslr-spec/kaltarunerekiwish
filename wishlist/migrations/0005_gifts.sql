-- Шаг 4: «Я подарю это» и складчина.
-- ВАЖНО: владелец списка эти данные не видит, сервер не отдаёт их ему ни в каком виде.

-- Одна бронь на желание (wish_id — первичный ключ, поэтому занять дважды нельзя).
-- mode = 'solo' — один человек дарит сам, 'group' — складчина, её начал user_id.
CREATE TABLE reservations (
  wish_id    INTEGER PRIMARY KEY REFERENCES wishes(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode       TEXT    NOT NULL CHECK (mode IN ('solo', 'group')),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_reservations_user ON reservations(user_id);

-- Участники складчины. amount — сколько человек готов вложить (необязательно).
CREATE TABLE contributions (
  wish_id    INTEGER NOT NULL REFERENCES wishes(id) ON DELETE CASCADE,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount     REAL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (wish_id, user_id)
);
CREATE INDEX idx_contributions_user ON contributions(user_id);
