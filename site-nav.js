const siteSearchToggle = document.querySelector("[data-site-search-toggle]");
const siteSearchPanel = document.querySelector("[data-site-search-panel]");
const siteSearchInput = document.querySelector("[data-site-search-input]");

function setSiteSearchOpen(open) {
  if (!siteSearchToggle || !siteSearchPanel) return;
  siteSearchToggle.setAttribute("aria-expanded", String(open));
  siteSearchPanel.setAttribute("aria-hidden", String(!open));
  siteSearchPanel.inert = !open;
  siteSearchPanel.classList.toggle("is-open", open);
  if (open) window.setTimeout(() => siteSearchInput?.focus(), 160);
}

if (siteSearchPanel) siteSearchPanel.inert = true;

siteSearchToggle?.addEventListener("click", () => {
  setSiteSearchOpen(siteSearchToggle.getAttribute("aria-expanded") !== "true");
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || siteSearchPanel?.getAttribute("aria-hidden") !== "false") return;
  setSiteSearchOpen(false);
  siteSearchToggle?.focus();
});

document.addEventListener("pointerdown", (event) => {
  if (siteSearchPanel?.getAttribute("aria-hidden") !== "false") return;
  if (event.target.closest(".topbar")) return;
  setSiteSearchOpen(false);
});

const currentQuery = new URL(window.location.href).searchParams.get("q");
if (siteSearchInput && currentQuery) siteSearchInput.value = currentQuery;
