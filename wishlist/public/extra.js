"use strict";
// Новая шапка, главная, подарки и праздники. Заменяет shell и homeView из app.js.

let extras = null, skew = 0;
const DECOR = { off: "Выключено", newyear: "Новый год", halloween: "Хэллоуин", valentine: "14 февраля", march8: "8 марта", nauryz: "Наурыз" };
const ICONS = { newyear: "❄", halloween: "🎃", valentine: "❤", march8: "🌷", nauryz: "🌱" };

const giftArt = (cls) => h("div", { class: "gift-art " + cls, "aria-hidden": "true" }, h("i", null), h("b", null));
const leftText = (ms) => {
  const t = Math.max(0, Math.ceil((ms - Date.now() - skew) / 1000));
  return `${Math.floor(t / 86400)} д ${Math.floor(t / 3600) % 24} ч ${Math.floor(t / 60) % 60} мин ${t % 60} с`;
};

function modal(...kids) {
  const d = h("dialog", { class: "modal gbox" }, ...kids,
    h("button", { class: "btn", type: "button", onclick: () => d.close() }, "Закрыть"));
  d.addEventListener("close", () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}

function giftBlock(g) {
  if (g.code) {
    return h("div", { class: "gift-row" }, h("p", null, "Подарок от " + g.name), h("output", null, g.code),
      h("button", { class: "btn primary", type: "button", onclick: async (e) => { const b = e.target; try { await navigator.clipboard.writeText(g.code); b.textContent = "Скопировано"; } catch { b.textContent = "Выдели код вручную"; } } }, "Скопировать код"));
  }
  const timer = h("strong", { class: "count" }, leftText(g.opens_at));
  const tick = setInterval(() => {
    if (!timer.isConnected) return clearInterval(tick);
    timer.textContent = leftText(g.opens_at);
    if (g.opens_at <= Date.now() + skew) {
      clearInterval(tick);
      timer.textContent = "Готово! Обнови страницу.";
    }
  }, 1000);
  return h("div", { class: "gift-row" }, h("p", null, "Подарок от " + g.name + ". Откроется через:"), timer);
}

function openGifts() {
  modal(h("h2", null, "Мои подарки"), giftArt("shake"),
    extras.incoming.length ? extras.incoming.map(giftBlock) : h("p", { class: "muted" }, "Пока подарков нет."));
}

function openHelp() {
  const steps = (...items) => h("ol", null, items.map((t) => h("li", null, t)));
  modal(h("h2", null, "Как активировать код"),
    h("h3", null, "Код на баланс Steam"),
    steps("Выключи VPN и зайди в свой аккаунт.", "Открой страницу активации по ссылке ниже.", "Вставь код и подтверди."),
    h("a", { href: "https://store.steampowered.com/account/redeemwalletcode", target: "_blank", rel: "noopener noreferrer" }, "Активировать код баланса"),
    h("h3", null, "Ключ игры"),
    steps("Открой программу Steam.", "Вверху: «Игры» → «Активировать в Steam».", "Вставь ключ. Игра появится в библиотеке."),
    h("p", { class: "muted" }, "Регион кода должен подходить твоему аккаунту."));
}

function openSend() {
  const to = h("select", null, extras.people.map((p) => h("option", { value: p.id }, p.username)));
  const date = h("input", { type: "date", name: "date", value: "2027-01-01" });
  const code = h("input", { type: "text", name: "code", autocomplete: "off", spellcheck: "false", maxlength: "100", placeholder: "XXXXX-XXXXX-XXXXX…" });
  const msg = h("p", { class: "error", role: "status" });
  const field = (label, el) => h("label", { class: "field" }, label, el);
  const d = modal(h("h2", null, "Подарить код"), field("Другу", to), field("Открыть в 00:00 (UTC+5)", date), field("Код", code), msg,
    h("button", { class: "btn primary", type: "button", onclick: async () => {
      try {
        await api("POST", "/api/extras/gifts", { to: Number(to.value), date: date.value, code: code.value });
        d.close();
        await loadExtras();
      } catch (err) { msg.textContent = err.message; }
    } }, "Подарить"),
    extras.sent.map((g) => h("p", null, "Для " + g.name + " ",
      h("button", { class: "btn small danger", type: "button", onclick: async (e) => {
        await api("POST", "/api/extras/delete", { id: g.id });
        e.target.parentNode.remove();
      } }, "Удалить"))));
}

function paintDecor() {
  const kind = extras.decor;
  const current = document.getElementById("decor");
  if (current?.className === kind) return; // уже нарисовано, анимацию не трогаем
  current?.remove();
  if (!ICONS[kind]) return;
  const box = h("div", { id: "decor", class: kind, "aria-hidden": "true" });
  if (kind === "newyear") box.append(h("div", { class: "garland" }, Array.from({ length: 30 }, () => h("i", null))));
  for (let i = 0; i < 18; i++) {
    const p = h("span", null, ICONS[kind]);
    p.style.left = Math.random() * 98 + "%";
    p.style.animationDelay = -Math.random() * 14 + "s";
    box.append(p);
  }
  document.body.append(box);
}

async function loadExtras() {
  if (!state.user) return;
  try { extras = await api("GET", "/api/extras"); } catch { return; }
  skew = extras.now - Date.now();
  paintDecor();
  const fresh = extras.incoming.find((g) => !g.seen);
  if (fresh && !document.querySelector("dialog")) {
    const d = modal(h("h2", null, "Тебе подарок!"), giftArt("shake big"), giftBlock(fresh));
    d.classList.add("splash");
    fresh.seen = 1;
    api("POST", "/api/extras/seen", { id: fresh.id }).catch(() => {});
  }
}

shell = function (content, current) {
  const link = (href, label, key) => h("a", { href, "aria-current": current === key ? "page" : null }, label);
  const need = (fn) => async () => {
    document.querySelector(".dock")?.removeAttribute("open");
    if (!extras) await loadExtras();
    if (extras) fn();
  };
  const item = (label, fn) => h("button", { class: "btn", type: "button", onclick: need(fn) }, label);
  const decorPick = () => {
    const sel = h("select", { onchange: async () => {
      await api("POST", "/api/extras/decor", { decor: sel.value });
      await loadExtras();
    } }, Object.entries(DECOR).map(([v, t]) => h("option", { value: v }, t)));
    sel.value = extras.decor;
    modal(h("h2", null, "Оформление для всех"), sel);
  };
  setTimeout(loadExtras);
  return h("div", null,
    h("header", { class: "topbar" },
      h("a", { class: "brand", href: "#/", "aria-label": "На главную" }, h("img", { src: "/logo.svg", alt: "", width: "44", height: "44" })),
      h("nav", null, link("#/lists", "Мои списки", "lists"), link("#/people", "Друзья", "people"), link("#/gifts", "Я дарю", "gifts")),
      h("nav", { class: "side" }, link("#/settings", "Настройки", "settings"),
        state.user.role === "admin" ? link("#/admin", "Админка", "admin") : null,
        h("button", { class: "btn small", type: "button", onclick: async () => {
          try { await api("POST", "/api/logout"); } catch { /* всё равно выходим */ }
          state.user = null;
          extras = null;
          document.getElementById("decor")?.remove();
          location.hash = "#/login";
        } }, "Выйти"))),
    h("main", { class: "page" }, content),
    h("details", { class: "dock" },
      h("summary", { "aria-label": "Подарки и помощь" }, giftArt("shake mini")),
      h("div", null, item("Мои подарки", openGifts), item("Подарить код", openSend), item("Как активировать код", openHelp),
        state.user.role === "admin" ? item("Праздник на сайте", decorPick) : null)));
};

const oldHome = homeView;
homeView = async function () {
  const page = await oldHome();
  const content = page.querySelector("main > div");
  content.querySelector("h1").remove();
  content.querySelector(".card:last-child").remove(); // дублировал «Мои списки»
  content.prepend(h("section", { class: "hero" },
    h("img", { src: "/logo.svg", alt: "", width: "72", height: "72" }),
    h("h1", null, "Привет, " + state.user.username),
    h("p", null, "Складывай желания в корзину. Друзья найдут, чем порадовать."),
    h("div", null, h("a", { class: "btn primary", href: "#/lists" }, "Добавить желание"),
      h("a", { class: "btn", href: "#/people" }, "Что хотят друзья"))));
  return page;
};
