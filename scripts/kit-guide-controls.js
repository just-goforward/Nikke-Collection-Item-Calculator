// Inlined at build time. The guide and its language links work without JavaScript.
(() => {
  const storageKey = "preview:collectionThemeMode";
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  const readMode = () => {
    try {
      const value = localStorage.getItem(storageKey);
      if (value === "light" || value === "dark") return value;
    } catch {
      // The visitor may have disabled site storage.
    }
    return "system";
  };
  let mode = readMode();
  function applyTheme() {
    const dark = mode === "dark" || (mode === "system" && system.matches);
    document.body.classList.toggle("theme-dark", dark);
    document.body.classList.toggle("theme-light", !dark);
  }
  applyTheme();

  document.addEventListener("DOMContentLoaded", () => {
    const controls = document.querySelector(".mode-switch");
    const options = controls.querySelectorAll("button[data-mode]");
    const pickers = document.querySelectorAll("details.picker");
    function update() {
      applyTheme();
      for (const option of options) {
        const selected = option.dataset.mode === mode;
        option.setAttribute("aria-pressed", String(selected));
        if (selected) controls.querySelector("[data-mode-label]").textContent = option.textContent;
      }
    }
    function dismiss(picker) {
      picker.open = false;
      picker.querySelector("summary").focus();
    }
    for (const option of options) {
      option.addEventListener("click", () => {
        mode = option.dataset.mode;
        update();
        try {
          if (mode === "system") localStorage.removeItem(storageKey);
          else localStorage.setItem(storageKey, mode);
        } catch {
          // Keep the selection for this page even without persistent storage.
        }
        const picker = option.closest("details");
        if (picker) dismiss(picker);
      });
    }
    function closeOutside(event) {
      for (const picker of pickers) {
        if (picker.open && !picker.contains(event.target)) picker.open = false;
      }
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    for (const picker of pickers) {
      picker.addEventListener("keydown", (event) => {
        if (!picker.open) return;
        if (event.key === "Escape") {
          dismiss(picker);
          return;
        }
        const items = [...picker.querySelectorAll("a, button")];
        const i = items.indexOf(document.activeElement);
        const last = items.length - 1;
        const next = {
          ArrowUp: i <= 0 ? last : i - 1,
          ArrowDown: i === last ? 0 : i + 1,
          Home: 0,
          End: last,
        }[event.key];
        if (typeof next === "number") {
          event.preventDefault();
          items[next].focus();
        }
      });
    }
    system.addEventListener("change", applyTheme);
    window.addEventListener("storage", (event) => {
      if (event.key === storageKey || event.key === null) {
        mode = readMode();
        update();
      }
    });
    update();
    controls.hidden = false;
  });
})();
