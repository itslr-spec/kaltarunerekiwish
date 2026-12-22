"use strict";

// ---------- Данные ----------

const THEMES = [
  { id: "auto", name: "Как в системе" },
  { id: "light", name: "Светлая" },
  { id: "dark", name: "Тёмная" },
  { id: "midnight", name: "Полуночная" },
  { id: "ocean", name: "Океан" },
  { id: "sunset", name: "Закат" },
  { id: "sakura", name: "Сакура" },
  { id: "forest", name: "Лес" },
];

const state = { user: null };
const root = document.getElementById("app");
const media = matchMedia("(prefers-color-scheme: dark)");

// ---------- Утилиты ----------

// Создание элементов без innerHTML: весь текст вставляется как текст.
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, val] of Object.entries(props || {})) {
    if (val === null || val === undefined || val === false) continue;
    if (key === "class") el.className = val;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), val);
    else if (val === true) el.setAttribute(key, "");
    else el.setAttribute(key, val);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body || {}),
  });
  let data = {};
  try { data = await res.json(); } catch { /* пустой ответ */ }
  if (!res.ok) throw new Error(data.error || "Что-то пошло не так.");
  return data;
}

let toastTimer;
function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
}

const fmtDate = (ts) =>
  ts ? new Date(ts).toLocaleString("ru-RU", { dateStyle: "medium", timeStyle: "short" }) : "—";

// ---------- Даты, таймеры и календарь ----------

const MONTHS = ["январь", "февраль", "март", "апрель", "май", "июнь",
  "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
const MONTHS_GEN = ["января", "февраля", "марта", "апреля", "мая", "июня",
  "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

const pad = (n) => String(n).padStart(2, "0");
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const sameDay = (a, b) => a.getFullYear() === b.getFullYear()
  && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const fmtDay = (d) => d.getDate() + " " + MONTHS_GEN[d.getMonth()];

// Дата в году y; 29 февраля в невисокосный год переносится на 28 февраля.
function dateIn(y, month, day) {
  if (month === 2 && day === 29 && !isLeap(y)) day = 28;
  return new Date(y, month - 1, day);
}
function startOfToday() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
}
// Ближайшее наступление ежегодной даты (сегодняшняя дата тоже считается).
function nextYearly(month, day) {
  const today = startOfToday();
  let d = dateIn(today.getFullYear(), month, day);
  if (d < today) d = dateIn(today.getFullYear() + 1, month, day);
  return d;
}
function parseIso(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function countdownText(ts) {
  if (ts === startOfToday().getTime()) return "Сегодня!";
  const s = Math.max(0, Math.floor((ts - Date.now()) / 1000));
  const days = Math.floor(s / 86400);
  const hh = Math.floor((s % 86400) / 3600);
  const mm = Math.floor((s % 3600) / 60);
  return `${days} д ${pad(hh)}:${pad(mm)}:${pad(s % 60)}`;
}

// Один общий секундный таймер обновляет все счётчики, которые сейчас есть на странице.
function tickCountdowns() {
  for (const el of document.querySelectorAll("[data-countdown]")) {
    el.textContent = countdownText(Number(el.dataset.countdown));
  }
}
setInterval(tickCountdowns, 1000);

function birthdayFields(day, month) {
  const dSel = h("select", { "aria-label": "День", required: true },
    h("option", { value: "" }, "День"),
    Array.from({ length: 31 }, (_, i) => h("option", { value: String(i + 1) }, String(i + 1))));
  const mSel = h("select", { "aria-label": "Месяц", required: true },
    h("option", { value: "" }, "Месяц"),
    MONTHS_GEN.map((m, i) => h("option", { value: String(i + 1) }, m)));
  if (day) dSel.value = String(day);
  if (month) mSel.value = String(month);
  return { node: h("div", { class: "row" }, dSel, mSel), day: () => Number(dSel.value), month: () => Number(mSel.value) };
}

// Что приходится на конкретный день: дни рождения и события.
function itemsOn(data, date) {
  const out = [];
  for (const b of data.birthdays) {
    if (sameDay(dateIn(date.getFullYear(), b.month, b.day), date)) {
      out.push({ icon: "🎂", title: b.username, color: null });
    }
  }
  for (const e of data.events) {
    const base = parseIso(e.date);
    const hit = e.yearly
      ? sameDay(dateIn(date.getFullYear(), base.getMonth() + 1, base.getDate()), date)
      : sameDay(base, date);
    if (hit) out.push({ icon: "📅", title: e.title, color: e.color });
  }
  return out;
}

// Окно-календарь, как в Windows: сетка месяца, сегодня выделено, можно листать месяцы.
function openCalendar(data, focus) {
  let view = new Date(focus.getFullYear(), focus.getMonth(), 1);
  let selected = focus;
  const dlg = h("dialog", { class: "calendar", "aria-label": "Календарь" });
  const inner = h("div", { class: "cal-inner" });
  dlg.append(inner);
  document.body.append(dlg);
  dlg.addEventListener("close", () => dlg.remove());
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });

  const go = (delta) => { view = new Date(view.getFullYear(), view.getMonth() + delta, 1); draw(); };

  function draw() {
    const today = startOfToday();
    const first = new Date(view.getFullYear(), view.getMonth(), 1);
    const total = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate();
    const blanks = (first.getDay() + 6) % 7; // неделя начинается с понедельника

    const cells = [];
    for (let i = 0; i < blanks; i++) cells.push(h("span", { class: "cal-empty" }));
    for (let day = 1; day <= total; day++) {
      const date = new Date(view.getFullYear(), view.getMonth(), day);
      const items = itemsOn(data, date);
      const dots = items.slice(0, 3).map((it) => {
        const dot = h("i", { class: "cal-dot" });
        if (it.color) dot.style.setProperty("--ev", it.color);
        return dot;
      });
      cells.push(h("button", {
        type: "button",
        class: "cal-day" + (sameDay(date, today) ? " today" : "") + (sameDay(date, selected) ? " selected" : ""),
        "aria-label": fmtDay(date) + (items.length ? ", событий: " + items.length : ""),
        "aria-pressed": String(sameDay(date, selected)),
        onclick: () => { selected = date; draw(); },
      }, String(day), h("span", { class: "cal-dots" }, dots)));
    }

    const chosen = itemsOn(data, selected);
    inner.replaceChildren(
      h("div", { class: "cal-head" },
        h("button", { type: "button", class: "btn small", "aria-label": "Предыдущий месяц", onclick: () => go(-1) }, "‹"),
        h("strong", { class: "cal-title" }, MONTHS[view.getMonth()][0].toUpperCase() + MONTHS[view.getMonth()].slice(1) + " " + view.getFullYear()),
        h("button", { type: "button", class: "btn small", "aria-label": "Следующий месяц", onclick: () => go(1) }, "›"),
      ),
      h("div", { class: "cal-grid" },
        WEEKDAYS.map((w) => h("span", { class: "cal-wd" }, w)), cells),
      h("div", { class: "cal-list" },
        h("strong", null, fmtDay(selected) + " " + selected.getFullYear()),
        chosen.length === 0
          ? h("p", { class: "muted" }, "В этот день ничего нет.")
          : h("ul", null, chosen.map((it) => h("li", null, it.icon + " " + it.title))),
      ),
      h("div", { class: "row cal-foot" },
        h("button", { type: "button", class: "btn small", onclick: () => { selected = today; view = new Date(today.getFullYear(), today.getMonth(), 1); draw(); } }, "Сегодня"),
        h("button", { type: "button", class: "btn small", onclick: () => dlg.close() }, "Закрыть"),
      ),
    );
  }
  draw();
  dlg.showModal();
}

