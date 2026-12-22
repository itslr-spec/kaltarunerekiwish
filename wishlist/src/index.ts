import { Hono } from "hono";
import type { Context, Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

type Env = { DB: D1Database; SETUP_TOKEN?: string };
type Role = "admin" | "user";
type User = {
  id: number;
  username: string;
  role: Role;
  theme: string;
  accent: string | null;
  birth_day: number | null;
  birth_month: number | null;
};
type Vars = { user: User | null; sessionHash: string | null };
type AppEnv = { Bindings: Env; Variables: Vars };
type Ctx = Context<AppEnv>;

const THEMES = ["auto", "light", "dark", "midnight", "ocean", "sunset", "sakura", "forest"];
const SESSION_COOKIE = "sid";
const SESSION_MS = 30 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;
const PBKDF2_ITERATIONS = 100_000; // максимум, который разрешает среда Workers

// ---------- Криптография ----------

const enc = new TextEncoder();

function toB64(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
const toB64Url = (input: ArrayBuffer | Uint8Array) =>
  toB64(input).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

function randomToken(bytes = 32): string {
  return toB64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256(s: string): Promise<string> {
  return toB64Url(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function hashPassword(
  password: string,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16)),
  iterations: number = PBKDF2_ITERATIONS,
): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    256,
  );
  return `pbkdf2$${iterations}$${toB64(salt)}$${toB64(bits)}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, iter, salt] = stored.split("$");
  if (alg !== "pbkdf2" || !iter || !salt) return false;
  const calc = await hashPassword(password, fromB64(salt), Number(iter));
  return timingSafeEqual(calc, stored);
}

// ---------- Вспомогательное ----------

const str = (v: unknown): string => (typeof v === "string" ? v : "");

async function readBody(c: Ctx): Promise<Record<string, unknown>> {
  try {
    const v = await c.req.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// День и месяц рождения. 2000 — високосный год, поэтому 29 февраля допустимо.
function parseBirthday(day: unknown, month: unknown): { day: number; month: number } | null {
  const d = Number(day);
  const m = Number(month);
  if (!Number.isInteger(d) || !Number.isInteger(m) || m < 1 || m > 12 || d < 1) return null;
  const t = new Date(Date.UTC(2000, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? { day: d, month: m } : null;
}

function validIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2100) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

const USERNAME_RE = /^[\p{L}\p{N}_.-]{3,24}$/u;

function checkUsername(name: string): string | null {
  return USERNAME_RE.test(name)
    ? null
    : "Ник: от 3 до 24 символов — буквы, цифры, «_», «.» или «-».";
}
function checkPassword(pw: string): string | null {
  if (pw.length < 8) return "Пароль должен быть не короче 8 символов.";
  if (pw.length > 128) return "Пароль слишком длинный (максимум 128 символов).";
  return null;
}

async function startSession(c: Ctx, userId: number): Promise<void> {
  const token = randomToken(32);
  const now = Date.now();
  await c.env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(await sha256(token), userId, now, now + SESSION_MS)
    .run();
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_MS / 1000,
  });
}

type InviteRow = { id: number; kind: "signup" | "reset"; user_id: number | null };

async function findInvite(db: D1Database, code: unknown): Promise<InviteRow | null> {
  if (typeof code !== "string" || code.length < 10 || code.length > 100) return null;
  return db
    .prepare(
      "SELECT id, kind, user_id FROM invites WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?",
    )
    .bind(await sha256(code), Date.now())
    .first<InviteRow>();
}

// Занять приглашение одним атомарным запросом: так одну ссылку нельзя использовать дважды.
async function claimInvite(db: D1Database, id: number): Promise<boolean> {
  const r = await db
    .prepare("UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL")
    .bind(Date.now(), id)
    .run();
  return r.meta.changes === 1;
}

async function createInvite(
  db: D1Database,
  kind: "signup" | "reset",
  createdBy: number,
  ttlMs: number,
  userId: number | null = null,
  note: string | null = null,
): Promise<{ id: number; code: string }> {
  const code = randomToken(24);
  const now = Date.now();
  const r = await db
    .prepare(
      "INSERT INTO invites (code_hash, kind, user_id, note, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(await sha256(code), kind, userId, note, createdBy, now, now + ttlMs)
    .run();
  return { id: Number(r.meta.last_row_id), code };
}

const inviteUrl = (c: Ctx, code: string) => `${new URL(c.req.url).origin}/#/invite/${code}`;

// ---------- Приложение и общий слой ----------

const app = new Hono<AppEnv>();

app.use("/api/*", async (c, next) => {
  c.set("user", null);
  c.set("sessionHash", null);

  // Защита от межсайтовых запросов: чужой Origin и не-JSON тело отклоняем.
  const origin = c.req.header("origin");
  if (origin) {
    let sameHost = false;
    try {
      sameHost = new URL(origin).host === new URL(c.req.url).host;
    } catch {
      /* некорректный Origin */
    }
    if (!sameHost) return c.json({ error: "Запрос отклонён." }, 403);
  }
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    if (!(c.req.header("content-type") ?? "").includes("application/json")) {
      return c.json({ error: "Неверный формат запроса." }, 400);
    }
  }

  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const hash = await sha256(token);
    const row = await c.env.DB.prepare(
      `SELECT u.id, u.username, u.role, u.theme, u.accent, u.birth_day, u.birth_month
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0`,
    )
      .bind(hash, Date.now())
      .first<User>();
    if (row) {
      c.set("user", row);
      c.set("sessionHash", hash);
    }
  }

  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "Внутренняя ошибка сервера." }, 500);
});

// ---------- Первый запуск: создание администратора ----------

app.post("/api/setup", async (c) => {
  const b = await readBody(c);
  const total = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>();
  if (!total || total.n > 0) return c.json({ error: "Настройка уже выполнена." }, 403);
  if (!c.env.SETUP_TOKEN || !timingSafeEqual(str(b.token), c.env.SETUP_TOKEN)) {
    return c.json({ error: "Неверный код настройки." }, 403);
  }
  const username = str(b.username).trim();
  const password = str(b.password);
  const bad = checkUsername(username) ?? checkPassword(password);
  if (bad) return c.json({ error: bad }, 400);

  const r = await c.env.DB.prepare(
    "INSERT INTO users (username, username_lower, password_hash, role, created_at, last_login_at) VALUES (?, ?, ?, 'admin', ?, ?)",
  )
    .bind(username, username.toLowerCase(), await hashPassword(password), Date.now(), Date.now())
    .run();
  await startSession(c, Number(r.meta.last_row_id));
  return c.json({ ok: true });
});

// ---------- Вход и выход ----------

app.get("/api/me", (c) => c.json({ user: c.get("user") }));

