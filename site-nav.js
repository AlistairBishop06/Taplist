const topbar = document.querySelector(".topbar");

if (topbar) {
  topbar.className = "topbar";
  topbar.innerHTML = `
    <div class="topbar-inner">
      <a class="brand" href="index.html" aria-label="Taproom home">
        <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
        <span>Taproom</span>
      </a>
      <nav class="topbar-nav topbar-primary" aria-label="Primary navigation">
        <a class="nav-link" data-nav-section="pubs" href="pubs.html">Pubs</a>
        <a class="nav-link" data-nav-section="lists" href="lists.html">Lists</a>
        <a class="nav-link" data-nav-section="reviews" href="reviews.html">Reviews</a>
        <a class="nav-link" data-nav-section="map" href="pubs.html#map">Map</a>
      </nav>
      <div class="topbar-actions">
        <button class="nav-search" type="button" data-site-search-toggle aria-label="Search Taproom" aria-expanded="false">
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m21 21-4.35-4.35m2.35-5.65a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z" /></svg>
        </button>
        <span class="auth-links" data-auth-nav>
          <a class="nav-link" href="account.html">Join</a>
          <a class="nav-button" href="login.html">Log in</a>
        </span>
      </div>
    </div>
    <div class="site-search-panel" data-site-search-panel aria-hidden="true">
      <form class="site-search-form" action="pubs.html" method="get" role="search">
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m21 21-4.35-4.35m2.35-5.65a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z" /></svg>
        <label class="visually-hidden" for="site-search-global">Search every pub</label>
        <input id="site-search-global" data-site-search-input name="q" type="search" placeholder="Search pub, town or postcode" autocomplete="off" />
        <button type="submit">Search</button>
      </form>
    </div>
  `;
}

const siteSearchToggle = document.querySelector("[data-site-search-toggle]");
const siteSearchPanel = document.querySelector("[data-site-search-panel]");
const siteSearchInput = document.querySelector("[data-site-search-input]");

function updateActiveNavigation() {
  const currentPage = window.location.pathname.split("/").pop() || "index.html";
  let activeSection = "";

  if (currentPage === "pubs.html" || currentPage === "pub.html") {
    activeSection = currentPage === "pubs.html" && window.location.hash === "#map" ? "map" : "pubs";
  } else if (currentPage === "lists.html" || currentPage === "list.html") {
    activeSection = "lists";
  } else if (currentPage === "reviews.html") {
    activeSection = "reviews";
  }

  document.querySelectorAll("[data-nav-section]").forEach((link) => {
    const isActive = link.dataset.navSection === activeSection;
    link.classList.toggle("is-active", isActive);
    if (isActive) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
}

function setSiteSearchOpen(open) {
  if (!siteSearchToggle || !siteSearchPanel) return;
  siteSearchToggle.setAttribute("aria-expanded", String(open));
  siteSearchPanel.setAttribute("aria-hidden", String(!open));
  siteSearchPanel.inert = !open;
  siteSearchPanel.classList.toggle("is-open", open);
  if (open) window.setTimeout(() => siteSearchInput?.focus(), 160);
}

updateActiveNavigation();
window.addEventListener("hashchange", updateActiveNavigation);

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