// Отправка формы с блокировкой кнопки и показом ошибки.
function submitHandler(errorEl, button, action) {
  return async (event) => {
    event.preventDefault();
    errorEl.textContent = "";
    button.disabled = true;
    try {
      await action();
    } catch (err) {
      errorEl.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  };
}

async function copyText(text, input) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Ссылка скопирована");
  } catch {
    input.select();
    toast("Скопируй ссылку вручную");
  }
}

// ---------- Темы ----------

function inkFor(hex) {
  const n = parseInt(hex.slice(1), 16);
  const lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.6 ? "#111111" : "#ffffff";
}

function applyTheme(theme, accent) {
  const real = theme === "auto" ? (media.matches ? "dark" : "light") : theme;
  const el = document.documentElement;
  el.setAttribute("data-theme", real);
  if (accent) {
    el.style.setProperty("--accent", accent);
    el.style.setProperty("--accent-ink", inkFor(accent));
  } else {
    el.style.removeProperty("--accent");
    el.style.removeProperty("--accent-ink");
  }
  try {
    localStorage.setItem("theme", theme);
    if (accent) localStorage.setItem("accent", accent);
    else localStorage.removeItem("accent");
  } catch { /* localStorage недоступен */ }
}

media.addEventListener("change", () => {
  if (state.user && state.user.theme === "auto") applyTheme("auto", state.user.accent);
});

// ---------- Каркас страницы ----------

function mount(node) {
  root.replaceChildren(node);
  window.scrollTo(0, 0);
}

function shell(content, current) {
  const link = (href, label, key) =>
    h("a", { href, "aria-current": current === key ? "page" : null }, label);
  const nav = h("nav", null,
    link("#/", "Главная", "home"),
    link("#/lists", "Мои списки", "lists"),
    link("#/people", "Друзья", "people"),
    link("#/gifts", "Я дарю", "gifts"),
    link("#/settings", "Настройки", "settings"),
    state.user && state.user.role === "admin" ? link("#/admin", "Админка", "admin") : null,
    h("button", {
      class: "btn small",
      onclick: async () => {
        try { await api("POST", "/api/logout"); } catch { /* всё равно выходим */ }
        state.user = null;
        location.hash = "#/login";
      },
    }, "Выйти"),
  );
  return h("div", null,
    h("header", { class: "topbar" }, h("a", { class: "brand", href: "#/" }, "Вишлист"), nav),
    h("main", { class: "page" }, content),
  );
}

// ---------- Экраны: вход, настройка, приглашение ----------

function loginView() {
  const username = h("input", { type: "text", id: "u", autocomplete: "username", required: true });
  const password = h("input", { type: "password", id: "p", autocomplete: "current-password", required: true });
  const error = h("p", { class: "error", role: "alert" });
  const button = h("button", { class: "btn primary block", type: "submit" }, "Войти");
  const form = h("form", { onsubmit: submitHandler(error, button, async () => {
      await api("POST", "/api/login", { username: username.value, password: password.value });
      await loadMe();
      goAfterLogin();
    }) },
    h("div", { class: "field" }, h("label", { for: "u" }, "Ник"), username),
    h("div", { class: "field" }, h("label", { for: "p" }, "Пароль"), password),
    button, error,
  );
  return h("div", { class: "center" },
    h("div", { class: "tag-card" },
      h("h1", null, "Вишлист"),
      h("p", { class: "muted" }, "Нет аккаунта? Попроси у администратора ссылку-приглашение."),
      form),
  );
}

function setupView() {
  const token = h("input", { type: "password", id: "t", autocomplete: "off", required: true });
  const username = h("input", { type: "text", id: "u", autocomplete: "username", required: true });
  const password = h("input", { type: "password", id: "p", autocomplete: "new-password", required: true });
  const error = h("p", { class: "error", role: "alert" });
  const button = h("button", { class: "btn primary block", type: "submit" }, "Создать администратора");
  const form = h("form", { onsubmit: submitHandler(error, button, async () => {
      await api("POST", "/api/setup", { token: token.value, username: username.value, password: password.value });
      await loadMe();
      location.hash = "#/admin";
    }) },
    h("div", { class: "field" }, h("label", { for: "t" }, "Код настройки"), token),
    h("div", { class: "field" }, h("label", { for: "u" }, "Ник администратора"), username),
    h("div", { class: "field" }, h("label", { for: "p" }, "Пароль"), password),
    button, error,
  );
  return h("div", { class: "center" },
    h("div", { class: "tag-card" },
      h("h1", null, "Первый запуск"),
      h("p", { class: "muted" }, "Код настройки задан при установке (секрет SETUP_TOKEN). Работает, пока в базе нет ни одного пользователя."),
      form),
  );
}

async function inviteView(code) {
  let info;
  try {
    info = await api("GET", "/api/invite/" + encodeURIComponent(code));
  } catch (err) {
    return h("div", { class: "center" },
      h("div", { class: "tag-card" },
        h("h1", null, "Ссылка не работает"),
        h("p", null, err.message),
        h("p", { class: "muted" }, "Попроси администратора выпустить новую."),
        h("a", { href: "#/login" }, "Ко входу")),
    );
  }
  const isReset = info.kind === "reset";
  const username = h("input", { type: "text", id: "u", autocomplete: "username", required: true });
  const password = h("input", { type: "password", id: "p", autocomplete: "new-password", required: true });
  const repeat = h("input", { type: "password", id: "p2", autocomplete: "new-password", required: true });
  const bday = birthdayFields();
  const error = h("p", { class: "error", role: "alert" });
  const button = h("button", { class: "btn primary block", type: "submit" },
    isReset ? "Сохранить пароль" : "Создать аккаунт");
  const form = h("form", { onsubmit: submitHandler(error, button, async () => {
      if (password.value !== repeat.value) throw new Error("Пароли не совпадают.");
      if (isReset) await api("POST", "/api/reset", { code, password: password.value });
      else await api("POST", "/api/register", {
        code, username: username.value, password: password.value,
        birth_day: bday.day(), birth_month: bday.month(),
      });
      await loadMe();
      goAfterLogin();
    }) },
    isReset ? null : h("div", { class: "field" }, h("label", { for: "u" }, "Придумай ник"), username),
    isReset ? null : h("div", { class: "field" }, h("label", null, "День рождения"), bday.node,
      h("span", { class: "muted" }, "Друзья увидят только день и месяц, без года")),
    h("div", { class: "field" }, h("label", { for: "p" }, isReset ? "Новый пароль" : "Пароль"), password,
      h("span", { class: "muted" }, "Не короче 8 символов")),
    h("div", { class: "field" }, h("label", { for: "p2" }, "Повтори пароль"), repeat),
    button, error,
  );
  return h("div", { class: "center" },
    h("div", { class: "tag-card" },
      h("h1", null, isReset ? "Новый пароль" : "Тебя пригласили"),
      isReset ? h("p", { class: "muted" }, "Аккаунт: " + (info.username || "")) : null,
      form),
  );
}

// ---------- Экраны: главная, настройки ----------