app.post("/api/login", async (c) => {
  const b = await readBody(c);
  const username = str(b.username).trim();
  const password = str(b.password);
  const lower = username.toLowerCase();
  const now = Date.now();
  const db = c.env.DB;

  await db.batch([
    db.prepare("DELETE FROM login_attempts WHERE ts < ?").bind(now - LOGIN_WINDOW_MS),
    db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
  ]);

  const fails = await db
    .prepare("SELECT COUNT(*) AS n FROM login_attempts WHERE username_lower = ? AND ts > ?")
    .bind(lower, now - LOGIN_WINDOW_MS)
    .first<{ n: number }>();
  if (fails && fails.n >= LOGIN_MAX_FAILS) {
    return c.json({ error: "Слишком много неудачных попыток. Попробуй через 15 минут." }, 429);
  }

  const row = await db
    .prepare("SELECT id, password_hash, disabled FROM users WHERE username_lower = ?")
    .bind(lower)
    .first<{ id: number; password_hash: string; disabled: number }>();

  // Если ника нет, всё равно считаем хеш, чтобы по времени ответа нельзя было угадать, есть ли такой ник.
  const ok = row ? await verifyPassword(password, row.password_hash) : (await hashPassword(password), false);

  if (!row || !ok || row.disabled) {
    await db.prepare("INSERT INTO login_attempts (username_lower, ts) VALUES (?, ?)").bind(lower, now).run();
    return c.json({ error: "Неверный ник или пароль." }, 401);
  }

  await db.batch([
    db.prepare("DELETE FROM login_attempts WHERE username_lower = ?").bind(lower),
    db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(now, row.id),
  ]);
  await startSession(c, row.id);
  return c.json({ ok: true });
});

app.post("/api/logout", async (c) => {
  const hash = c.get("sessionHash");
  if (hash) await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(hash).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

// ---------- Приглашения (публичная часть) ----------

app.get("/api/invite/:code", async (c) => {
  const inv = await findInvite(c.env.DB, c.req.param("code"));
  if (!inv) return c.json({ error: "Ссылка недействительна или уже использована." }, 404);
  let username: string | null = null;
  if (inv.kind === "reset" && inv.user_id) {
    const u = await c.env.DB.prepare("SELECT username FROM users WHERE id = ?")
      .bind(inv.user_id)
      .first<{ username: string }>();
    username = u?.username ?? null;
  }
  return c.json({ kind: inv.kind, username });
});

app.post("/api/register", async (c) => {
  const b = await readBody(c);
  const username = str(b.username).trim();
  const password = str(b.password);
  const bad = checkUsername(username) ?? checkPassword(password);
  if (bad) return c.json({ error: bad }, 400);

  const birthday = parseBirthday(b.birth_day, b.birth_month);
  if (!birthday) return c.json({ error: "Укажи день и месяц рождения." }, 400);

  const db = c.env.DB;
  const inv = await findInvite(db, b.code);
  if (!inv || inv.kind !== "signup") {
    return c.json({ error: "Ссылка недействительна или уже использована." }, 404);
  }

  const taken = await db.prepare("SELECT 1 AS x FROM users WHERE username_lower = ?")
    .bind(username.toLowerCase())
    .first();
  if (taken) return c.json({ error: "Этот ник уже занят." }, 409);

  const passwordHash = await hashPassword(password);
  if (!(await claimInvite(db, inv.id))) {
    return c.json({ error: "Ссылка недействительна или уже использована." }, 404);
  }

  let userId: number;
  try {
    const r = await db
      .prepare(
        "INSERT INTO users (username, username_lower, password_hash, role, created_at, last_login_at, birth_day, birth_month) VALUES (?, ?, ?, 'user', ?, ?, ?, ?)",
      )
      .bind(username, username.toLowerCase(), passwordHash, Date.now(), Date.now(), birthday.day, birthday.month)
      .run();
    userId = Number(r.meta.last_row_id);
  } catch {
    // Не получилось создать пользователя (например, ник заняли одновременно) — возвращаем ссылку в оборот.
    await db.prepare("UPDATE invites SET used_at = NULL WHERE id = ?").bind(inv.id).run();
    return c.json({ error: "Этот ник уже занят." }, 409);
  }

  await db.prepare("UPDATE invites SET used_by = ? WHERE id = ?").bind(userId, inv.id).run();
  await startSession(c, userId);
  return c.json({ ok: true });
});

app.post("/api/reset", async (c) => {
  const b = await readBody(c);
  const password = str(b.password);
  const bad = checkPassword(password);
  if (bad) return c.json({ error: bad }, 400);

  const db = c.env.DB;
  const inv = await findInvite(db, b.code);
  if (!inv || inv.kind !== "reset" || !inv.user_id) {
    return c.json({ error: "Ссылка недействительна или уже использована." }, 404);
  }
  const passwordHash = await hashPassword(password);
  if (!(await claimInvite(db, inv.id))) {
    return c.json({ error: "Ссылка недействительна или уже использована." }, 404);
  }

  await db.batch([
    db.prepare("UPDATE users SET password_hash = ?, last_login_at = ? WHERE id = ?")
      .bind(passwordHash, Date.now(), inv.user_id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(inv.user_id),
    db.prepare("UPDATE invites SET used_by = ? WHERE id = ?").bind(inv.user_id, inv.id),
  ]);
  await db.prepare("DELETE FROM login_attempts WHERE username_lower = (SELECT username_lower FROM users WHERE id = ?)")
    .bind(inv.user_id)
    .run();
  await startSession(c, inv.user_id);
  return c.json({ ok: true });
});

// ---------- Настройки пользователя ----------

app.patch("/api/me/settings", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "Нужно войти." }, 401);
  const b = await readBody(c);
  const theme = str(b.theme);
  if (!THEMES.includes(theme)) return c.json({ error: "Неизвестная тема." }, 400);
  let accent: string | null = null;
  if (b.accent !== null && b.accent !== undefined) {
    accent = str(b.accent);
    if (!/^#[0-9a-fA-F]{6}$/.test(accent)) return c.json({ error: "Неверный цвет." }, 400);
  }
  await c.env.DB.prepare("UPDATE users SET theme = ?, accent = ? WHERE id = ?")
    .bind(theme, accent, user.id)
    .run();
  return c.json({ ok: true });
});

app.post("/api/me/password", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "Нужно войти." }, 401);
  const b = await readBody(c);
  const bad = checkPassword(str(b.next));
  if (bad) return c.json({ error: bad }, 400);

  const row = await c.env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ password_hash: string }>();
  if (!row || !(await verifyPassword(str(b.current), row.password_hash))) {
    return c.json({ error: "Текущий пароль указан неверно." }, 403);
  }
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
      .bind(await hashPassword(str(b.next)), user.id),
    // Остальные устройства разлогиниваем, текущая сессия остаётся.
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
      .bind(user.id, c.get("sessionHash") ?? ""),
  ]);
  return c.json({ ok: true });
});

