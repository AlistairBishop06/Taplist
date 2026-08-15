const weeklyList = document.querySelector("#weekly-reviewed");
const allTimeList = document.querySelector("#all-time-reviewed");
const nearbyList = document.querySelector("#nearby-reviewed");
const reviewFeed = document.querySelector("#database-review-feed");
const reviewsLocationButton = document.querySelector("#reviews-location-button");

function renderEmpty(container, message) {
  container.replaceChildren();
  const element = document.createElement(container.matches("ol") ? "li" : "p");
  element.className = "data-empty";
  element.textContent = message;
  container.append(element);
}

function renderRanking(container, pubs, emptyText, showDistance = false) {
  container.replaceChildren();
  if (!pubs.length) {
    renderEmpty(container, emptyText);
    return;
  }
  pubs.forEach((pub, index) => {
    const item = document.createElement("li");
    const rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = String(index + 1).padStart(2, "0");
    const link = document.createElement("a");
    link.href = `pub.html?id=${encodeURIComponent(pub.id)}#community-reviews`;
    const name = document.createElement("strong");
    name.textContent = pub.name;
    const meta = document.createElement("small");
    const distance = showDistance && Number.isFinite(pub.distanceKm) ? ` · ${pub.distanceKm.toFixed(1)} km away` : "";
    meta.textContent = `${pub.reviewCount} ${pub.reviewCount === 1 ? "review" : "reviews"}${distance}`;
    link.append(name, meta);
    const rating = document.createElement("span");
    rating.className = "row-rating";
    rating.textContent = `★ ${pub.averageRating.toFixed(1)}`;
    item.append(rank, link, rating);
    container.append(item);
  });
}

function renderReviewFeed(reviews) {
  reviewFeed.replaceChildren();
  if (!reviews.length) {
    renderEmpty(reviewFeed, "No member reviews have been posted yet.");
    return;
  }
  reviews.forEach((review) => {
    const card = document.createElement("article");
    card.className = "database-review-card";
    const heading = document.createElement("div");
    const title = document.createElement("h3");
    const link = document.createElement("a");
    link.href = `pub.html?id=${encodeURIComponent(review.pub.id)}#community-reviews`;
    link.textContent = review.pub.name;
    title.append(link);
    const byline = document.createElement("p");
    byline.textContent = `${review.username} · ${new Date(review.updatedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`;
    heading.append(title, byline);
    const score = document.createElement("span");
    score.className = "review-database-score";
    score.textContent = `★ ${review.rating.toFixed(1)}`;
    const text = document.createElement("p");
    text.className = "database-review-copy";
    text.textContent = review.text;
    card.append(heading, score, text);
    reviewFeed.append(card);
  });
}

async function loadReviewDiscovery(url = "/api/review-discovery", nearbyOnly = false) {
  const response = await fetch(url);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Review rankings could not be loaded.");
  if (nearbyOnly) {
    renderRanking(nearbyList, result.nearby || [], "No reviewed pubs were found within 80 km.", true);
    return;
  }
  renderRanking(weeklyList, result.weekly || [], "No pubs have been reviewed in the last seven days.");
  renderRanking(allTimeList, result.allTime || [], "No pubs have enough Taproom reviews to rank yet.");
  renderReviewFeed(result.recent || []);
}

reviewsLocationButton.addEventListener("click", () => {
  if (!navigator.geolocation) {
    renderEmpty(nearbyList, "Location is not available in this browser.");
    return;
  }
  reviewsLocationButton.disabled = true;
  reviewsLocationButton.lastChild.textContent = " Locating…";
  navigator.geolocation.getCurrentPosition(async ({ coords }) => {
    try {
      await loadReviewDiscovery(`/api/review-discovery?lat=${encodeURIComponent(coords.latitude)}&lon=${encodeURIComponent(coords.longitude)}`, true);
      reviewsLocationButton.lastChild.textContent = " Near you";
    } catch (error) {
      renderEmpty(nearbyList, error.message);
      reviewsLocationButton.lastChild.textContent = " Try again";
    } finally {
      reviewsLocationButton.disabled = false;
    }
  }, () => {
    renderEmpty(nearbyList, "Allow location access to calculate nearby pub rankings.");
    reviewsLocationButton.disabled = false;
    reviewsLocationButton.lastChild.textContent = " Use my location";
  }, { enableHighAccuracy: false, timeout: 10_000, maximumAge: 600_000 });
});

loadReviewDiscovery().catch((error) => {
  renderEmpty(weeklyList, error.message);
  renderEmpty(allTimeList, error.message);
  renderEmpty(reviewFeed, error.message);
});