async function homeView() {
  const user = state.user;
  const [data, feed] = await Promise.all([api("GET", "/api/timers"), api("GET", "/api/feed")]);
  const today = startOfToday();

  const items = [];
  for (const b of data.birthdays) {
    items.push({
      icon: "🎂", color: null, date: nextYearly(b.month, b.day),
      title: b.id === user.id ? b.username + " (ты)" : b.username,
    });
  }
  for (const e of data.events) {
    const base = parseIso(e.date);
    const date = e.yearly ? nextYearly(base.getMonth() + 1, base.getDate()) : base;
    if (date < today) continue; // прошедшие разовые события в ленте не нужны
    items.push({ icon: "📅", title: e.title, color: e.color, date });
  }
  items.sort((a, b) => a.date - b.date);

  const cards = items.map((it) => {
    const count = h("span", { class: "countdown", "data-countdown": String(it.date.getTime()) }, countdownText(it.date.getTime()));
    const card = h("button", {
      type: "button",
      class: "timer-card" + (sameDay(it.date, today) ? " today" : ""),
      onclick: () => openCalendar(data, it.date),
    },
      h("span", { class: "timer-title" }, it.icon + " " + it.title),
      h("span", { class: "timer-date" }, fmtDay(it.date)),
      count,
    );
    if (it.color) card.style.setProperty("--ev", it.color);
    return card;
  });

  let banner = null;
  if (!user.birth_day || !user.birth_month) {
    const fields = birthdayFields();
    const error = h("p", { class: "error", role: "alert" });
    const button = h("button", { class: "btn primary", type: "submit" }, "Сохранить");
    banner = h("form", { class: "card",
      onsubmit: submitHandler(error, button, async () => {
        await api("PATCH", "/api/me/birthday", { birth_day: fields.day(), birth_month: fields.month() });
        user.birth_day = fields.day();
        user.birth_month = fields.month();
        render();
      }) },
      h("h2", null, "Когда у тебя день рождения?"),
      h("p", { class: "muted" }, "Друзья увидят таймер до него. Год не нужен."),
      h("div", { class: "row" }, h("div", { class: "grow" }, fields.node), button),
      error,
    );
  }

  return shell(h("div", null,
    h("h1", null, "Привет, " + user.username),
    banner,
    h("section", { class: "card" },
      h("h2", null, "Ближайшие даты"),
      cards.length === 0
        ? h("p", { class: "muted" }, "Пока дат нет. Они появятся, когда друзья укажут дни рождения.")
        : h("div", { class: "timers" }, cards),
    ),
    h("section", { class: "card" },
      h("h2", null, "Новое у друзей"),
      feed.items.length === 0
        ? h("p", { class: "muted" }, "Пока ничего нового. Загляни в ", h("a", { href: "#/people" }, "раздел друзей"), ".")
        : h("div", { class: "feed" }, feed.items.map((w) =>
            h("a", { class: "feed-item", href: `#/list/${w.wishlist_id}` },
              wishImage(w.image_url, "feed-img"),
              h("span", { class: "feed-text" },
                h("strong", null, w.title),
                h("span", { class: "muted" }, w.owner_name + " · " + w.list_title),
              ),
            ))),
    ),
    h("section", { class: "card" },
      h("h2", null, "Мои вишлисты"),
      h("p", { class: "muted" }, "Создавай списки и добавляй в них желания."),
      h("a", { class: "btn primary", href: "#/lists" }, "Открыть мои списки"),
    ),
  ), "home");
}

function settingsView() {
  const user = state.user;
  const current = user.theme;

  const save = async (theme, accent) => {
    await api("PATCH", "/api/me/settings", { theme, accent });
    user.theme = theme;
    user.accent = accent;
    applyTheme(theme, accent);
    render();
  };

  const swatches = THEMES.map((t) =>
    h("button", {
      class: "swatch" + (t.id === "auto" ? " swatch-auto" : ""),
      type: "button",
      "data-theme": t.id === "auto" ? null : t.id,
      "aria-pressed": String(t.id === current),
      onclick: () => save(t.id, user.accent).catch((e) => toast(e.message)),
    }, h("div", { class: "swatch-preview" }), h("span", { class: "swatch-name" }, t.name)),
  );

  const color = h("input", { type: "color", id: "accent", value: user.accent || "#8b7cff" });
  color.addEventListener("change", () => save(current, color.value).catch((e) => toast(e.message)));

  const cur = h("input", { type: "password", id: "cur", autocomplete: "current-password", required: true });
  const next = h("input", { type: "password", id: "next", autocomplete: "new-password", required: true });
  const error = h("p", { class: "error", role: "alert" });
  const button = h("button", { class: "btn primary", type: "submit" }, "Сменить пароль");
  const pwForm = h("form", { onsubmit: submitHandler(error, button, async () => {
      await api("POST", "/api/me/password", { current: cur.value, next: next.value });
      cur.value = ""; next.value = "";
      toast("Пароль изменён");
    }) },
    h("div", { class: "field" }, h("label", { for: "cur" }, "Текущий пароль"), cur),
    h("div", { class: "field" }, h("label", { for: "next" }, "Новый пароль"), next),
    button, error,
  );

  const bookmarkLink = h("a", {
    class: "btn primary bookmarklet", draggable: "true",
    href: "javascript:" + encodeURIComponent(bookmarkletCode(location.origin)),
    onclick: (e) => { e.preventDefault(); toast("Не нажимай, а перетащи эту кнопку на панель закладок"); },
  }, "В вишлист");
  const copyHelper = h("input", { type: "text" });
  const bday = birthdayFields(user.birth_day, user.birth_month);
  const bdayError = h("p", { class: "error", role: "alert" });
  const bdayButton = h("button", { class: "btn primary", type: "submit" }, "Сохранить");
  const bdayForm = h("form", { onsubmit: submitHandler(bdayError, bdayButton, async () => {
      await api("PATCH", "/api/me/birthday", { birth_day: bday.day(), birth_month: bday.month() });
      user.birth_day = bday.day();
      user.birth_month = bday.month();
      toast("Сохранено");
    }) },
    h("div", { class: "field" }, bday.node, h("span", { class: "muted" }, "Другие видят только день и месяц")),
    bdayButton, bdayError,
  );

  return shell(h("div", null,
    h("h1", null, "Настройки"),
    h("section", { class: "card" },
      h("h2", null, "Тема оформления"),
      h("div", { class: "swatches" }, swatches),
    ),
    h("section", { class: "card" },
      h("h2", null, "Акцентный цвет"),
      h("div", { class: "row" },
        color,
        h("button", { class: "btn small", type: "button",
          onclick: () => save(current, null).catch((e) => toast(e.message)) }, "Вернуть цвет темы"),
      ),
    ),
    h("section", { class: "card" }, h("h2", null, "День рождения"), bdayForm),
    h("section", { class: "card" },
      h("h2", null, "Закладка для магазинов"),
      h("p", { class: "muted" }, "Если магазин (например, Читай-город) не даёт сайту прочитать страницу, добавляй желания закладкой: на странице товара нажми её, и откроется форма с уже заполненными названием, картинкой и ценой."),
      h("div", { class: "row" },
        bookmarkLink,
        h("button", { class: "btn small", type: "button", onclick: () => copyText("javascript:" + bookmarkletCode(location.origin), copyHelper) }, "Скопировать код")),
      h("p", { class: "muted" }, "Перетащи кнопку «В вишлист» на панель закладок браузера. На телефоне создай любую закладку, а потом замени её адрес на скопированный код."),
    ),
    h("section", { class: "card" }, h("h2", null, "Пароль"), pwForm),
  ), "settings");
}

// ---------- Вишлисты ----------

const PRIORITIES = { 1: "Очень хочу", 2: "Хочу", 3: "Было бы неплохо" };
const VISIBILITY = { members: "Видят все друзья", private: "Только я" };
const CURRENCIES = ["₽", "$", "€"];