// ---------- Дни рождения и таймеры ----------

app.patch("/api/me/birthday", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "Нужно войти." }, 401);
  const b = await readBody(c);
  const birthday = parseBirthday(b.birth_day, b.birth_month);
  if (!birthday) return c.json({ error: "Укажи день и месяц рождения." }, 400);
  await c.env.DB.prepare("UPDATE users SET birth_day = ?, birth_month = ? WHERE id = ?")
    .bind(birthday.day, birthday.month, user.id)
    .run();
  return c.json({ ok: true });
});

// Всё, что нужно для ленты таймеров и календаря. Год рождения не хранится и не отдаётся.
app.get("/api/timers", async (c) => {
  if (!c.get("user")) return c.json({ error: "Нужно войти." }, 401);
  const db = c.env.DB;
  const birthdays = await db
    .prepare(
      `SELECT id, username, birth_day AS day, birth_month AS month
         FROM users
        WHERE disabled = 0 AND birth_day IS NOT NULL AND birth_month IS NOT NULL
        ORDER BY username_lower`,
    )
    .all();
  const events = await db
    .prepare("SELECT id, title, event_date AS date, yearly, color FROM events ORDER BY event_date")
    .all();
  return c.json({ birthdays: birthdays.results, events: events.results });
});

// ---------- Вишлисты и желания ----------

const VISIBILITIES = ["private", "members"];
const CURRENCIES = ["₽", "$", "€"];
const MAX_LISTS = 20;
const MAX_WISHES = 200;

// ---------- Подарки-коды и праздничное оформление ----------

const DECORS = ["off", "newyear", "halloween", "valentine", "march8", "nauryz"];
app.use("/api/extras", needLoginExtras);
app.use("/api/extras/*", needLoginExtras);
async function needLoginExtras(c: Ctx, next: Next) {
  if (!c.get("user")) return c.json({ error: "Нужно войти." }, 401);
  await next();
}

app.get("/api/extras", async (c) => {
  const me = c.get("user")!.id;
  const now = Date.now();
  const db = c.env.DB;
  const decor = await db.prepare("SELECT value FROM site_settings WHERE key = 'decor'").first<{ value: string }>();
  // Код уходит из базы только получателю и только после срока.
  const incoming = await db.prepare(
    `SELECT g.id, u.username AS name, g.opens_at, g.seen, CASE WHEN g.opens_at <= ? THEN g.code END AS code
       FROM code_gifts g JOIN users u ON u.id = g.from_id WHERE g.to_id = ? ORDER BY g.opens_at`,
  ).bind(now, me).all();
  const sent = await db.prepare(
    `SELECT g.id, u.username AS name, g.opens_at FROM code_gifts g JOIN users u ON u.id = g.to_id WHERE g.from_id = ?`,
  ).bind(me).all();
  const people = await db.prepare("SELECT id, username FROM users WHERE id != ? AND disabled = 0").bind(me).all();
  c.header("Cache-Control", "no-store");
  return c.json({ now, decor: decor?.value ?? "off", incoming: incoming.results, sent: sent.results, people: people.results });
});

app.post("/api/extras/gifts", async (c) => {
  const b = await readBody(c);
  const code = String(b.code ?? "").trim();
  const date = String(b.date ?? "");
  const to = Number(b.to);
  const friend = await c.env.DB.prepare("SELECT id FROM users WHERE id = ? AND disabled = 0").bind(to).first();
  if (!friend || !validIsoDate(date) || !code || code.length > 100) return c.json({ error: "Проверь друга, дату и код." }, 400);
  await c.env.DB.prepare("INSERT INTO code_gifts (from_id, to_id, code, opens_at) VALUES (?, ?, ?, ?)")
    .bind(c.get("user")!.id, to, code, Date.parse(date + "T00:00:00+05:00")).run();
  return c.json({ ok: true });
});

app.post("/api/extras/seen", async (c) => {
  const b = await readBody(c);
  await c.env.DB.prepare("UPDATE code_gifts SET seen = 1 WHERE id = ? AND to_id = ?").bind(Number(b.id), c.get("user")!.id).run();
  return c.json({ ok: true });
});

app.post("/api/extras/delete", async (c) => {
  const b = await readBody(c);
  await c.env.DB.prepare("DELETE FROM code_gifts WHERE id = ? AND from_id = ?").bind(Number(b.id), c.get("user")!.id).run();
  return c.json({ ok: true });
});

