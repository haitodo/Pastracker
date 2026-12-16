// The extension follows the browser preference, including changes while options are open.
const darkMode = window.matchMedia("(prefers-color-scheme: dark)");

function applyTheme() {
  document.documentElement.dataset.theme = darkMode.matches ? "dark" : "light";
}

applyTheme();
darkMode.addEventListener("change", applyTheme);