// Общее модальное окно: build(dlg) возвращает содержимое.
function openModal(build) {
  const dlg = h("dialog", { class: "modal" });
  dlg.append(h("div", { class: "cal-inner" }, build(dlg)));
  document.body.append(dlg);
  dlg.addEventListener("close", () => dlg.remove());
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  dlg.showModal();
  return dlg;
}

const fmtPrice = (w) =>
  w.price === null || w.price === undefined ? "" : Number(w.price).toLocaleString("ru-RU") + " " + w.currency;
const safeHttp = (url) => typeof url === "string" && /^https?:\/\//i.test(url);
function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "ссылка"; }
}
function wishImage(url, cls) {
  if (!safeHttp(url)) return null;
  const img = h("img", { class: cls, src: url, alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
  img.addEventListener("error", () => img.remove());
  return img;
}

function selectField(id, label, options, value) {
  const sel = h("select", { id },
    options.map(([v, text]) => h("option", { value: String(v) }, text)));
  sel.value = String(value);
  return { sel, node: h("div", { class: "field" }, h("label", { for: id }, label), sel) };
}

function openWishDialog(listId, wish, done, prefill) {
  const src = wish || prefill || {};
  openModal((dlg) => {
    // Откуда взято желание: Steam или ничего (обычная ссылка). Сохраняем при редактировании.
    let source = src.source || null;
    let sourceId = src.source_id || null;

    const title = h("input", { type: "text", id: "wt", maxlength: "120", required: true, value: src.title || "" });
    const url = h("input", { type: "url", id: "wu", placeholder: "https://…", value: src.url || "" });
    const price = h("input", { type: "text", id: "wp", inputmode: "decimal", placeholder: "Например: 1999",
      value: src.price !== null && src.price !== undefined ? String(src.price) : "" });
    const currency = selectField("wc", "Валюта", CURRENCIES.map((c) => [c, c]), CURRENCIES.includes(src.currency) ? src.currency : "₽");
    const priority = selectField("wr", "Насколько хочется",
      Object.entries(PRIORITIES), src.priority || 2);
    const image = h("input", { type: "url", id: "wi", placeholder: "https://… (необязательно)", value: src.image_url || "" });
    const note = h("textarea", { id: "wn", maxlength: "500", rows: "3" }, src.note || "");
    const error = h("p", { class: "error", role: "alert" });
    const button = h("button", { class: "btn primary", type: "submit" }, "Сохранить");

    // Автозаполнение: ссылка (Steam или любой магазин) или название игры.
    const finder = h("input", { type: "text", id: "wf", autocomplete: "off", placeholder: "Ссылка на товар или название игры" });
    const findBtn = h("button", { class: "btn", type: "button" }, "Найти");
    const findMsg = h("p", { class: "muted find-msg", role: "status" });
    const results = h("div", { class: "find-results" });

    const fill = (item) => {
      if (item.title) title.value = item.title;
      if (item.url) url.value = item.url;
      if (item.price !== null && item.price !== undefined) price.value = String(item.price);
      if (item.currency) currency.sel.value = item.currency;
      if (item.image_url) image.value = item.image_url;
      source = item.source || null;
      sourceId = item.source_id || null;
    };

    async function lookup(query) {
      findMsg.textContent = "Ищу…";
      results.replaceChildren();
      findBtn.disabled = true;
      try {
        const r = await api("POST", "/api/lookup", { query });
        if (r.candidates) {
          findMsg.textContent = r.candidates.length ? "Выбери игру:" : "В Steam ничего не нашлось. Заполни поля вручную.";
          results.replaceChildren(...r.candidates.map((cnd) => h("button", {
            type: "button", class: "find-item",
            onclick: () => lookup(`https://store.steampowered.com/app/${cnd.id}/`),
          },
            wishImage(cnd.image_url, "find-img"),
            h("span", null, cnd.title + (cnd.price !== null ? " — " + cnd.price.toLocaleString("ru-RU") + " " + cnd.currency : "")),
          )));
        } else if (r.found) {
          fill(r.item);
          findMsg.textContent = r.item.source === "steam"
            ? "Игра из Steam найдена. Проверь поля и сохрани."
            : "Заполнено. Проверь поля и сохрани.";
        } else {
          findMsg.textContent = r.message || "Ничего не нашлось.";
        }
      } catch (err) {
        findMsg.textContent = err.message;
      } finally {
        findBtn.disabled = false;
      }
    }
    findBtn.addEventListener("click", () => { if (finder.value.trim()) lookup(finder.value.trim()); });
    finder.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); findBtn.click(); }
    });

    return h("form", { onsubmit: submitHandler(error, button, async () => {
        const body = {
          title: title.value, url: url.value, price: price.value, currency: currency.sel.value,
          priority: Number(priority.sel.value), image_url: image.value, note: note.value,
          source, source_id: sourceId,
        };
        if (wish) await api("PUT", `/api/wishes/${wish.id}`, body);
        else await api("POST", `/api/wishlists/${listId}/wishes`, body);
        dlg.close();
        done();
      }) },
      h("h2", null, wish ? "Изменить желание" : "Новое желание"),
      h("div", { class: "find-box" },
        h("label", { for: "wf" }, "Автозаполнение"),
        h("div", { class: "row" }, h("div", { class: "grow" }, finder), findBtn),
        findMsg, results),
      h("div", { class: "field" }, h("label", { for: "wt" }, "Название"), title),
      h("div", { class: "field" }, h("label", { for: "wu" }, "Ссылка на товар"), url),
      h("div", { class: "row" },
        h("div", { class: "grow field" }, h("label", { for: "wp" }, "Цена"), price),
        currency.node),
      priority.node,
      h("div", { class: "field" }, h("label", { for: "wi" }, "Ссылка на картинку"), image),
      h("div", { class: "field" }, h("label", { for: "wn" }, "Заметка (размер, цвет, версия…)"), note),
      h("div", { class: "row" }, button,
        h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Отмена")),
      error,
    );
  });
}

// Окно игры: трейлер и скриншоты из Steam.
async function openGameDialog(wish) {
  const content = h("div", null, h("p", { class: "muted" }, "Загружаю…"));
  const dlg = openModal((d) => h("div", null,
    h("div", { class: "game-bar" },
      h("h2", null, wish.title),
      h("button", { class: "btn small", type: "button", onclick: () => d.close() }, "Закрыть")),
    content));
  dlg.classList.add("wide");
  try {
    const { game } = await api("GET", `/api/games/steam/${encodeURIComponent(wish.source_id)}`);
    content.replaceChildren(...renderGame(game));
  } catch (err) {
    content.replaceChildren(h("p", { class: "error" }, err.message));
  }
}