app.post("/api/extras/decor", async (c) => {
  if (c.get("user")!.role !== "admin") return c.json({ error: "Только для админа." }, 403);
  const decor = String((await readBody(c)).decor);
  if (!DECORS.includes(decor)) return c.json({ error: "Нет такого оформления." }, 400);
  await c.env.DB.prepare("INSERT INTO site_settings (key, value) VALUES ('decor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(decor).run();
  return c.json({ ok: true });
});

// Все запросы этого раздела — только для вошедших.
const needLogin = async (c: Ctx, next: Next) => {
  if (!c.get("user")) return c.json({ error: "Нужно войти." }, 401);
  await next();
};
for (const path of [
  "/api/wishlists", "/api/wishlists/*", "/api/wishes/*", "/api/people", "/api/people/*", "/api/feed",
  "/api/lookup", "/api/games/*", "/api/gifts",
]) {
  app.use(path, needLogin);
}

type ListRow = {
  id: number;
  owner_id: number;
  title: string;
  description: string | null;
  visibility: string;
  owner_name: string;
};

// Ссылки принимаем только http(s); для картинок только https (так требует политика безопасности сайта).
function parseHttpUrl(v: unknown, httpsOnly: boolean): { ok: boolean; value: string | null } {
  const raw = str(v).trim();
  if (!raw) return { ok: true, value: null };
  if (raw.length > 2000) return { ok: false, value: null };
  try {
    const u = new URL(raw);
    const good = u.protocol === "https:" || (!httpsOnly && u.protocol === "http:");
    return good ? { ok: true, value: u.toString() } : { ok: false, value: null };
  } catch {
    return { ok: false, value: null };
  }
}

type WishInput = {
  title: string;
  url: string | null;
  price: number | null;
  currency: string;
  priority: number;
  note: string | null;
  image_url: string | null;
  source: string | null;
  source_id: string | null;
};

function parseWish(b: Record<string, unknown>): { error: string } | { data: WishInput } {
  const title = str(b.title).trim();
  if (title.length < 1 || title.length > 120) return { error: "Название: от 1 до 120 символов." };
  const url = parseHttpUrl(b.url, false);
  if (!url.ok) return { error: "Ссылка должна начинаться с http:// или https://." };
  const image = parseHttpUrl(b.image_url, true);
  if (!image.ok) return { error: "Ссылка на картинку должна начинаться с https://." };

  let price: number | null = null;
  const rawPrice = (typeof b.price === "number" ? String(b.price) : str(b.price))
    .replace(/\s/g, "")
    .replace(",", ".");
  if (rawPrice !== "") {
    const n = Number(rawPrice);
    if (!Number.isFinite(n) || n < 0 || n > 10_000_000) return { error: "Цена указана неверно." };
    price = Math.round(n * 100) / 100;
  }
  const currency = CURRENCIES.includes(str(b.currency)) ? str(b.currency) : "₽";
  const priority = Number(b.priority);
  if (!Number.isInteger(priority) || priority < 1 || priority > 3) return { error: "Неверный приоритет." };
  const note = str(b.note).trim().slice(0, 500) || null;
  const source = str(b.source) === "steam" ? "steam" : null;
  const sourceId = source ? str(b.source_id) : "";
  if (source && !/^\d{1,10}$/.test(sourceId)) return { error: "Неверные данные игры." };
  return {
    data: {
      title, url: url.value, price, currency, priority, note, image_url: image.value,
      source, source_id: source ? sourceId : null,
    },
  };
}

// Список, который текущий человек вправе видеть: свой или открытый для всех. Иначе null (как будто его нет).
async function getVisibleList(c: Ctx, id: number): Promise<ListRow | null> {
  const user = c.get("user")!;
  const row = await c.env.DB.prepare(
    `SELECT w.id, w.owner_id, w.title, w.description, w.visibility, u.username AS owner_name
       FROM wishlists w JOIN users u ON u.id = w.owner_id
      WHERE w.id = ? AND u.disabled = 0`,
  )
    .bind(id)
    .first<ListRow>();
  if (!row) return null;
  return row.owner_id === user.id || row.visibility === "members" ? row : null;
}

async function ownsList(c: Ctx, id: number): Promise<boolean> {
  const user = c.get("user")!;
  const r = await c.env.DB.prepare("SELECT 1 AS x FROM wishlists WHERE id = ? AND owner_id = ?")
    .bind(id, user.id)
    .first();
  return !!r;
}

async function ownsWish(c: Ctx, id: number): Promise<boolean> {
  const user = c.get("user")!;
  const r = await c.env.DB.prepare(
    "SELECT 1 AS x FROM wishes w JOIN wishlists l ON l.id = w.wishlist_id WHERE w.id = ? AND l.owner_id = ?",
  )
    .bind(id, user.id)
    .first();
  return !!r;
}

function parseListFields(b: Record<string, unknown>):
  { error: string } | { data: { title: string; description: string | null; visibility: string } } {
  const title = str(b.title).trim();
  if (title.length < 1 || title.length > 60) return { error: "Название списка: от 1 до 60 символов." };
  const description = str(b.description).trim().slice(0, 200) || null;
  const visibility = str(b.visibility);
  if (!VISIBILITIES.includes(visibility)) return { error: "Неверная настройка доступа." };
  return { data: { title, description, visibility } };
}

const COUNTS_SQL = `
  (SELECT COUNT(*) FROM wishes x WHERE x.wishlist_id = w.id) AS total,
  (SELECT COUNT(*) FROM wishes x WHERE x.wishlist_id = w.id AND x.received = 0) AS active`;

// ---------- Подарки: брони и складчины ----------

type GiftPerson = { user_id: number; username: string; amount: number | null; mine: boolean };
type Gift = {
  mode: string;
  by: { id: number; username: string };
  mine: boolean; // бронь или складчину начал текущий человек
  joined: boolean; // текущий человек участвует в складчине
  participants: GiftPerson[];
};

// Брони и складчины списка в виде карты «номер желания -> подарок». Только для гостей списка, не для владельца.
async function giftsForList(db: D1Database, listId: number, meId: number): Promise<Map<number, Gift>> {
  const reservations = await db
    .prepare(
      `SELECT r.wish_id, r.mode, r.user_id, u.username
         FROM reservations r JOIN users u ON u.id = r.user_id
        WHERE u.disabled = 0 AND r.wish_id IN (SELECT id FROM wishes WHERE wishlist_id = ?)`,
    )
    .bind(listId)
    .all<{ wish_id: number; mode: string; user_id: number; username: string }>();
  const contributions = await db
    .prepare(
      `SELECT c.wish_id, c.user_id, c.amount, u.username
         FROM contributions c JOIN users u ON u.id = c.user_id
        WHERE u.disabled = 0 AND c.wish_id IN (SELECT id FROM wishes WHERE wishlist_id = ?)
        ORDER BY c.created_at`,
    )
    .bind(listId)
    .all<{ wish_id: number; user_id: number; amount: number | null; username: string }>();

  const map = new Map<number, Gift>();
  for (const r of reservations.results) {
    map.set(r.wish_id, {
      mode: r.mode,
      by: { id: r.user_id, username: r.username },
      mine: r.user_id === meId,
      joined: false,
      participants: [],
    });
  }
  for (const c of contributions.results) {
    const gift = map.get(c.wish_id);
    if (!gift || gift.mode !== "group") continue;
    gift.participants.push({ user_id: c.user_id, username: c.username, amount: c.amount, mine: c.user_id === meId });
    if (c.user_id === meId) gift.joined = true;
  }
  return map;
}

// Желание, на которое можно оформить подарок: из открытого списка. Для закрытых списков брони нет.
async function giftableWish(
  c: Ctx,
  id: number,
): Promise<{ id: number; owner_id: number; received: number } | null> {
  const row = await c.env.DB.prepare(
    `SELECT w.id, w.received, l.owner_id, l.visibility
       FROM wishes w
       JOIN wishlists l ON l.id = w.wishlist_id
       JOIN users u ON u.id = l.owner_id
      WHERE w.id = ? AND u.disabled = 0`,
  )
    .bind(id)
    .first<{ id: number; received: number; owner_id: number; visibility: string }>();
  return row && row.visibility === "members" ? row : null;
}

// Сумма вклада: пусто = не указана (null), неверное значение = undefined.
function parseAmount(v: unknown): number | null | undefined {
  const raw = (typeof v === "number" ? String(v) : str(v)).replace(/\s/g, "").replace(",", ".");
  if (raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) return undefined;
  return Math.round(n * 100) / 100;
}

app.post("/api/wishes/:id/reserve", async (c) => {
  const me = c.get("user")!;
  const id = Number(c.req.param("id"));
  const wish = await giftableWish(c, id);
  if (!wish) return c.json({ error: "Желание не найдено." }, 404);
  if (wish.owner_id === me.id) return c.json({ error: "Свои желания дарить себе нельзя." }, 403);
  if (wish.received) return c.json({ error: "Это желание уже исполнено." }, 400);
  const b = await readBody(c);
  const mode = b.mode === "group" ? "group" : "solo";
  let amount: number | null = null;
  if (mode === "group") {
    const parsed = parseAmount(b.amount);
    if (parsed === undefined) return c.json({ error: "Сумма указана неверно." }, 400);
    amount = parsed;
  }
  try {
    await c.env.DB.prepare("INSERT INTO reservations (wish_id, user_id, mode, created_at) VALUES (?, ?, ?, ?)")
      .bind(id, me.id, mode, Date.now())
      .run();
  } catch {
    return c.json({ error: "Это желание уже кто-то взял. Обнови страницу." }, 409);
  }
  if (mode === "group") {
    await c.env.DB.prepare("INSERT INTO contributions (wish_id, user_id, amount, created_at) VALUES (?, ?, ?, ?)")
      .bind(id, me.id, amount, Date.now())
      .run();
  }
  return c.json({ ok: true });
});

// Отменить свою бронь или закрыть свою складчину (участники складчины при этом освобождаются).
app.delete("/api/wishes/:id/reserve", async (c) => {
  const me = c.get("user")!;
  const id = Number(c.req.param("id"));
  const r = await c.env.DB.prepare("DELETE FROM reservations WHERE wish_id = ? AND user_id = ?")
    .bind(id, me.id)
    .run();
  if (r.meta.changes !== 1) return c.json({ error: "Бронь не найдена." }, 404);
  await c.env.DB.prepare("DELETE FROM contributions WHERE wish_id = ?").bind(id).run();
  return c.json({ ok: true });
});

// Присоединиться к складчине или поменять свою сумму.
app.post("/api/wishes/:id/contribute", async (c) => {
  const me = c.get("user")!;
  const id = Number(c.req.param("id"));
  const wish = await giftableWish(c, id);
  if (!wish) return c.json({ error: "Желание не найдено." }, 404);
  if (wish.owner_id === me.id) return c.json({ error: "Свои желания дарить себе нельзя." }, 403);
  if (wish.received) return c.json({ error: "Это желание уже исполнено." }, 400);
  const res = await c.env.DB.prepare("SELECT mode FROM reservations WHERE wish_id = ?")
    .bind(id)
    .first<{ mode: string }>();
  if (!res || res.mode !== "group") return c.json({ error: "Складчины для этого желания нет." }, 404);
  const amount = parseAmount((await readBody(c)).amount);
  if (amount === undefined) return c.json({ error: "Сумма указана неверно." }, 400);
  await c.env.DB.prepare(
    `INSERT INTO contributions (wish_id, user_id, amount, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(wish_id, user_id) DO UPDATE SET amount = excluded.amount`,
  )
    .bind(id, me.id, amount, Date.now())
    .run();
  return c.json({ ok: true });
});

// Выйти из складчины. Тот, кто её начал, выйти не может: он её закрывает.
app.delete("/api/wishes/:id/contribute", async (c) => {
  const me = c.get("user")!;
  const id = Number(c.req.param("id"));
  const res = await c.env.DB.prepare("SELECT user_id FROM reservations WHERE wish_id = ?")
    .bind(id)
    .first<{ user_id: number }>();
  if (res && res.user_id === me.id) {
    return c.json({ error: "Ты начал(а) складчину, её можно только закрыть." }, 400);
  }
  const r = await c.env.DB.prepare("DELETE FROM contributions WHERE wish_id = ? AND user_id = ?")
    .bind(id, me.id)
    .run();
  return r.meta.changes === 1 ? c.json({ ok: true }) : c.json({ error: "Ты не участвуешь в этой складчине." }, 404);
});

// Страница «Я дарю»: только то, что относится к самому человеку.
app.get("/api/gifts", async (c) => {
  const me = c.get("user")!;
  const { results } = await c.env.DB.prepare(
    `SELECT w.id AS wish_id, w.title, w.image_url, w.price, w.currency, w.received, w.wishlist_id,
            l.title AS list_title, u.id AS owner_id, u.username AS owner_name,
            r.mode, (r.user_id = ?) AS organizer, c.amount
       FROM wishes w
       JOIN wishlists l ON l.id = w.wishlist_id
       JOIN users u ON u.id = l.owner_id
       JOIN reservations r ON r.wish_id = w.id
       LEFT JOIN contributions c ON c.wish_id = w.id AND c.user_id = ?
      WHERE (r.user_id = ? OR c.user_id IS NOT NULL)
        AND u.disabled = 0 AND l.visibility = 'members'
      ORDER BY u.username_lower, w.id DESC`,
  )
    .bind(me.id, me.id, me.id)
    .all();
  return c.json({ gifts: results });
});

// Мои списки
app.get("/api/wishlists", async (c) => {
  const user = c.get("user")!;
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.title, w.description, w.visibility, ${COUNTS_SQL}
       FROM wishlists w WHERE w.owner_id = ? ORDER BY w.id`,
  )
    .bind(user.id)
    .all();
  return c.json({ lists: results });
});

app.post("/api/wishlists", async (c) => {
  const user = c.get("user")!;
  const parsed = parseListFields(await readBody(c));
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM wishlists WHERE owner_id = ?")
    .bind(user.id)
    .first<{ n: number }>();
  if (count && count.n >= MAX_LISTS) return c.json({ error: `Можно создать не больше ${MAX_LISTS} списков.` }, 400);
  const now = Date.now();
  const { title, description, visibility } = parsed.data;
  const r = await c.env.DB.prepare(
    "INSERT INTO wishlists (owner_id, title, description, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(user.id, title, description, visibility, now, now)
    .run();
  return c.json({ id: Number(r.meta.last_row_id) });
});

// Один список с желаниями
app.get("/api/wishlists/:id", async (c) => {
  const user = c.get("user")!;
  const id = Number(c.req.param("id"));
  const list = await getVisibleList(c, id);
  if (!list) return c.json({ error: "Список не найден." }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT id, title, url, price, currency, priority, note, image_url, source, source_id, received, created_at
       FROM wishes WHERE wishlist_id = ? ORDER BY id DESC`,
  )
    .bind(id)
    .all();
  const mine = list.owner_id === user.id;
  if (mine) {
    // Сюрприз: владелец видит только свои желания, без броней и складчин.
    return c.json({ list: { ...list, mine }, wishes: results });
  }
  const gifts = await giftsForList(c.env.DB, id, user.id);
  const wishes = results.map((w) => ({ ...w, gift: gifts.get(Number(w.id)) ?? null }));
  return c.json({ list: { ...list, mine }, wishes });
});

