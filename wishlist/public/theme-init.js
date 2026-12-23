// Выполняется до отрисовки страницы: ставит сохранённую тему, чтобы не было мигания.
(function () {
  try {
    var theme = localStorage.getItem("theme") || "auto";
    var accent = localStorage.getItem("accent");
    var real = theme !== "light" && theme !== "dark"
      ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : theme;
    document.documentElement.setAttribute("data-theme", real);
    if (accent && /^#[0-9a-fA-F]{6}$/.test(accent)) {
      document.documentElement.style.setProperty("--accent", accent);
      var n = parseInt(accent.slice(1), 16);
      var lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
      document.documentElement.style.setProperty("--accent-ink", lum > 0.6 ? "#111111" : "#ffffff");
    }
  } catch (e) { /* localStorage может быть недоступен */ }
})();