function renderGame(game) {
  const media = [
    ...game.movies.map((m) => ({ kind: "video", src: m.url, thumb: m.thumb || game.header_image, label: m.name })),
    ...game.screenshots.map((x) => ({ kind: "img", src: x.full, thumb: x.thumb, label: "Скриншот" })),
  ];
  const stage = h("div", { class: "stage" });
  const strip = h("div", { class: "strip" });
  const thumbs = [];

  function show(i) {
    const m = media[i];
    stage.replaceChildren(m.kind === "video"
      ? h("video", { controls: true, playsinline: true, preload: "metadata", poster: m.thumb || null, src: m.src })
      : h("img", { class: "stage-img", src: m.src, alt: m.label, referrerpolicy: "no-referrer" }));
    thumbs.forEach((t, k) => t.setAttribute("aria-pressed", String(k === i)));
  }
  media.forEach((m, i) => {
    const t = h("button", { type: "button", class: "strip-item", "aria-label": m.kind === "video" ? "Трейлер: " + m.label : "Скриншот " + (i + 1),
      onclick: () => show(i) },
      m.thumb ? h("img", { src: m.thumb, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }) : null,
      m.kind === "video" ? h("span", { class: "play" }, "▶") : null);
    thumbs.push(t);
    strip.append(t);
  });

  let priceText = "";
  if (game.price) {
    const now = game.price.value.toLocaleString("ru-RU") + " " + game.price.currency;
    priceText = game.price.discount > 0
      ? `${now} (−${game.price.discount}%, было ${game.price.initial.toLocaleString("ru-RU")} ${game.price.currency})`
      : now;
  } else if (game.is_free) {
    priceText = "Бесплатно";
  }
  const facts = [game.release_date ? "Выход: " + game.release_date : null, game.genres.length ? game.genres.join(", ") : null]
    .filter(Boolean).join(" · ");

  const out = [];
  if (media.length) { out.push(stage, strip); show(0); }
  else out.push(h("p", { class: "muted" }, "Для этой игры Steam не отдал скриншоты и трейлеры."));
  out.push(
    priceText ? h("p", { class: "game-price" }, priceText) : null,
    facts ? h("p", { class: "muted" }, facts) : null,
    game.description ? h("p", null, game.description) : null,
    h("a", { class: "btn small", href: game.store_url, target: "_blank", rel: "noopener noreferrer" }, "Открыть в Steam"),
  );
  return out.filter(Boolean);
}