app.patch("/api/wishlists/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!(await ownsList(c, id))) return c.json({ error: "Список не найден." }, 404);
  const parsed = parseListFields(await readBody(c));
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const { title, description, visibility } = parsed.data;
  await c.env.DB.prepare(
    "UPDATE wishlists SET title = ?, description = ?, visibility = ?, updated_at = ? WHERE id = ?",
  )
    .bind(title, description, visibility, Date.now(), id)
    .run();
  return c.json({ ok: true });
});

app.delete("/api/wishlists/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!(await ownsList(c, id))) return c.json({ error: "Список не найден." }, 404);
  // Желания удаляются вместе со списком (ON DELETE CASCADE), но на всякий случай чистим явно.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM wishes WHERE wishlist_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM wishlists WHERE id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});

// Желания
app.post("/api/wishlists/:id/wishes", async (c) => {
  const id = Number(c.req.param("id"));
  if (!(await ownsList(c, id))) return c.json({ error: "Список не найден." }, 404);
  const parsed = parseWish(await readBody(c));
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM wishes WHERE wishlist_id = ?")
    .bind(id)
    .first<{ n: number }>();
  if (count && count.n >= MAX_WISHES) return c.json({ error: `В списке не больше ${MAX_WISHES} желаний.` }, 400);
  const w = parsed.data;
  const r = await c.env.DB.prepare(
    `INSERT INTO wishes (wishlist_id, title, url, price, currency, priority, note, image_url, source, source_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, w.title, w.url, w.price, w.currency, w.priority, w.note, w.image_url, w.source, w.source_id, Date.now())
    .run();
  return c.json({ id: Number(r.meta.last_row_id) });
});

app.put("/api/wishes/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!(await ownsWish(c, id))) return c.json({ error: "Желание не найдено." }, 404);
  const parsed = parseWish(await readBody(c));
  if ("error" in parsed) return c.json({ error: parsed.error }, 400);
  const w = parsed.data;
  await c.env.DB.prepare(
    `UPDATE wishes SET title = ?, url = ?, price = ?, currency = ?, priority = ?, note = ?, image_url = ?,
                       source = ?, source_id = ?
      WHERE id = ?`,
  )
    .bind(w.title, w.url, w.price, w.currency, w.priority, w.note, w.image_url, w.source, w.source_id, id)
    .run();
  return c.json({ ok: true });
});

app.post("/api/wishes/:id/received", async (c) => {
  const id = Number(c.req.param("id"));
  if (!(await ownsWish(c, id))) return c.json({ error: "Желание не найдено." }, 404);
  const b = await readBody(c);
  await c.env.DB.prepare("UPDATE wishes SET received = ? WHERE id = ?")
    .bind(b.received === true ? 1 : 0, id)
    .run();
  return c.json({ ok: true });
});

app.delete("/api/wishes/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!(await ownsWish(c, id))) return c.json({ error: "Желание не найдено." }, 404);
  await c.env.DB.prepare("DELETE FROM wishes WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// Люди и их открытые списки
app.get("/api/people", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, u.username,
            (SELECT COUNT(*) FROM wishlists w WHERE w.owner_id = u.id AND w.visibility = 'members') AS lists
       FROM users u WHERE u.disabled = 0 ORDER BY u.username_lower`,
  ).all();
  return c.json({ people: results });
});

app.get("/api/people/:id/wishlists", async (c) => {
  const me = c.get("user")!;
  const id = Number(c.req.param("id"));
  const person = await c.env.DB.prepare("SELECT id, username FROM users WHERE id = ? AND disabled = 0")
    .bind(id)
    .first<{ id: number; username: string }>();
  if (!person) return c.json({ error: "Человек не найден." }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.title, w.description, w.visibility, ${COUNTS_SQL}
       FROM wishlists w
      WHERE w.owner_id = ? AND (w.visibility = 'members' OR w.owner_id = ?)
      ORDER BY w.id`,
  )
    .bind(id, me.id)
    .all();
  return c.json({ person, lists: results });
});

// Лента: что недавно добавили другие
app.get("/api/feed", async (c) => {
  const me = c.get("user")!;
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.title, w.image_url, w.price, w.currency, w.created_at, w.wishlist_id,
            l.title AS list_title, u.id AS owner_id, u.username AS owner_name
       FROM wishes w
       JOIN wishlists l ON l.id = w.wishlist_id
       JOIN users u ON u.id = l.owner_id
      WHERE l.visibility = 'members' AND u.disabled = 0 AND u.id != ? AND w.received = 0
      ORDER BY w.created_at DESC LIMIT 12`,
  )
    .bind(me.id)
    .all();
  return c.json({ items: results });
});

// ---------- Автозаполнение: Steam и превью ссылок ----------

const UA = "Mozilla/5.0 (compatible; WishlistBot/1.0)";
const STEAM_TTL_MS = 24 * 3600 * 1000;
const CURRENCY_SYMBOLS: Record<string, string> = { RUB: "₽", USD: "$", EUR: "€" };

type SteamGame = {
  appid: number;
  name: string;
  description: string;
  header_image: string | null;
  screenshots: { thumb: string; full: string }[];
  movies: { name: string; thumb: string | null; url: string }[];
  price: { value: number; currency: string; initial: number; discount: number } | null;
  is_free: boolean;
  release_date: string | null;
  genres: string[];
  store_url: string;
};

function codePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
}
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => codePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// Картинки и видео из ответа Steam принимаем только с адресов самого Steam и только по https.
function safeAsset(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  try {
    const u = new URL(v.replace(/^http:\/\//i, "https://"));
    const ok =
      u.protocol === "https:" &&
      ["steamstatic.com", "akamaihd.net", "steampowered.com"].some(
        (d) => u.hostname === d || u.hostname.endsWith("." + d),
      );
    return ok ? u.toString() : null;
  } catch {
    return null;
  }
}

function steamAppId(u: URL): number | null {
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.hostname !== "store.steampowered.com") return null;
  const m = /^\/app\/(\d{1,10})(?:\/|$)/.exec(u.pathname);
  return m ? Number(m[1]) : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeSteam(appid: number, d: any): SteamGame {
  const shots: any[] = Array.isArray(d.screenshots) ? d.screenshots : [];
  const movies: any[] = Array.isArray(d.movies) ? d.movies : [];
  const po = d.price_overview;
  const sym = po ? CURRENCY_SYMBOLS[String(po.currency)] : undefined;
  return {
    appid,
    name: String(d.name ?? "").slice(0, 120),
    description: decodeEntities(String(d.short_description ?? "").replace(/<[^>]*>/g, "")).trim().slice(0, 600),
    header_image: safeAsset(d.header_image),
    screenshots: shots
      .map((x) => {
        const full = safeAsset(x?.path_full);
        return { thumb: safeAsset(x?.path_thumbnail) ?? full, full };
      })
      .filter((x): x is { thumb: string; full: string } => !!x.full && !!x.thumb)
      .slice(0, 20),
    movies: movies
      .map((m) => ({
        name: decodeEntities(String(m?.name ?? "Трейлер")).slice(0, 80),
        thumb: safeAsset(m?.thumbnail),
        url: safeAsset(m?.mp4?.["480"] ?? m?.mp4?.max),
      }))
      .filter((m): m is { name: string; thumb: string | null; url: string } => !!m.url)
      .slice(0, 4),
    price:
      po && sym
        ? {
            value: Number(po.final) / 100,
            currency: sym,
            initial: Number(po.initial) / 100,
            discount: Number(po.discount_percent) || 0,
          }
        : null,
    is_free: !!d.is_free,
    release_date: d.release_date?.date ? String(d.release_date.date).slice(0, 40) : null,
    genres: (Array.isArray(d.genres) ? d.genres : []).map((g: any) => String(g?.description ?? "")).filter(Boolean).slice(0, 5),
    store_url: `https://store.steampowered.com/app/${appid}/`,
  };
}

// Данные игры из Steam с кэшем на сутки. Если Steam не отвечает, отдаём старый кэш.
async function steamApp(db: D1Database, appid: number): Promise<SteamGame | null> {
  const id = String(appid);
  const cached = await db
    .prepare("SELECT json, fetched_at FROM game_cache WHERE source = 'steam' AND source_id = ?")
    .bind(id)
    .first<{ json: string; fetched_at: number }>();
  const fromCache = (): SteamGame | null => {
    if (!cached) return null;
    try {
      return JSON.parse(cached.json) as SteamGame;
    } catch {
      return null;
    }
  };
  if (cached && Date.now() - cached.fetched_at < STEAM_TTL_MS) {
    const hit = fromCache();
    if (hit) return hit;
  }
  try {
    // Сначала российский магазин (цены в рублях); если игры там нет, американский (цены в долларах).
    for (const region of ["cc=ru&l=russian", "cc=us&l=english"]) {
      const res = await fetch(`https://store.steampowered.com/api/appdetails?appids=${id}&${region}`, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error("steam " + res.status);
      const body: any = await res.json();
      const entry = body?.[id];
      if (entry?.success && entry.data) {
        const game = normalizeSteam(appid, entry.data);
        await db
          .prepare("INSERT OR REPLACE INTO game_cache (source, source_id, json, fetched_at) VALUES ('steam', ?, ?, ?)")
          .bind(id, JSON.stringify(game), Date.now())
          .run();
        return game;
      }
    }
    return null;
  } catch {
    return fromCache();
  }
}

async function steamSearch(term: string) {
  try {
    const res = await fetch(
      `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=russian&cc=ru`,
      { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) },
    );
    if (!res.ok) return [];
    const body: any = await res.json();
    const items: any[] = Array.isArray(body?.items) ? body.items : [];
    return items
      .filter((i) => i && i.type === "app" && Number.isInteger(i.id))
      .slice(0, 6)
      .map((i) => {
        const sym = i.price ? CURRENCY_SYMBOLS[String(i.price.currency)] : undefined;
        return {
          id: i.id as number,
          title: String(i.name ?? "").slice(0, 120),
          image_url: safeAsset(i.tiny_image),
          price: i.price && sym ? Number(i.price.final) / 100 : null,
          currency: sym ?? null,
        };
      });
  } catch {
    return [];
  }
}

// Для превью чужих страниц: только публичные https-адреса, без IP и служебных имён.
function isPublicHttpsUrl(u: URL): boolean {
  if (u.protocol !== "https:") return false;
  if (u.port && u.port !== "443") return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return false;
  return host.includes(".");
}

async function readLimited(res: Response, max: number, contentType: string): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < max) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    total += value.length;
  }
  await reader.cancel().catch(() => undefined);
  const all = new Uint8Array(total);
  let offset = 0;
  for (const ch of chunks) {
    all.set(ch, offset);
    offset += ch.length;
  }
  const charset = /charset=([\w-]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset, { fatal: false }).decode(all);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(all);
  }
}

