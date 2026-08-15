document.querySelector("[data-set-location]")?.addEventListener("click", () => {
  document.querySelector("[data-site-search-toggle]")?.click();
  window.setTimeout(() => {
    const searchInput = document.querySelector("[data-site-search-input]");
    if (!searchInput) return;
    searchInput.placeholder = "Enter your town or postcode";
    searchInput.focus();
  }, 180);
});