function openListDialog(list, done, onCreated) {
  openModal((dlg) => {
    const title = h("input", { type: "text", id: "lt", maxlength: "60", required: true, value: list ? list.title : "" });
    const desc = h("input", { type: "text", id: "ld", maxlength: "200", value: list && list.description ? list.description : "" });
    const vis = selectField("lv", "Кто видит список", Object.entries(VISIBILITY), list ? list.visibility : "members");
    const error = h("p", { class: "error", role: "alert" });
    const button = h("button", { class: "btn primary", type: "submit" }, "Сохранить");
    return h("form", { onsubmit: submitHandler(error, button, async () => {
        const body = { title: title.value, description: desc.value, visibility: vis.sel.value };
        if (list) {
          await api("PATCH", `/api/wishlists/${list.id}`, body);
          dlg.close();
          done();
        } else {
          const r = await api("POST", "/api/wishlists", body);
          dlg.close();
          if (onCreated) onCreated(r.id);
          else location.hash = `#/list/${r.id}`;
        }
      }) },
      h("h2", null, list ? "Изменить список" : "Новый список"),
      h("div", { class: "field" }, h("label", { for: "lt" }, "Название"), title),
      h("div", { class: "field" }, h("label", { for: "ld" }, "Описание"), desc),
      vis.node,
      h("div", { class: "row" }, button,
        h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Отмена")),
      error,
    );
  });
}

function listCard(l, showVisibility) {
  return h("a", { class: "list-card", href: `#/list/${l.id}` },
    h("strong", null, l.title),
    l.description ? h("span", { class: "muted" }, l.description) : null,
    h("span", { class: "muted" }, `Желаний: ${l.active}` + (l.total > l.active ? ` (получено: ${l.total - l.active})` : "")),
    showVisibility ? h("span", { class: "badge" }, VISIBILITY[l.visibility]) : null,
  );
}

async function listsView() {
  const { lists } = await api("GET", "/api/wishlists");
  return shell(h("div", null,
    h("div", { class: "list-head" },
      h("h1", null, "Мои списки"),
      h("button", { class: "btn primary", type: "button", onclick: () => openListDialog(null, render) }, "Новый список"),
    ),
    lists.length === 0
      ? h("div", { class: "card" }, h("p", { class: "muted" }, "Списков пока нет. Создай первый, например «День рождения» или «Просто хочу»."))
      : h("div", { class: "lists" }, lists.map((l) => listCard(l, true))),
  ), "lists");
}

const listPrefs = { sort: "priority", hideReceived: false };
const byPrice = (dir) => (a, b) => {
  if (a.price === null && b.price === null) return 0;
  if (a.price === null) return 1;
  if (b.price === null) return -1;
  return dir * (a.price - b.price);
};
const SORTERS = {
  priority: (a, b) => a.priority - b.priority || b.id - a.id,
  newest: (a, b) => b.id - a.id,
  cheap: byPrice(1),
  expensive: byPrice(-1),
};

async function listView(id) {
  if (!Number.isInteger(id)) throw new Error("Список не найден.");
  const { list, wishes } = await api("GET", `/api/wishlists/${id}`);
  const mine = list.mine;
  const grid = h("div", { class: "wishes" });

  function card(w) {
    const price = fmtPrice(w);
    const toggle = async () => {
      try { await api("POST", `/api/wishes/${w.id}/received`, { received: !w.received }); render(); }
      catch (err) { toast(err.message); }
    };
    const remove = async () => {
      if (!confirm("Удалить это желание?")) return;
      try { await api("DELETE", `/api/wishes/${w.id}`); render(); }
      catch (err) { toast(err.message); }
    };
    return h("article", { class: "wish" + (w.received ? " received" : "") },
      wishImage(w.image_url, "wish-img"),
      h("div", { class: "wish-body" },
        h("div", { class: "wish-top" },
          h("span", { class: "prio p" + w.priority }, PRIORITIES[w.priority]),
          w.received ? h("span", { class: "badge" }, "Получено") : null),
        h("h3", { class: "wish-title" }, w.title),
        price ? h("div", { class: "wish-price" }, price) : null,
        w.note ? h("p", { class: "wish-note" }, w.note) : null,
        w.source === "steam"
          ? h("button", { class: "btn small", type: "button", onclick: () => openGameDialog(w) }, "Скриншоты и трейлер")
          : null,
        safeHttp(w.url)
          ? h("a", { class: "btn small", href: w.url, target: "_blank", rel: "noopener noreferrer nofollow" }, "Открыть: " + hostOf(w.url))
          : null,
        mine ? h("div", { class: "row wish-actions" },
          h("button", { class: "btn small", type: "button", onclick: () => openWishDialog(list.id, w, render) }, "Изменить"),
          h("button", { class: "btn small", type: "button", onclick: toggle }, w.received ? "Вернуть в список" : "Получил(а)"),
          h("button", { class: "btn small danger", type: "button", onclick: remove }, "Удалить"),
        ) : null,
        mine ? null : giftBlock(w),
      ),
    );
  }

  function draw() {
    const shown = wishes
      .filter((w) => !(listPrefs.hideReceived && w.received))
      .sort((a, b) => (a.received - b.received) || SORTERS[listPrefs.sort](a, b));
    grid.replaceChildren(...(shown.length
      ? shown.map(card)
      : [h("p", { class: "muted" }, mine ? "Список пуст. Добавь первое желание." : "В списке пока ничего нет.")]));
  }

  const sortSel = h("select", { id: "sort", "aria-label": "Сортировка" },
    [["priority", "По важности"], ["newest", "Сначала новые"], ["cheap", "Сначала дешёвые"], ["expensive", "Сначала дорогие"]]
      .map(([v, t]) => h("option", { value: v }, t)));
  sortSel.value = listPrefs.sort;
  sortSel.addEventListener("change", () => { listPrefs.sort = sortSel.value; draw(); });
  const hide = h("input", { type: "checkbox", id: "hide" });
  hide.checked = listPrefs.hideReceived;
  hide.addEventListener("change", () => { listPrefs.hideReceived = hide.checked; draw(); });
  draw();

  return shell(h("div", null,
    h("a", { href: mine ? "#/lists" : `#/user/${list.owner_id}` }, mine ? "← Мои списки" : "← " + list.owner_name),
    h("div", { class: "list-head" },
      h("div", null,
        h("h1", null, list.title),
        list.description ? h("p", null, list.description) : null,
        mine ? h("span", { class: "badge" }, VISIBILITY[list.visibility]) : h("span", { class: "muted" }, "Список человека: " + list.owner_name),
      ),
      mine ? h("div", { class: "row" },
        h("button", { class: "btn primary", type: "button", onclick: () => openWishDialog(list.id, null, render) }, "Добавить желание"),
        h("button", { class: "btn", type: "button", onclick: () => openListDialog(list, render) }, "Изменить список"),
        h("button", { class: "btn danger", type: "button", onclick: async () => {
          if (!confirm("Удалить список и все желания в нём?")) return;
          try { await api("DELETE", `/api/wishlists/${list.id}`); location.hash = "#/lists"; }
          catch (err) { toast(err.message); }
        } }, "Удалить список"),
      ) : null,
    ),
    h("div", { class: "toolbar" },
      sortSel,
      h("label", { class: "check", for: "hide" }, hide, " Скрыть полученное"),
    ),
    grid,
  ), mine ? "lists" : "people");
}

async function peopleView() {
  const { people } = await api("GET", "/api/people");
  return shell(h("div", null,
    h("h1", null, "Друзья"),
    h("div", { class: "lists" }, people.map((p) => h("a", {
      class: "list-card", href: p.id === state.user.id ? "#/lists" : `#/user/${p.id}`,
    },
      h("strong", null, p.username + (p.id === state.user.id ? " (это ты)" : "")),
      h("span", { class: "muted" }, p.id === state.user.id ? "Твои списки" : `Открытых списков: ${p.lists}`),
    ))),
  ), "people");
}

async function userView(id) {
  if (!Number.isInteger(id)) throw new Error("Человек не найден.");
  if (id === state.user.id) { location.hash = "#/lists"; return h("div"); }
  const { person, lists } = await api("GET", `/api/people/${id}/wishlists`);
  return shell(h("div", null,
    h("a", { href: "#/people" }, "← Друзья"),
    h("h1", null, person.username),
    lists.length === 0
      ? h("div", { class: "card" }, h("p", { class: "muted" }, "У этого человека пока нет открытых списков."))
      : h("div", { class: "lists" }, lists.map((l) => listCard(l, false))),
  ), "people");
}

// ---------- Подарки: «Я подарю это» и складчина ----------
// Эти данные приходят только гостям списка. Владельцу сервер их не отдаёт, так что сюрприз сохраняется.

const money = (n, cur) => Number(n).toLocaleString("ru-RU") + " " + cur;

// Окно с необязательной суммой (для начала складчины и для вклада).
function openAmountDialog(w, heading, submitLabel, action) {
  openModal((dlg) => {
    const amount = h("input", { type: "text", id: "am", inputmode: "decimal", placeholder: "Например: 1000" });
    const error = h("p", { class: "error", role: "alert" });
    const button = h("button", { class: "btn primary", type: "submit" }, submitLabel);
    return h("form", { onsubmit: submitHandler(error, button, async () => {
        await action(amount.value);
        dlg.close();
        render();
      }) },
      h("h2", null, heading),
      h("p", { class: "muted" }, w.title + (w.price !== null ? " · " + money(w.price, w.currency) : "")),
      h("div", { class: "field" },
        h("label", { for: "am" }, "Сколько готов вложить, " + w.currency + " (необязательно)"),
        amount,
        h("span", { class: "muted" }, "Сумму увидят другие участники, но не тот, кому дарим")),
      h("div", { class: "row" }, button,
        h("button", { class: "btn", type: "button", onclick: () => dlg.close() }, "Отмена")),
      error,
    );
  });
}

function giftBlock(w) {
  if (w.received) return null;
  const g = w.gift;
  const act = (fn, confirmText) => async () => {
    if (confirmText && !confirm(confirmText)) return;
    try { await fn(); render(); } catch (err) { toast(err.message); }
  };
  const btn = (label, onclick, cls) => h("button", { class: "btn small" + (cls ? " " + cls : ""), type: "button", onclick }, label);

  // Свободно
  if (!g) {
    return h("div", { class: "gift" }, h("div", { class: "row" },
      btn("Я подарю это", act(() => api("POST", `/api/wishes/${w.id}/reserve`, { mode: "solo" })), "primary"),
      btn("Собрать складчину", () => openAmountDialog(w, "Собрать складчину", "Начать",
        (amount) => api("POST", `/api/wishes/${w.id}/reserve`, { mode: "group", amount }))),
    ));
  }

  // Один человек дарит сам
  if (g.mode === "solo") {
    return h("div", { class: "gift" },
      h("p", { class: "gift-text" }, g.mine ? "🎁 Ты это подаришь" : "🎁 Это подарит " + g.by.username),
      g.mine ? btn("Отменить", act(() => api("DELETE", `/api/wishes/${w.id}/reserve`), "Отказаться от подарка?")) : null,
    );
  }

  // Складчина
  const total = g.participants.reduce((sum, p) => sum + (p.amount || 0), 0);
  const progress = w.price !== null
    ? (total > 0 ? `собрано ${money(total, w.currency)} из ${money(w.price, w.currency)}` : `нужно ${money(w.price, w.currency)}`)
    : (total > 0 ? `собрано ${money(total, w.currency)}` : "");
  const people = g.participants.map((p) =>
    (p.mine ? "ты" : p.username) + (p.amount !== null ? " — " + money(p.amount, w.currency) : ""));
  const actions = [];
  if (g.mine) {
    actions.push(btn("Закрыть складчину", act(() => api("DELETE", `/api/wishes/${w.id}/reserve`),
      "Закрыть складчину? Участники освободятся, желание снова будет свободным.")));
    actions.push(btn("Изменить сумму", () => openAmountDialog(w, "Твой вклад", "Сохранить",
      (amount) => api("POST", `/api/wishes/${w.id}/contribute`, { amount }))));
  } else if (g.joined) {
    actions.push(btn("Изменить сумму", () => openAmountDialog(w, "Твой вклад", "Сохранить",
      (amount) => api("POST", `/api/wishes/${w.id}/contribute`, { amount }))));
    actions.push(btn("Выйти", act(() => api("DELETE", `/api/wishes/${w.id}/contribute`), "Выйти из складчины?")));
  } else {
    actions.push(btn("Присоединиться", () => openAmountDialog(w, "Присоединиться к складчине", "Вступить",
      (amount) => api("POST", `/api/wishes/${w.id}/contribute`, { amount })), "primary"));
  }
  return h("div", { class: "gift" },
    h("p", { class: "gift-text" }, `🎁 Складчина от ${g.mine ? "тебя" : g.by.username}` + (progress ? ": " + progress : "")),
    people.length ? h("p", { class: "muted gift-people" }, "Участвуют: " + people.join(", ")) : null,
    h("div", { class: "row" }, actions),
  );
}

async function giftsView() {
  const { gifts } = await api("GET", "/api/gifts");
  const byOwner = new Map();
  for (const g of gifts) {
    if (!byOwner.has(g.owner_name)) byOwner.set(g.owner_name, []);
    byOwner.get(g.owner_name).push(g);
  }
  const sections = [...byOwner.entries()].map(([owner, items]) => h("section", { class: "card" },
    h("h2", null, "Для " + owner),
    h("div", { class: "feed" }, items.map((g) => {
      let status;
      if (g.received) status = "Уже исполнено";
      else if (g.mode === "solo") status = "Дарю сам(а)";
      else status = (g.organizer ? "Моя складчина" : "Участвую в складчине")
        + (g.amount !== null ? " · " + money(g.amount, g.currency) : "");
      return h("a", { class: "feed-item", href: `#/list/${g.wishlist_id}` },
        wishImage(g.image_url, "feed-img"),
        h("span", { class: "feed-text" },
          h("strong", null, g.title),
          h("span", { class: "muted" }, status),
          g.price !== null ? h("span", { class: "muted" }, money(g.price, g.currency)) : null,
        ),
      );
    })),
  ));
  return shell(h("div", null,
    h("h1", null, "Я дарю"),
    h("p", { class: "muted" }, "Здесь видно только тебе: что ты взял(а) и в каких складчинах участвуешь."),
    sections.length ? sections : h("div", { class: "card" },
      h("p", { class: "muted" }, "Пока ничего. Загляни в списки друзей и нажми «Я подарю это» у нужного желания.")),
  ), "gifts");
}

// ---------- Закладка для магазинов ----------

// Код закладки. Он выполняется на странице магазина, в браузере самого человека, поэтому
// магазин не может его заблокировать: берёт название, картинку и цену со страницы и открывает наш сайт.
function bookmarkletCode(origin) {
  return "(function(){var d=document,q=function(s){var e=d.querySelector(s);return e?(e.getAttribute('content')||''):''};" +
    "var t=q('meta[property=\"og:title\"]')||q('meta[name=\"twitter:title\"]'),i=q('meta[property=\"og:image\"]')||q('meta[name=\"twitter:image\"]')," +
    "p=q('meta[property=\"product:price:amount\"]')||q('meta[property=\"og:price:amount\"]'),c=q('meta[property=\"product:price:currency\"]')||q('meta[property=\"og:price:currency\"]');" +
    "try{var ss=d.querySelectorAll('script[type=\"application/ld+json\"]');for(var a=0;a<ss.length;a++){var j=JSON.parse(ss[a].textContent);" +
    "var arr=Array.isArray(j)?j:(j['@graph']||[j]);for(var k=0;k<arr.length;k++){var o=arr[k];" +
    "if(o&&(o['@type']==='Product'||(Array.isArray(o['@type'])&&o['@type'].indexOf('Product')>-1))){t=t||o.name;" +
    "if(!i&&o.image){i=Array.isArray(o.image)?o.image[0]:o.image;if(i&&i.url)i=i.url}" +
    "var f=Array.isArray(o.offers)?o.offers[0]:o.offers;if(f){p=p||f.price||f.lowPrice;c=c||f.priceCurrency}}}}}catch(e){}" +
    "try{i=i?new URL(String(i),location.href).href:''}catch(e){i=''}" +
    "var u=new URLSearchParams({t:String(t||d.title||'').slice(0,120),u:location.href,i:String(i||''),p:String(p||''),c:String(c||'')});" +
    "window.open(" + JSON.stringify(origin) + "+'/#/add?'+u.toString(),'_blank')})();";
}

const CURRENCY_BY_CODE = { RUB: "₽", RUR: "₽", USD: "$", EUR: "€" };

async function addView(hash) {
  const q = new URLSearchParams(hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "");
  const rawPrice = Number(String(q.get("p") || "").replace(/\s/g, "").replace(",", "."));
  const prefill = {
    title: (q.get("t") || "").slice(0, 120),
    url: /^https?:\/\//i.test(q.get("u") || "") ? q.get("u") : "",
    image_url: /^https:\/\//i.test(q.get("i") || "") ? q.get("i") : "",
    price: Number.isFinite(rawPrice) && rawPrice >= 0 && String(q.get("p") || "").trim() !== "" ? rawPrice : null,
    currency: CURRENCY_BY_CODE[String(q.get("c") || "").toUpperCase()] || "₽",
  };
  const { lists } = await api("GET", "/api/wishlists");
  const finish = (listId) => { location.hash = `#/list/${listId}`; };

  let body;
  if (lists.length === 0) {
    body = [
      h("p", { class: "muted" }, "У тебя пока нет списков. Создай первый, и желание добавится в него."),
      h("button", { class: "btn primary", type: "button",
        onclick: () => openListDialog(null, null, (id) => openWishDialog(id, null, () => finish(id), prefill)) }, "Создать список"),
    ];
  } else {
    const sel = selectField("al", "В какой список добавить", lists.map((l) => [l.id, l.title]), lists[0].id);
    body = [
      sel.node,
      h("button", { class: "btn primary", type: "button",
        onclick: () => openWishDialog(Number(sel.sel.value), null, () => finish(Number(sel.sel.value)), prefill) }, "Продолжить"),
    ];
  }
  return shell(h("div", null,
    h("h1", null, "Добавить в вишлист"),
    h("section", { class: "card" },
      h("strong", null, prefill.title || "Название не нашлось, впишешь вручную"),
      prefill.url ? h("p", { class: "muted" }, hostOf(prefill.url)) : null,
      prefill.price !== null ? h("p", null, fmtPrice(prefill)) : null,
      ...body,
    ),
  ), "lists");
}

// ---------- Экран: администратор ----------

// Таймеры под даты: распродажи, встречи, праздники.
async function eventsSection() {
  const slot = h("div");
  const title = h("input", { type: "text", id: "evt", maxlength: "60", required: true, placeholder: "Например: Летняя распродажа Steam" });
  const date = h("input", { type: "date", id: "evd", required: true });
  const color = h("input", { type: "color", id: "evc", value: "#ff6b8b", "aria-label": "Цвет" });
  const yearly = h("input", { type: "checkbox", id: "evy" });
  const error = h("p", { class: "error", role: "alert" });
  const button = h("button", { class: "btn primary", type: "submit" }, "Добавить");

  async function refresh() {
    const { events } = await api("GET", "/api/timers");
    if (events.length === 0) {
      slot.replaceChildren(h("p", { class: "muted" }, "Событий пока нет."));
      return;
    }
    const rows = events.map((e) => h("tr", null,
      h("td", null, e.title),
      h("td", null, parseIso(e.date).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" })),
      h("td", null, e.yearly ? "каждый год" : "один раз"),
      h("td", { class: "actions" }, h("button", {
        class: "btn small danger", type: "button",
        onclick: async () => {
          try { await api("DELETE", `/api/admin/events/${e.id}`); await refresh(); }
          catch (err) { toast(err.message); }
        },
      }, "Удалить")),
    ));
    slot.replaceChildren(h("div", { class: "table-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", null, "Событие"), h("th", null, "Дата"), h("th", null, "Повтор"), h("th", null, ""))),
      h("tbody", null, rows))));
  }

  const form = h("form", { onsubmit: submitHandler(error, button, async () => {
      await api("POST", "/api/admin/events", {
        title: title.value, date: date.value, yearly: yearly.checked, color: color.value,
      });
      title.value = "";
      yearly.checked = false;
      await refresh();
      toast("Событие добавлено");
    }) },
    h("div", { class: "row" },
      h("div", { class: "grow field" }, h("label", { for: "evt" }, "Название"), title),
      h("div", { class: "field" }, h("label", { for: "evd" }, "Дата"), date),
      h("div", { class: "field" }, h("label", { for: "evc" }, "Цвет"), color),
    ),
    h("div", { class: "row" },
      h("label", { class: "check", for: "evy" }, yearly, " Повторяется каждый год"),
      button,
    ),
    error,
  );
  await refresh();
  return h("section", { class: "card" }, h("h2", null, "События и таймеры"), form, slot);
}

