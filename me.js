const loading = document.querySelector("#member-loading");
const errorPanel = document.querySelector("#member-error");
const errorMessage = document.querySelector("#member-error-message");
const profile = document.querySelector("#member-profile");
const logoutButton = document.querySelector("#logout-button");

function formatDate(value) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(value));
}

function renderReviews(reviews) {
  const container = document.querySelector("#member-review-list");
  container.replaceChildren();
  if (!reviews.length) {
    const message = document.createElement("p");
    message.className = "member-meta";
    message.textContent = "You have not reviewed a pub yet.";
    container.append(message);
    return;
  }

  for (const review of reviews) {
    const card = document.createElement("article");
    card.className = "member-review-card";
    const heading = document.createElement("h3");
    const link = document.createElement("a");
    link.href = `pub.html?id=${encodeURIComponent(review.pubId)}#community-reviews`;
    link.textContent = review.pubName;
    heading.append(link);
    const location = document.createElement("p");
    location.className = "member-review-location";
    location.textContent = review.pubLocation;
    const rating = document.createElement("p");
    rating.className = "member-rating";
    rating.textContent = `${review.rating.toFixed(1)} / 5 stars`;
    const text = document.createElement("p");
    text.className = "member-review-text";
    text.textContent = review.text;
    const date = document.createElement("p");
    date.className = "member-review-date";
    date.textContent = `Updated ${formatDate(review.updatedAt)}`;
    const actions = document.createElement("div");
    actions.className = "member-review-actions";
    const editLink = document.createElement("a");
    editLink.className = "member-review-action";
    editLink.href = `pub.html?id=${encodeURIComponent(review.pubId)}#community-reviews`;
    editLink.textContent = "Edit review";
    const deleteButton = document.createElement("button");
    deleteButton.className = "member-review-action danger";
    deleteButton.type = "button";
    deleteButton.textContent = "Delete review";
    deleteButton.addEventListener("click", async () => {
      if (!window.confirm(`Delete your review of ${review.pubName}? This cannot be undone.`)) return;
      deleteButton.disabled = true;
      try {
        const url = new URL("/api/reviews", window.location.origin);
        url.searchParams.set("pubId", review.pubId);
        const response = await fetch(url, { method: "DELETE" });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || "The review could not be deleted.");
        await loadProfile();
      } catch (error) {
        window.alert(error.message);
        deleteButton.disabled = false;
      }
    });
    actions.append(editLink, deleteButton);
    card.append(heading, location, rating, text, date, actions);
    container.append(card);
  }
}

async function loadProfile() {
  try {
    const response = await fetch("/api/me");
    if (!response.ok) throw new Error("The profile service is unavailable.");
    const result = await response.json();
    loading.hidden = true;
    errorPanel.hidden = true;
    if (!result.configured) {
      errorMessage.textContent = "Add DATABASE_URL to .env and restart the server first.";
      errorPanel.hidden = false;
      return;
    }
    if (!result.account) {
      errorMessage.textContent = "Your session may have expired.";
      errorPanel.hidden = false;
      return;
    }

    document.title = `${result.account.username} · UK Pub List`;
    document.querySelector("#member-username").textContent = result.account.username;
    document.querySelector("#member-meta").textContent =
      `${result.account.email} · Member since ${formatDate(result.account.created_at)}`;
    renderReviews(result.reviews);
    logoutButton.hidden = false;
    profile.hidden = false;
  } catch (error) {
    loading.hidden = true;
    errorMessage.textContent = error.message;
    errorPanel.hidden = false;
  }
}

logoutButton.addEventListener("click", async () => {
  logoutButton.disabled = true;
  await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
  window.location.assign("index.html");
});

loadProfile();
