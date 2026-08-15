const weeklyContainer = document.querySelector("#home-weekly-pubs");
const nearbyContainer = document.querySelector("#home-nearby-pubs");
const recentContainer = document.querySelector("#home-recent-reviews");
const listsContainer = document.querySelector("#home-pub-lists");
const locationButton = document.querySelector("[data-set-location]");

function emptyMessage(container, message) {
  container.replaceChildren();
  const element = document.createElement(container.matches("ol") ? "li" : "p");
  element.className = "data-empty";
  element.textContent = message;
  container.append(element);
}

function preferredScrapedPhoto(place) {
  if (place?.thumbnail) return place.thumbnail;
  return place?.images?.find((image) => image.url && !/menu|food|drink/i.test(image.title || ""))?.url ||
    place?.images?.find((image) => image.url)?.url || "";
}

async function loadPubPhoto(pub, image, photo) {
  image.classList.add("is-loading");
  try {
    const response = await fetch(`/api/scraped-google-place?id=${encodeURIComponent(pub.id)}`);
    if (!response.ok || response.status === 204) throw new Error("No scraped photograph is available.");
    const place = await response.json();
    const photoUrl = preferredScrapedPhoto(place);
    if (!photoUrl) throw new Error("The scraped listing does not include a photograph.");

    await new Promise((resolve, reject) => {
      photo.addEventListener("load", resolve, { once: true });
      photo.addEventListener("error", reject, { once: true });
      photo.src = photoUrl;
    });
    image.classList.add("has-photo");
  } catch {
    photo.remove();
    image.classList.add("has-no-photo");
  } finally {
    image.classList.remove("is-loading");
  }
}

function renderWeeklyPubs(pubs) {
  weeklyContainer.replaceChildren();
  if (!pubs.length) {
    emptyMessage(weeklyContainer, "No pubs have been reviewed in the last seven days yet.");
    return;
  }
  pubs.slice(0, 6).forEach((pub) => {
    const card = document.createElement("article");
    card.className = "pub-poster";
    const link = document.createElement("a");
    link.href = `pub.html?id=${encodeURIComponent(pub.id)}`;
    link.setAttribute("aria-label", `View ${pub.name}`);
    const image = document.createElement("span");
    image.className = "poster-image";
    const photo = document.createElement("img");
    photo.alt = `${pub.name} photograph`;
    photo.loading = "lazy";
    photo.decoding = "async";
    photo.referrerPolicy = "no-referrer";
    image.append(photo);
    loadPubPhoto(pub, image, photo);
    const hover = document.createElement("span");
    hover.className = "poster-hover";
    const hoverTitle = document.createElement("b");
    hoverTitle.textContent = "View pub";
    const hoverMeta = document.createElement("small");
    hoverMeta.textContent = `${pub.reviewCount} ${pub.reviewCount === 1 ? "review" : "reviews"} this week`;
    hover.append(hoverTitle, hoverMeta);
    link.append(image, hover);
    const copy = document.createElement("div");
    copy.className = "poster-copy";
    const title = document.createElement("h3");
    title.textContent = pub.name;
    const location = document.createElement("p");
    location.textContent = pub.address;
    const rating = document.createElement("span");
    rating.className = "mini-rating";
    rating.textContent = `★ ${pub.averageRating.toFixed(1)}`;
    copy.append(title, location, rating);
    card.append(link, copy);
    weeklyContainer.append(card);
  });
}

function renderRankedPubs(container, pubs, emptyText) {
  container.replaceChildren();
  if (!pubs.length) {
    emptyMessage(container, emptyText);
    return;
  }
  pubs.slice(0, 6).forEach((pub, index) => {
    const item = document.createElement("li");
    const rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = String(index + 1).padStart(2, "0");
    const link = document.createElement("a");
    link.href = `pub.html?id=${encodeURIComponent(pub.id)}`;
    const name = document.createElement("strong");
    name.textContent = pub.name;
    const meta = document.createElement("small");
    const distance = Number.isFinite(pub.distanceKm) ? ` · ${pub.distanceKm.toFixed(1)} km` : "";
    meta.textContent = `${pub.reviewCount} ${pub.reviewCount === 1 ? "review" : "reviews"}${distance}`;
    link.append(name, meta);
    const rating = document.createElement("span");
    rating.className = "row-rating";
    rating.textContent = `★ ${pub.averageRating.toFixed(1)}`;
    item.append(rank, link, rating);
    container.append(item);
  });
}

