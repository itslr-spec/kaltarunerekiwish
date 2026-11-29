-- Шаг 2: вишлисты и желания.
-- visibility: 'private' — видит только владелец, 'members' — видят все, кто есть на сайте.

CREATE TABLE wishlists (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       TEXT    NOT NULL,
  description TEXT,
  visibility  TEXT    NOT NULL DEFAULT 'members' CHECK (visibility IN ('private', 'members')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_wishlists_owner ON wishlists(owner_id);

-- priority: 1 — очень хочу, 2 — хочу, 3 — было бы неплохо.
CREATE TABLE wishes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  wishlist_id INTEGER NOT NULL REFERENCES wishlists(id) ON DELETE CASCADE,
  title       TEXT    NOT NULL,
  url         TEXT,
  price       REAL,
  currency    TEXT    NOT NULL DEFAULT '₽',
  priority    INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  note        TEXT,
  image_url   TEXT,
  received    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_wishes_list ON wishes(wishlist_id);
CREATE INDEX idx_wishes_created ON wishes(created_at);