type PageItem = {
  title: string;
  url: string;
  image_url: string | null;
  price: number | null;
  currency: string | null;
  source: null;
  source_id: null;
};

function parseMeta(html: string, base: URL): PageItem | null {
  const meta: Record<string, string> = {};
  for (const tag of html.match(/<meta\s[^>]*>/gi) ?? []) {
    const attrs: Record<string, string> = {};
    for (const m of tag.matchAll(/([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? "";
    }
    const key = (attrs["property"] ?? attrs["name"] ?? "").toLowerCase();
    if (key && attrs["content"] !== undefined && !(key in meta)) meta[key] = decodeEntities(attrs["content"]);
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = (meta["og:title"] ?? meta["twitter:title"] ?? (titleTag ? decodeEntities(titleTag[1]) : ""))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  if (!title) return null;

  let image: string | null = null;
  const rawImage = meta["og:image:secure_url"] ?? meta["og:image"] ?? meta["twitter:image"];
  if (rawImage) {
    try {
      const iu = new URL(rawImage, base);
      if (iu.protocol === "https:" && iu.toString().length <= 2000) image = iu.toString();
    } catch {
      /* некорректная ссылка на картинку */
    }
  }

  const amount = meta["product:price:amount"] ?? meta["og:price:amount"];
  const cur = (meta["product:price:currency"] ?? meta["og:price:currency"] ?? "").toUpperCase();
  const sym = cur === "RUR" ? "₽" : CURRENCY_SYMBOLS[cur];
  let price: number | null = null;
  if (amount && sym) {
    const n = Number(amount.replace(/\s/g, "").replace(",", "."));
    if (Number.isFinite(n) && n >= 0 && n <= 10_000_000) price = Math.round(n * 100) / 100;
  }
  return {
    title,
    url: base.toString(),
    image_url: image,
    price,
    currency: price !== null ? (sym ?? null) : null,
    source: null,
    source_id: null,
  };
}

async function pagePreview(start: URL): Promise<PageItem | null> {
  let url = start;
  for (let hop = 0; hop < 4; hop++) {
    if (!isPublicHttpsUrl(url)) return null;
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        redirect: "manual",
        headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "ru,en;q=0.8" },
        signal: AbortSignal.timeout(6000),
      });
    } catch {
      return null;
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return null;
      try {
        url = new URL(loc, url);
      } catch {
        return null;
      }
      continue;
    }
    if (!res.ok) return null;
    const type = res.headers.get("content-type") ?? "";
    if (!/text\/html|application\/xhtml/i.test(type)) return null;
    return parseMeta(await readLimited(res, 300_000, type), url);
  }
  return null;
}