function initials(username) {
  return username.split(/\s|[._-]/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "T";
}

function renderRecentReviews(reviews) {
  recentContainer.replaceChildren();
  if (!reviews.length) {
    emptyMessage(recentContainer, "No Taproom reviews have been posted yet.");
    return;
  }
  reviews.slice(0, 4).forEach((review, index) => {
    const item = document.createElement("article");
    item.className = "activity-item";
    const avatar = document.createElement("span");
    avatar.className = `avatar ${["avatar-amber", "avatar-green", "avatar-blue"][index % 3]}`;
    avatar.textContent = initials(review.username);
    const copy = document.createElement("div");
    const line = document.createElement("p");
    const author = document.createElement("strong");
    author.textContent = review.username;
    const pubLink = document.createElement("a");
    pubLink.href = `pub.html?id=${encodeURIComponent(review.pub.id)}#community-reviews`;
    pubLink.textContent = review.pub.name;
    line.append(author, " reviewed ", pubLink);
    const stars = document.createElement("span");
    stars.className = "activity-stars";
    stars.textContent = `★ ${review.rating.toFixed(1)}`;
    const quote = document.createElement("blockquote");
    quote.textContent = `“${review.text}”`;
    copy.append(line, stars, quote);
    const date = document.createElement("time");
    date.dateTime = review.updatedAt;
    date.textContent = new Intl.RelativeTimeFormat("en-GB", { numeric: "auto" }).format(
      -Math.max(0, Math.round((Date.now() - new Date(review.updatedAt).getTime()) / 86_400_000)),
      "day",
    );
    item.append(avatar, copy, date);
    recentContainer.append(item);
  });
}

function renderLists(lists) {
  listsContainer.replaceChildren();
  if (!lists.length) {
    emptyMessage(listsContainer, "No member pub lists have been created yet.");
    return;
  }
  lists.slice(0, 4).forEach((list, index) => {
    const link = document.createElement("a");
    link.className = "editorial-list";
    link.href = `list.html?id=${encodeURIComponent(list.id)}`;
    const stack = document.createElement("span");
    stack.className = `list-stack ${["", "stack-green", "stack-blue", "stack-rust"][index % 4]}`.trim();
    stack.setAttribute("aria-hidden", "true");
    stack.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
    const copy = document.createElement("span");
    const name = document.createElement("strong");
    name.textContent = list.name;
    const meta = document.createElement("small");
    meta.textContent = `${list.itemCount} ${list.itemCount === 1 ? "pub" : "pubs"} · by ${list.username}`;
    copy.append(name, meta);
    const updated = document.createElement("em");
    updated.textContent = "View list";
    link.append(stack, copy, updated);
    listsContainer.append(link);
  });
}

async function loadHomeData() {
  try {
    const [reviewResponse, listResponse] = await Promise.all([
      fetch("/api/review-discovery"),
      fetch("/api/lists"),
    ]);
    if (!reviewResponse.ok || !listResponse.ok) throw new Error("Community data is unavailable.");
    const [reviewData, listData] = await Promise.all([reviewResponse.json(), listResponse.json()]);
    renderWeeklyPubs(reviewData.weekly || []);
    renderRecentReviews(reviewData.recent || []);
    renderLists(listData.lists || []);
  } catch (error) {
    emptyMessage(weeklyContainer, error.message);
    emptyMessage(recentContainer, error.message);
    emptyMessage(listsContainer, error.message);
  }
}

locationButton?.addEventListener("click", () => {
  if (!navigator.geolocation) {
    emptyMessage(nearbyContainer, "Location is not available in this browser.");
    return;
  }
  locationButton.disabled = true;
  locationButton.lastChild.textContent = " Locating…";
  navigator.geolocation.getCurrentPosition(async ({ coords }) => {
    try {
      const response = await fetch(`/api/review-discovery?lat=${encodeURIComponent(coords.latitude)}&lon=${encodeURIComponent(coords.longitude)}`);
      if (!response.ok) throw new Error("Nearby reviews are unavailable.");
      const data = await response.json();
      renderRankedPubs(nearbyContainer, data.nearby || [], "No reviewed pubs were found within 80 km.");
      locationButton.lastChild.textContent = " Near you";
    } catch (error) {
      emptyMessage(nearbyContainer, error.message);
      locationButton.lastChild.textContent = " Try again";
    } finally {
      locationButton.disabled = false;
    }
  }, () => {
    emptyMessage(nearbyContainer, "Allow location access to see the best reviewed pubs near you.");
    locationButton.disabled = false;
    locationButton.lastChild.textContent = " Set location";
  }, { enableHighAccuracy: false, timeout: 10_000, maximumAge: 600_000 });
});

loadHomeData();