async function adminView() {
  if (!state.user || state.user.role !== "admin") {
    return shell(h("div", { class: "card" }, h("p", null, "Эта страница только для администратора.")), "admin");
  }
  const [{ users }, { invites }] = await Promise.all([
    api("GET", "/api/admin/users"),
    api("GET", "/api/admin/invites"),
  ]);

  // Поле со свежей ссылкой: её можно показать один раз, потом сервер хранит только хеш.
  const linkSlot = h("div");
  const showLink = (title, url) => {
    const input = h("input", { type: "text", readonly: true, value: url, "aria-label": title });
    linkSlot.replaceChildren(h("div", { class: "card" },
      h("strong", null, title),
      h("p", { class: "muted" }, "Ссылка одноразовая и показывается только сейчас."),
      h("div", { class: "link-box" }, input,
        h("button", { class: "btn primary", type: "button", onclick: () => copyText(url, input) }, "Копировать")),
    ));
    input.select();
  };
  const run = (fn) => async () => {
    try { await fn(); } catch (err) { toast(err.message); }
  };

  const note = h("input", { type: "text", id: "note", maxlength: "80", placeholder: "Для кого (необязательно)" });
  const days = h("input", { type: "number", id: "days", min: "1", max: "30", value: "7" });
  const createBtn = h("button", { class: "btn primary", type: "submit" }, "Создать ссылку");
  const createForm = h("form", { onsubmit: (e) => {
      e.preventDefault();
      run(async () => {
        const r = await api("POST", "/api/admin/invites", { note: note.value, days: Number(days.value) });
        showLink("Ссылка-приглашение", r.url);
        note.value = "";
        refreshLists();
      })();
    } },
    h("div", { class: "row" },
      h("div", { class: "grow field" }, h("label", { for: "note" }, "Заметка"), note),
      h("div", { class: "field" }, h("label", { for: "days" }, "Действует, дней"), days),
      h("div", { class: "field" }, createBtn),
    ),
  );

  const listsSlot = h("div");
  async function refreshLists() {
    const [u, i] = await Promise.all([api("GET", "/api/admin/users"), api("GET", "/api/admin/invites")]);
    listsSlot.replaceChildren(...renderLists(u.users, i.invites));
  }

  function renderLists(users, invites) {
    const userRows = users.map((u) => h("tr", null,
      h("td", null, u.username, u.role === "admin" ? h("span", { class: "badge" }, " админ") : null,
        u.disabled ? h("span", { class: "badge" }, " заблокирован") : null),
      h("td", null, fmtDate(u.last_login_at)),
      h("td", { class: "actions" },
        h("button", { class: "btn small", type: "button", onclick: run(async () => {
          const r = await api("POST", `/api/admin/users/${u.id}/reset`);
          showLink("Ссылка для сброса пароля: " + u.username, r.url);
          refreshLists();
        }) }, "Сбросить пароль"),
        " ",
        u.id === state.user.id ? null : h("button", {
          class: "btn small" + (u.disabled ? "" : " danger"), type: "button",
          onclick: run(async () => {
            await api("POST", `/api/admin/users/${u.id}/disabled`, { disabled: !u.disabled });
            refreshLists();
          }),
        }, u.disabled ? "Разблокировать" : "Заблокировать"),
      ),
    ));

    const now = Date.now();
    const statusOf = (i) => i.used_at ? "использована" : i.expires_at < now ? "истекла" : "ждёт";
    const inviteRows = invites.map((i) => h("tr", null,
      h("td", null, i.kind === "reset" ? "Сброс: " + (i.target_name || "—") : (i.note || "Приглашение")),
      h("td", null, statusOf(i) + (i.used_by_name ? " (" + i.used_by_name + ")" : "")),
      h("td", null, fmtDate(i.expires_at)),
      h("td", { class: "actions" }, i.used_at ? null : h("button", {
        class: "btn small danger", type: "button",
        onclick: run(async () => { await api("DELETE", `/api/admin/invites/${i.id}`); refreshLists(); }),
      }, "Отозвать")),
    ));

    return [
      h("section", { class: "card" },
        h("h2", null, "Люди"),
        h("div", { class: "table-wrap" }, h("table", null,
          h("thead", null, h("tr", null, h("th", null, "Ник"), h("th", null, "Последний вход"), h("th", null, ""))),
          h("tbody", null, userRows))),
      ),
      h("section", { class: "card" },
        h("h2", null, "Ссылки"),
        invites.length === 0
          ? h("p", { class: "muted" }, "Ссылок пока нет.")
          : h("div", { class: "table-wrap" }, h("table", null,
              h("thead", null, h("tr", null, h("th", null, "Для чего"), h("th", null, "Статус"),
                h("th", null, "Действует до"), h("th", null, ""))),
              h("tbody", null, inviteRows))),
      ),
    ];
  }
  listsSlot.replaceChildren(...renderLists(users, invites));

  return shell(h("div", null,
    h("h1", null, "Админка"),
    h("section", { class: "card" }, h("h2", null, "Новое приглашение"), createForm),
    linkSlot,
    listsSlot,
    await eventsSection(),
  ), "admin");
}

