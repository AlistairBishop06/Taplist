async function updateAccountNavigation() {
  const navigation = document.querySelectorAll("[data-auth-nav]");
  if (!navigation.length) return;
  try {
    const response = await fetch("/api/me");
    if (!response.ok) return;
    const { account } = await response.json();
    if (!account) return;
    for (const container of navigation) {
      container.replaceChildren();
      const profileLink = document.createElement("a");
      profileLink.className = "account-link";
      profileLink.href = "me.html";
      profileLink.textContent = account.username;
      container.append(profileLink);
    }
  } catch {
    // Keep the static create-account and login links when account services are unavailable.
  }
}

updateAccountNavigation();