// Автозаполнение: на входе ссылка или название игры.
app.post("/api/lookup", async (c) => {
  const b = await readBody(c);
  const query = str(b.query).trim();
  if (!query || query.length > 300) return c.json({ error: "Введи ссылку или название игры." }, 400);

  if (/^https?:\/\//i.test(query)) {
    let u: URL;
    try {
      u = new URL(query);
    } catch {
      return c.json({ error: "Ссылка выглядит неверно." }, 400);
    }
    const appid = steamAppId(u);
    if (appid) {
      const game = await steamApp(c.env.DB, appid);
      if (!game) return c.json({ found: false, message: "Игра не найдена в Steam, либо Steam не ответил. Заполни поля вручную." });
      return c.json({
        found: true,
        item: {
          title: game.name,
          url: game.store_url,
          image_url: game.header_image,
          price: game.price ? game.price.value : game.is_free ? 0 : null,
          currency: game.price ? game.price.currency : null,
          source: "steam",
          source_id: String(appid),
        },
      });
    }
    const page = await pagePreview(u);
    if (!page) {
      return c.json({ found: false, message: "Магазин не даёт прочитать страницу. Заполни поля вручную или добавь желание закладкой из «Настроек»." });
    }
    return c.json({ found: true, item: page });
  }

  return c.json({ candidates: await steamSearch(query) });
});

