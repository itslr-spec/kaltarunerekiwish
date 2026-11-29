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

// Все запросы этого раздела — только для вошедших.
const needLogin = async (c: Ctx, next: Next) => {
  if (!c.get("user")) return c.json({ error: "Нужно войти." }, 401);
  await next();
};
for (const path of [
  "/api/wishlists", "/api/wishlists/*", "/api/wishes/*", "/api/people", "/api/people/*", "/api/feed",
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
  return { data: { title, url: url.value, price, currency, priority, note, image_url: image.value } };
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
    `SELECT id, title, url, price, currency, priority, note, image_url, received, created_at
       FROM wishes WHERE wishlist_id = ? ORDER BY id DESC`,
  )
    .bind(id)
    .all();
  return c.json({ list: { ...list, mine: list.owner_id === user.id }, wishes: results });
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
    `INSERT INTO wishes (wishlist_id, title, url, price, currency, priority, note, image_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, w.title, w.url, w.price, w.currency, w.priority, w.note, w.image_url, Date.now())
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
    `UPDATE wishes SET title = ?, url = ?, price = ?, currency = ?, priority = ?, note = ?, image_url = ?
      WHERE id = ?`,
  )
    .bind(w.title, w.url, w.price, w.currency, w.priority, w.note, w.image_url, id)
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
