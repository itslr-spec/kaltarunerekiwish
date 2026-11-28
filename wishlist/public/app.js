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
      location.hash = "#/";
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
  const error = h("p", { class: "error", role: "alert" });
  const button = h("button", { class: "btn primary block", type: "submit" },
    isReset ? "Сохранить пароль" : "Создать аккаунт");
  const form = h("form", { onsubmit: submitHandler(error, button, async () => {
      if (password.value !== repeat.value) throw new Error("Пароли не совпадают.");
      if (isReset) await api("POST", "/api/reset", { code, password: password.value });
      else await api("POST", "/api/register", { code, username: username.value, password: password.value });
      await loadMe();
      location.hash = "#/";
    }) },
    isReset ? null : h("div", { class: "field" }, h("label", { for: "u" }, "Придумай ник"), username),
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

function homeView() {
  return shell(h("div", null,
    h("h1", null, "Привет, " + state.user.username),
    h("div", { class: "card" },
      h("h2", null, "Пока здесь пусто"),
      h("p", { class: "muted" }, "Скоро здесь появятся твои вишлисты и лента друзей."),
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
    h("section", { class: "card" }, h("h2", null, "Пароль"), pwForm),
  ), "settings");
}

// ---------- Экран: администратор ----------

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
  ), "admin");
}

// ---------- Маршрутизация ----------

async function loadMe() {
  const { user } = await api("GET", "/api/me");
  state.user = user;
  if (user) applyTheme(user.theme, user.accent);
}

async function render() {
  const hash = location.hash || "#/";
  const publicRoute = hash === "#/login" || hash === "#/setup" || hash.startsWith("#/invite/");

  if (!state.user && !publicRoute) { location.hash = "#/login"; return; }
  if (state.user && (hash === "#/login" || hash === "#/setup")) { location.hash = "#/"; return; }

  try {
    if (hash === "#/login") mount(loginView());
    else if (hash === "#/setup") mount(setupView());
    else if (hash.startsWith("#/invite/")) mount(await inviteView(hash.slice("#/invite/".length)));
    else if (hash === "#/settings") mount(settingsView());
    else if (hash === "#/admin") mount(await adminView());
    else mount(homeView());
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