// Подробности игры для окна со скриншотами и трейлером.
// Отдаём только игры, которые есть в доступных человеку списках, чтобы это не было открытым прокси к Steam.
app.get("/api/games/steam/:appid", async (c) => {
  const me = c.get("user")!;
  const appid = Number(c.req.param("appid"));
  if (!Number.isInteger(appid) || appid <= 0) return c.json({ error: "Игра не найдена." }, 404);
  const used = await c.env.DB.prepare(
    `SELECT 1 AS x FROM wishes w JOIN wishlists l ON l.id = w.wishlist_id
      WHERE w.source = 'steam' AND w.source_id = ? AND (l.visibility = 'members' OR l.owner_id = ?) LIMIT 1`,
  )
    .bind(String(appid), me.id)
    .first();
  if (!used) return c.json({ error: "Игра не найдена." }, 404);
  const game = await steamApp(c.env.DB, appid);
  if (!game) return c.json({ error: "Steam сейчас не отвечает. Попробуй позже." }, 502);
  return c.json({ game });
});

// ---------- Администратор ----------

const admin = new Hono<AppEnv>();

admin.use("*", async (c, next) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "Нужно войти." }, 401);
  if (user.role !== "admin") return c.json({ error: "Недостаточно прав." }, 403);
  await next();
});

admin.get("/users", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, username, role, disabled, created_at, last_login_at FROM users ORDER BY id",
  ).all();
  return c.json({ users: results });
});

admin.get("/invites", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT i.id, i.kind, i.note, i.created_at, i.expires_at, i.used_at,
            u.username AS used_by_name, t.username AS target_name
       FROM invites i
       LEFT JOIN users u ON u.id = i.used_by
       LEFT JOIN users t ON t.id = i.user_id
      ORDER BY i.id DESC LIMIT 100`,
  ).all();
  return c.json({ invites: results });
});

admin.post("/invites", async (c) => {
  const user = c.get("user")!;
  const b = await readBody(c);
  const days = Math.min(30, Math.max(1, Math.floor(Number(b.days) || 7)));
  const note = str(b.note).trim().slice(0, 80) || null;
  const inv = await createInvite(c.env.DB, "signup", user.id, days * DAY_MS, null, note);
  return c.json({ id: inv.id, url: inviteUrl(c, inv.code) });
});

admin.delete("/invites/:id", async (c) => {
  const r = await c.env.DB.prepare("DELETE FROM invites WHERE id = ? AND used_at IS NULL")
    .bind(Number(c.req.param("id")))
    .run();
  return r.meta.changes === 1 ? c.json({ ok: true }) : c.json({ error: "Приглашение не найдено." }, 404);
});

admin.post("/users/:id/reset", async (c) => {
  const user = c.get("user")!;
  const id = Number(c.req.param("id"));
  const target = await c.env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(id).first();
  if (!target) return c.json({ error: "Пользователь не найден." }, 404);
  // Старые неиспользованные ссылки сброса для этого человека отзываем.
  await c.env.DB.prepare("DELETE FROM invites WHERE kind = 'reset' AND user_id = ? AND used_at IS NULL")
    .bind(id)
    .run();
  const inv = await createInvite(c.env.DB, "reset", user.id, DAY_MS, id);
  return c.json({ url: inviteUrl(c, inv.code) });
});

admin.post("/users/:id/disabled", async (c) => {
  const me = c.get("user")!;
  const id = Number(c.req.param("id"));
  if (id === me.id) return c.json({ error: "Себя заблокировать нельзя." }, 400);
  const b = await readBody(c);
  const disabled = b.disabled === true ? 1 : 0;
  const r = await c.env.DB.prepare("UPDATE users SET disabled = ? WHERE id = ?").bind(disabled, id).run();
  if (r.meta.changes !== 1) return c.json({ error: "Пользователь не найден." }, 404);
  if (disabled) await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
  return c.json({ ok: true });
});

admin.post("/events", async (c) => {
  const user = c.get("user")!;
  const b = await readBody(c);
  const title = str(b.title).trim();
  const date = str(b.date);
  if (title.length < 1 || title.length > 60) {
    return c.json({ error: "Название: от 1 до 60 символов." }, 400);
  }
  if (!validIsoDate(date)) return c.json({ error: "Укажи корректную дату." }, 400);
  let color: string | null = null;
  if (b.color !== null && b.color !== undefined) {
    color = str(b.color);
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) return c.json({ error: "Неверный цвет." }, 400);
  }
  const r = await c.env.DB.prepare(
    "INSERT INTO events (title, event_date, yearly, color, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(title, date, b.yearly === true ? 1 : 0, color, user.id, Date.now())
    .run();
  return c.json({ id: Number(r.meta.last_row_id) });
});

admin.delete("/events/:id", async (c) => {
  const r = await c.env.DB.prepare("DELETE FROM events WHERE id = ?")
    .bind(Number(c.req.param("id")))
    .run();
  return r.meta.changes === 1 ? c.json({ ok: true }) : c.json({ error: "Событие не найдено." }, 404);
});

app.route("/api/admin", admin);

app.all("/api/*", (c) => c.json({ error: "Не найдено." }, 404));

export default app;