// ---------- Маршрутизация ----------

// Если человек шёл по ссылке «добавить в вишлист», но не был вошёл, после входа возвращаем его туда.
function goAfterLogin() {
  let pending = null;
  try {
    pending = sessionStorage.getItem("pendingHash");
    sessionStorage.removeItem("pendingHash");
  } catch { /* sessionStorage недоступен */ }
  location.hash = pending && pending.startsWith("#/add") ? pending : "#/";
}

async function loadMe() {
  const { user } = await api("GET", "/api/me");
  state.user = user;
  if (user) applyTheme(user.theme, user.accent);
}

async function render() {
  const hash = location.hash || "#/";
  const publicRoute = hash === "#/login" || hash === "#/setup" || hash.startsWith("#/invite/");

  if (!state.user && !publicRoute) {
    if (hash.startsWith("#/add")) {
      try { sessionStorage.setItem("pendingHash", hash); } catch { /* не страшно */ }
    }
    location.hash = "#/login";
    return;
  }
  if (state.user && (hash === "#/login" || hash === "#/setup")) { location.hash = "#/"; return; }

  try {
    if (hash === "#/login") mount(loginView());
    else if (hash === "#/setup") mount(setupView());
    else if (hash.startsWith("#/invite/")) mount(await inviteView(hash.slice("#/invite/".length)));
    else if (hash === "#/settings") mount(settingsView());
    else if (hash === "#/lists") mount(await listsView());
    else if (hash.startsWith("#/add")) mount(await addView(hash));
    else if (hash.startsWith("#/list/")) mount(await listView(Number(hash.slice("#/list/".length))));
    else if (hash === "#/people") mount(await peopleView());
    else if (hash === "#/gifts") mount(await giftsView());
    else if (hash.startsWith("#/user/")) mount(await userView(Number(hash.slice("#/user/".length))));
    else if (hash === "#/admin") mount(await adminView());
    else mount(await homeView());
  } catch (err) {
    mount(h("div", { class: "center" }, h("div", { class: "tag-card" },
      h("h1", null, "Не получилось загрузить страницу"), h("p", null, err.message))));
  }
}

window.addEventListener("hashchange", render);

(async function init() {
  try { await loadMe(); } catch { /* покажем экран входа */ }
  render();
})();
