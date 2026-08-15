const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

const profileStatus = document.querySelector("#profile-status");
const profileError = document.querySelector("#profile-error");
const profile = document.querySelector("#profile");
const liveStatus = document.querySelector("#live-status");
const pubId = new URLSearchParams(window.location.search).get("id");

function parseCsv(csv) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let index = 0; index < csv.length; index += 1) {
    const character = csv[index];

    if (character === '"') {
      if (inQuotes && csv[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (character === "," && !inQuotes) {
      row.push(field);
      field = "";
    } else if ((character === "\n" || character === "\r") && !inQuotes) {
      if (character === "\r" && csv[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some(Boolean)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }

  return rows;
}

function postcodeKey(postcode = "") {
  return postcode.trim().toUpperCase().replace(/\s+/g, "");
}

async function loadPub() {
  const [pubResponse, coordinatesResponse] = await Promise.all([
    fetch("data/open_pubs.csv"),
    fetch("data/postcode_coordinates.json"),
  ]);

  if (!pubResponse.ok || !coordinatesResponse.ok) {
    throw new Error("The local pub data could not be loaded.");
  }

  const [csv, postcodeCoordinates] = await Promise.all([
    pubResponse.text(),
    coordinatesResponse.json(),
  ]);
  const row = parseCsv(csv).find((candidate) => candidate[0] === pubId);
  if (!row) return null;

  const address = row[2]?.trim();
  const postcode = row[3]?.trim();
  const suppliedLatitude = Number(row[6]);
  const suppliedLongitude = Number(row[7]);
  const hasSuppliedCoordinates =
    Number.isFinite(suppliedLatitude) && Number.isFinite(suppliedLongitude);
  const fallback = postcodeCoordinates[postcodeKey(postcode)];

  return {
    id: row[0],
    name: row[1]?.trim(),
    address,
    postcode,
    localAuthority: row[8]?.trim(),
    latitude: hasSuppliedCoordinates ? suppliedLatitude : Number(fallback?.[0]),
    longitude: hasSuppliedCoordinates ? suppliedLongitude : Number(fallback?.[1]),
    coordinateSource: hasSuppliedCoordinates ? "venue" : "postcode",
    location: [address, postcode].filter(Boolean).join(", "),
  };
}

function normaliseText(value = "") {
  return value
    .toLocaleLowerCase("en-GB")
    .normalize("NFKD")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(the|and|at|of|pub|public house|inn|hotel|bar|club)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameSimilarity(first, second) {
  const firstTokens = new Set(normaliseText(first).split(" ").filter(Boolean));
  const secondTokens = new Set(normaliseText(second).split(" ").filter(Boolean));
  if (!firstTokens.size || !secondTokens.size) return 0;
  const shared = [...firstTokens].filter((token) => secondTokens.has(token)).length;
  return shared / new Set([...firstTokens, ...secondTokens]).size;
}

function distanceMetres(firstLat, firstLon, secondLat, secondLon) {
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(secondLat - firstLat);
  const longitudeDelta = radians(secondLon - firstLon);
  const value =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(firstLat)) *
      Math.cos(radians(secondLat)) *
      Math.sin(longitudeDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function elementCoordinates(element) {
  return {
    latitude: element.lat ?? element.center?.lat,
    longitude: element.lon ?? element.center?.lon,
  };
}

function chooseOsmMatch(pub, elements) {
  const candidates = elements
    .map((element) => {
      const coordinates = elementCoordinates(element);
      const distance = distanceMetres(
        pub.latitude,
        pub.longitude,
        coordinates.latitude,
        coordinates.longitude,
      );
      const similarity = nameSimilarity(pub.name, element.tags?.name ?? "");
      return { element, distance, similarity, score: distance + (1 - similarity) * 140 };
    })
    .filter(({ distance, similarity }) => distance <= 250 && (distance <= 35 || similarity >= 0.4))
    .sort((first, second) => first.score - second.score);

  return candidates[0]?.element ?? null;
}

async function requestOverpass(endpoint, query) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 12_000);

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: new URLSearchParams({ data: query }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`OpenStreetMap returned ${response.status}`);
    return response.json();
  } finally {
    window.clearTimeout(timeout);
  }
}

async function fetchNominatimDetails(pub) {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.search = new URLSearchParams({
    q: `${pub.name} ${pub.postcode || pub.address}`,
    format: "jsonv2",
    limit: "5",
    countrycodes: "gb",
    addressdetails: "1",
    extratags: "1",
    namedetails: "1",
  });
  const response = await fetch(url, { headers: { "Accept-Language": "en-GB,en" } });
  if (!response.ok) throw new Error(`OpenStreetMap search returned ${response.status}`);
  const results = await response.json();
  const elements = results
    .filter((result) => ["pub", "bar", "restaurant"].includes(result.type))
    .map((result) => ({
      type: result.osm_type,
      id: result.osm_id,
      lat: Number(result.lat),
      lon: Number(result.lon),
      tags: {
        ...(result.extratags ?? {}),
        amenity: result.type,
        name: result.namedetails?.name ?? pub.name,
      },
    }));
  return chooseOsmMatch(pub, elements);
}

async function fetchOsmDetails(pub) {
  const cacheKey = `uk-pub-profile-v1-${pub.id}`;
  try {
    const cached = JSON.parse(localStorage.getItem(cacheKey));
    if (cached && Date.now() - cached.savedAt < 7 * 24 * 60 * 60 * 1000) {
      return cached.element;
    }
  } catch {
    // Continue without a cache when storage is unavailable or malformed.
  }

  try {
    const element = await fetchNominatimDetails(pub);
    if (element) {
      try {
        localStorage.setItem(cacheKey, JSON.stringify({ savedAt: Date.now(), element }));
      } catch {
        // The live result remains usable even if browser storage is full.
      }
      return element;
    }
  } catch (error) {
    console.warn("OpenStreetMap search is unavailable", error);
  }

  const query = `
[out:json][timeout:10];
nwr["amenity"~"^(pub|bar|restaurant)$"](around:250,${pub.latitude},${pub.longitude});
out tags center;
`;
  let lastError;

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const data = await requestOverpass(endpoint, query);
      const element = chooseOsmMatch(pub, data.elements ?? []);
      if (element) {
        try {
          localStorage.setItem(cacheKey, JSON.stringify({ savedAt: Date.now(), element }));
        } catch {
          // The live result remains usable even if browser storage is full.
        }
      }
      return element;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError;
}

async function fetchFsaDetails(pub) {
  const url = new URL("https://api.ratings.food.gov.uk/Establishments");
  url.search = new URLSearchParams({
    name: pub.name,
    address: pub.postcode,
    latitude: String(pub.latitude),
    longitude: String(pub.longitude),
    maxDistanceLimit: "2",
    pageNumber: "1",
    pageSize: "10",
  });
  const response = await fetch(url, {
    headers: { "x-api-version": "2", Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Food Standards Agency returned ${response.status}`);
  const data = await response.json();
  const postcode = postcodeKey(pub.postcode);

  return (data.establishments ?? [])
    .map((record) => {
      const similarity = nameSimilarity(pub.name, record.BusinessName ?? "");
      const postcodeMatches = postcodeKey(record.PostCode) === postcode;
      const latitude = Number(record.geocode?.latitude);
      const longitude = Number(record.geocode?.longitude);
      const distance =
        Number.isFinite(latitude) && Number.isFinite(longitude)
          ? distanceMetres(pub.latitude, pub.longitude, latitude, longitude)
          : Number.POSITIVE_INFINITY;
      return { record, similarity, postcodeMatches, distance };
    })
    .filter(
      ({ similarity, postcodeMatches, distance }) =>
        (postcodeMatches && similarity >= 0.35) || (similarity >= 0.72 && distance <= 750),
    )
    .sort(
      (first, second) =>
        Number(second.postcodeMatches) - Number(first.postcodeMatches) ||
        second.similarity - first.similarity ||
        first.distance - second.distance,
    )[0]?.record ?? null;
}

async function fetchGoogleDetails(pub) {
  const url = new URL("/api/google-place", window.location.origin);
  url.search = new URLSearchParams({ id: pub.id });
  const response = await fetch(url);
  if ([204, 404, 503].includes(response.status)) return null;
  if (!response.ok) throw new Error(`Google Places connector returned ${response.status}`);
  const place = await response.json();
  const latitude = Number(place.location?.latitude);
  const longitude = Number(place.location?.longitude);
  const distance =
    Number.isFinite(latitude) && Number.isFinite(longitude)
      ? distanceMetres(pub.latitude, pub.longitude, latitude, longitude)
      : Number.POSITIVE_INFINITY;
  const similarity = nameSimilarity(pub.name, place.displayName?.text ?? "");
  const postcodeMatches = postcodeKey(place.formattedAddress).includes(postcodeKey(pub.postcode));

  return (postcodeMatches || distance <= 750) && similarity >= 0.35 ? place : null;
}

async function fetchScrapedGoogleDetails(pub) {
  const url = new URL("/api/scraped-google-place", window.location.origin);
  url.search = new URLSearchParams({ id: pub.id });
  const response = await fetch(url);
  if ([204, 404, 503].includes(response.status)) return null;
  if (!response.ok) throw new Error(`Google Maps scraper connector returned ${response.status}`);
  const place = await response.json();
  const latitude = Number(place.latitude);
  const longitude = Number(place.longitude);
  const distance = Number.isFinite(latitude) && Number.isFinite(longitude)
    ? distanceMetres(pub.latitude, pub.longitude, latitude, longitude)
    : Number.POSITIVE_INFINITY;
  const similarity = nameSimilarity(pub.name, place.title ?? "");
  const postcodeMatches = postcodeKey(
    `${place.address ?? ""} ${place.completeAddress?.postal_code ?? ""}`,
  ).includes(postcodeKey(pub.postcode));
  return (postcodeMatches || distance <= 750) && similarity >= 0.3 ? place : null;
}

function scraperOptions(scraped, groupIds = []) {
  const selected = new Set(groupIds);
  return (scraped?.about ?? [])
    .filter((group) => !selected.size || selected.has(group.id))
    .flatMap((group) => group.options ?? [])
    .filter((option) => option.enabled)
    .flatMap((option) => option.values?.length
      ? [`${option.name}: ${option.values.join(", ")}`]
      : [option.name]);
}

function formatScrapedHours(hours = {}) {
  const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const lines = days
    .filter((day) => hours[day]?.length)
    .map((day) => `${day}: ${hours[day].join(", ")}`);
  return lines.join("\n");
}

async function fetchWikipediaDetails(pub) {
  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.search = new URLSearchParams({
    action: "query",
    format: "json",
    origin: "*",
    generator: "geosearch",
    ggscoord: `${pub.latitude}|${pub.longitude}`,
    ggsradius: "500",
    ggslimit: "20",
    ggsnamespace: "0",
    prop: "extracts|pageimages|info",
    exintro: "1",
    explaintext: "1",
    piprop: "thumbnail|original",
    pithumbsize: "1400",
    inprop: "url",
  });
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Wikipedia returned ${response.status}`);
  const data = await response.json();

  return Object.values(data.query?.pages ?? {})
    .map((page) => ({ page, similarity: nameSimilarity(pub.name, page.title ?? "") }))
    .filter(({ similarity }) => similarity >= 0.4)
    .sort((first, second) => second.similarity - first.similarity)[0]?.page ?? null;
}

function safeUrl(value) {
  if (!value) return "";
  const candidate = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function firstTag(tags, keys) {
  return keys.map((key) => tags[key]).find(Boolean) ?? "";
}

function humanise(value = "") {
  return value.replaceAll("_", " ").replaceAll(";", ", ");
}

function formatHours(value) {
  if (!value) return "Hours have not been added to the open data.";
  const days = { Mo: "Mon", Tu: "Tue", We: "Wed", Th: "Thu", Fr: "Fri", Sa: "Sat", Su: "Sun" };
  return value
    .split(";")
    .map((part) =>
      part
        .trim()
        .replace(/\b(Mo|Tu|We|Th|Fr|Sa|Su)\b/g, (day) => days[day])
        .replace(/\bPH\b/g, "Public holidays"),
    )
    .join("\n");
}

function addAction(container, label, href, primary = false) {
  if (!href) return;
  const link = document.createElement("a");
  link.className = `button-link${primary ? " primary" : ""}`;
  link.href = href;
  link.textContent = label;
  if (/^https?:/i.test(href)) {
    link.target = "_blank";
    link.rel = "noreferrer";
  }
  container.append(link);
}

function addContact(list, label, value, href = "") {
  if (!value) return;
  const term = document.createElement("dt");
  term.textContent = label;
  const detail = document.createElement("dd");

  if (href) {
    const link = document.createElement("a");
    link.href = href;
    link.textContent = value;
    if (/^https?:/i.test(href)) {
      link.target = "_blank";
      link.rel = "noreferrer";
    }
    detail.append(link);
  } else {
    detail.textContent = value;
  }

  list.append(term, detail);
}

function renderActions(pub, tags = {}, google = null, scraped = null) {
  const actions = document.querySelector("#profile-actions");
  actions.replaceChildren();
  actions.removeAttribute("aria-label");
  const website = safeUrl(
    scraped?.website || google?.websiteUri || firstTag(tags, ["contact:website", "website", "url"]),
  );
  const menu = safeUrl(scraped?.menu?.link || firstTag(tags, ["menu", "website:menu", "contact:menu"]));
  const phone =
    scraped?.phone || google?.internationalPhoneNumber ||
    google?.nationalPhoneNumber ||
    firstTag(tags, ["contact:phone", "phone"]);

  addAction(actions, "Visit website", website, true);
  addAction(actions, "View menu", menu, !website);
  addAction(actions, "Call pub", phone ? `tel:${phone.replace(/[^+\d]/g, "")}` : "");
  addAction(actions, "Book a table", scraped?.reservations?.[0]?.link ?? "");
  addAction(actions, "Order online", scraped?.orderOnline?.[0]?.link ?? "");
  addAction(actions, "View Google listing", scraped?.googleMapsUrl || google?.googleMapsUri || "");
  addAction(
    actions,
    "Open map",
    `https://www.openstreetmap.org/?mlat=${pub.latitude}&mlon=${pub.longitude}#map=18/${pub.latitude}/${pub.longitude}`,
    !website && !menu,
  );
}

function renderContact(pub, tags = {}, osmElement = null, google = null, scraped = null) {
  const list = document.querySelector("#contact-details");
  list.replaceChildren();
  list.classList.remove("skeleton-contact");
  list.removeAttribute("aria-label");
  const website = safeUrl(
    scraped?.website || google?.websiteUri || firstTag(tags, ["contact:website", "website", "url"]),
  );
  const phone =
    scraped?.phone || google?.internationalPhoneNumber ||
    google?.nationalPhoneNumber ||
    firstTag(tags, ["contact:phone", "phone"]);
  const email = firstTag(tags, ["contact:email", "email"]);

  addContact(list, "Address", pub.location);
  addContact(list, "Local authority", pub.localAuthority);
  addContact(list, "Telephone", phone, phone ? `tel:${phone.replace(/[^+\d]/g, "")}` : "");
  addContact(list, "Website", website ? new URL(website).hostname.replace(/^www\./, "") : "", website);
  addContact(list, "Email", email, email ? `mailto:${email}` : "");
  addContact(list, "Coordinates", `${pub.latitude.toFixed(5)}, ${pub.longitude.toFixed(5)}`);

  if (osmElement) {
    addContact(
      list,
      "Open data record",
      "View on OpenStreetMap",
      `https://www.openstreetmap.org/${osmElement.type}/${osmElement.id}`,
    );
  }

  if (scraped?.googleMapsUrl || google?.googleMapsUri) {
    addContact(list, "Google listing", "View on Google Maps", scraped?.googleMapsUrl || google.googleMapsUri);
  }
}

function isWetherspoon(pub, tags = {}, google = null, scraped = null) {
  const identity = [
    pub?.name,
    pub?.address,
    pub?.location,
    tags.name,
    tags.brand,
    tags.operator,
    tags.website,
    tags["contact:website"],
    google?.displayName?.text,
    google?.websiteUri,
    scraped?.title,
    scraped?.website,
  ].filter(Boolean).join(" ");
  return /\b(?:j\.?\s*d\.?\s+)?wetherspoons?\b|jdwetherspoon\.com/i.test(identity);
}

function typeFor(pub, tags, fsa = null, google = null, scraped = null) {
  if (isWetherspoon(pub, tags, google, scraped)) return "Wetherspoon pub";
  const scrapedFood = scraperOptions(scraped, ["offerings"]).some((option) => /\bfood\b/i.test(option));
  const foodLed = tags.amenity === "restaurant" || Boolean(tags.cuisine) || tags.food === "yes" ||
    /gastropub|restaurant/i.test(scraped?.categories?.join(" ") ?? "") || scrapedFood;
  if (foodLed) return "Gastropub / food-led pub";
  if (google?.primaryTypeDisplayName?.text) return google.primaryTypeDisplayName.text;
  if (fsa?.BusinessType && !/pub|bar|nightclub/i.test(fsa.BusinessType)) return fsa.BusinessType;
  if (tags.amenity === "bar") return "Bar";
  return "Pub";
}

function generatedDescription(pub, tags, type) {
  if (firstTag(tags, ["description:en", "description"])) {
    return firstTag(tags, ["description:en", "description"]);
  }

  const details = [];
  if (tags.cuisine) details.push(`serving ${humanise(tags.cuisine)}`);
  if (tags.operator) details.push(`operated by ${tags.operator}`);
  if (tags.microbrewery === "yes") details.push("with beer brewed on site");
  const suffix = details.length ? ` It is listed as ${details.join(" and ")}.` : "";
  return `${pub.name} is a ${type.toLocaleLowerCase("en-GB")} in ${pub.localAuthority}.${suffix}`;
}

function renderDrinks(tags, google = null, scraped = null) {
  const list = document.querySelector("#drink-details");
  list.replaceChildren();
  list.classList.remove("skeleton-copy");
  list.removeAttribute("aria-label");
  const drinks = [];

  if (tags.brewery && tags.brewery !== "yes") {
    drinks.push(`Breweries or beer brands: ${humanise(tags.brewery)}`);
  }
  if (tags.real_ale === "yes") drinks.push("Real ale available");
  else if (tags.real_ale && tags.real_ale !== "no") {
    drinks.push(/^\d+$/.test(tags.real_ale) ? `${tags.real_ale} real ales listed` : `Real ale: ${humanise(tags.real_ale)}`);
  }
  if (tags.real_cider === "yes") drinks.push("Real cider available");
  if (tags.microbrewery === "yes") drinks.push("Microbrewery on site");
  if (tags["drink:beer"] === "draught") drinks.push("Draught beer available");
  if (google?.servesBeer && !drinks.some((drink) => /beer|ale/i.test(drink))) {
    drinks.push("Beer served");
  }
  if (google?.servesWine) drinks.push("Wine served");
  for (const offering of scraperOptions(scraped, ["offerings"])) {
    if (/beer|wine|spirit|cocktail|alcohol|coffee/i.test(offering)) drinks.push(offering);
  }

  if (!drinks.length) {
    const item = document.createElement("li");
    item.className = "unavailable";
    item.textContent = "No current draught lineup is available in the open data.";
    list.append(item);
    return;
  }

  for (const drink of drinks) {
    const item = document.createElement("li");
    item.textContent = drink;
    list.append(item);
  }
}

function renderFacilities(tags, google = null, scraped = null) {
  const container = document.querySelector("#facility-list");
  container.replaceChildren();
  container.removeAttribute("aria-label");
  const options = [
    [tags.outdoor_seating === "yes" || google?.outdoorSeating, "Outdoor seating"],
    [tags.beer_garden === "yes", "Beer garden"],
    [
      tags.wheelchair === "yes" || google?.accessibilityOptions?.wheelchairAccessibleEntrance,
      "Wheelchair accessible",
    ],
    [tags.dog === "yes" || tags.dogs === "yes" || google?.allowsDogs, "Dog friendly"],
    [tags.internet_access === "wlan", "Wi-Fi"],
    [tags.live_music === "yes", "Live music"],
    [tags.accommodation === "yes", "Accommodation"],
    [tags.takeaway === "yes", "Takeaway"],
    [tags.reservation === "yes" || google?.reservable, "Reservations"],
    [tags.highchair === "yes", "Highchairs"],
    [tags.real_fire === "yes", "Real fire"],
    [google?.dineIn, "Dine-in"],
    [google?.takeout, "Takeaway"],
    [google?.delivery, "Delivery"],
    [google?.goodForGroups, "Good for groups"],
  ].filter(([available]) => available);
  const scrapedFacilities = scraperOptions(scraped, [
    "service_options", "highlights", "accessibility", "dining_options", "amenities",
    "atmosphere", "crowd", "planning", "payments", "children", "parking", "pets",
  ]);

  if (!options.length && !scrapedFacilities.length) {
    const message = document.createElement("p");
    message.className = "unavailable";
    message.textContent = "Facilities have not been added to the open data.";
    container.append(message);
    return;
  }

  for (const label of new Set([...options.map(([, optionLabel]) => optionLabel), ...scrapedFacilities])) {
    const chip = document.createElement("span");
    chip.className = "facility";
    chip.textContent = label;
    container.append(chip);
  }
}

function renderOfferings(scraped = null) {
  const container = document.querySelector("#offering-list");
  container.replaceChildren();
  container.removeAttribute("aria-label");
  const offerings = scraperOptions(scraped, ["offerings", "popular_for"]);
  if (!offerings.length) {
    const message = document.createElement("p");
    message.className = "unavailable";
    message.textContent = "Offerings have not been added to the available listings.";
    container.append(message);
    return;
  }
  for (const label of new Set(offerings)) {
    const chip = document.createElement("span");
    chip.className = "facility";
    chip.textContent = label;
    container.append(chip);
  }
}

function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" }).format(date);
}

function renderHygiene(record) {
  const container = document.querySelector("#hygiene-details");
  container.replaceChildren();
  container.removeAttribute("aria-label");

  if (!record) {
    const message = document.createElement("p");
    message.className = "unavailable";
    message.textContent = "No confidently matching current Food Standards Agency record was found.";
    container.append(message);
    return;
  }

  const rating = document.createElement("p");
  rating.className = "hygiene-rating";
  rating.textContent = /^\d+$/.test(record.RatingValue)
    ? `${record.RatingValue} / 5`
    : record.RatingValue;
  const meta = document.createElement("p");
  meta.className = "rating-meta";
  meta.textContent = [record.BusinessType, formatDate(record.RatingDate)]
    .filter(Boolean)
    .join(" · ");
  container.append(rating, meta);

  const scoreParts = [
    ["Hygiene", record.scores?.Hygiene],
    ["Structure", record.scores?.Structural],
    ["Management confidence", record.scores?.ConfidenceInManagement],
  ].filter(([, value]) => value !== null && value !== undefined);
  if (scoreParts.length) {
    const scores = document.createElement("p");
    scores.className = "rating-meta";
    scores.textContent = scoreParts.map(([label, value]) => `${label}: ${value}`).join(" · ");
    container.append(scores);
  }
}

function renderPublicRating(google, scraped = null) {
  const container = document.querySelector("#public-rating");
  container.replaceChildren();
  container.removeAttribute("aria-label");

  const ratingValue = scraped?.rating || google?.rating;
  if (!ratingValue) {
    const message = document.createElement("p");
    message.className = "unavailable";
    message.textContent = google?.businessStatus === "CLOSED_PERMANENTLY"
      ? "This venue is listed as permanently closed."
      : "No additional public rating is available.";
    container.append(message);
    return;
  }

  const rating = document.createElement("p");
  rating.className = "public-rating-value";
  rating.textContent = `${Number(ratingValue).toFixed(1)} / 5`;
  const meta = document.createElement("p");
  meta.className = "rating-meta";
  const scrapedStatus = /\b(open|closed|operational)\b/i.test(scraped?.status ?? "")
    ? scraped.status
    : "";
  meta.textContent = [
    scraped?.reviewCount
      ? `${scraped.reviewCount.toLocaleString("en-GB")} Google ratings`
      : google?.userRatingCount ? `${google.userRatingCount.toLocaleString("en-GB")} Google ratings` : "Google",
    scraped?.priceRange || humanise(google?.priceLevel ?? ""),
    scrapedStatus || (google?.businessStatus === "OPERATIONAL" ? "Listed as open" : humanise(google?.businessStatus ?? "")),
  ].filter(Boolean).join(" · ");
  container.append(rating, meta);
}

function renderSources({ fsa, osm, google, scraped, wikipedia, photos }) {
  const container = document.querySelector("#source-badges");
  const names = [
    "Open Pubs",
    fsa && "Food Standards Agency",
    osm && "OpenStreetMap",
    google && "Google Places",
    scraped && "Google Maps · gosom scraper",
    wikipedia && "Wikipedia",
    photos.length && "External venue photography",
  ].filter(Boolean);
  container.replaceChildren();
  container.setAttribute("aria-label", "Information sources");
  for (const name of names) {
    const badge = document.createElement("span");
    badge.textContent = name;
    container.append(badge);
  }
}

function renderMenu(tags, scraped = null) {
  const container = document.querySelector("#menu-content");
  container.replaceChildren();
  container.classList.remove("skeleton-menu");
  container.removeAttribute("aria-label");
  const menu = safeUrl(scraped?.menu?.link || firstTag(tags, ["menu", "website:menu", "contact:menu"]));
  const menuPictures = (scraped?.images ?? []).filter((image) => /menu/i.test(image.title));

  if (!menu && !menuPictures.length) {
    const message = document.createElement("p");
    message.className = "unavailable";
    message.textContent = "A menu or menu photograph is not available in the open data. Check the pub’s website for the latest offering.";
    container.append(message);
    return;
  }

  for (const picture of menuPictures) {
    const image = document.createElement("img");
    image.className = "menu-preview is-loading";
    image.src = picture.url;
    image.alt = `${picture.title} picture for ${scraped.title || "the pub"}`;
    image.loading = "lazy";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("load", () => image.classList.remove("is-loading"), { once: true });
    image.addEventListener("error", () => image.remove(), { once: true });
    container.append(image);
  }

  if (/\.(avif|gif|jpe?g|png|webp)(?:\?|#|$)/i.test(menu)) {
    const image = document.createElement("img");
    image.className = "menu-preview is-loading";
    image.src = menu;
    image.alt = "Pub menu";
    image.loading = "lazy";
    image.addEventListener("load", () => image.classList.remove("is-loading"), { once: true });
    image.addEventListener("error", () => image.remove(), { once: true });
    container.append(image);
  }

  if (!menu) return;
  const link = document.createElement("a");
  link.className = "button-link primary";
  link.href = menu;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = "Open the current menu";
  container.append(link);
}

function renderLocalProfile(pub) {
  document.title = `${pub.name} · UK Pub List`;
  document.querySelector("#pub-name").textContent = pub.name;
  document.querySelector("#pub-address").textContent = pub.location;
  document.querySelector("#location-note").textContent =
    pub.coordinateSource === "postcode"
      ? "Map position is approximate and based on the postcode centre."
      : "Map position supplied by the source dataset.";
}

function renderOnlineDetails(pub, osmElement, fsa, google, scraped, wikipedia) {
  const tags = osmElement?.tags ?? {};
  const type = typeFor(pub, tags, fsa, google, scraped);
  for (const selector of ["#pub-description", "#opening-hours", "#food-details", "#food-hours"]) {
    const element = document.querySelector(selector);
    element.classList.remove("skeleton-copy");
    element.removeAttribute("aria-label");
  }
  document.querySelector("#pub-type").textContent = type;
  document.querySelector("#pub-description").textContent =
    scraped?.description || google?.editorialSummary?.text || wikipedia?.extract || generatedDescription(pub, tags, type);
  document.querySelector("#opening-hours").textContent =
    formatScrapedHours(scraped?.openHours) || google?.regularOpeningHours?.weekdayDescriptions?.join("\n") ||
    formatHours(tags.opening_hours);

  const cuisine = tags.cuisine ? `Cuisine: ${humanise(tags.cuisine)}.` : "";
  const googleMealTypes = [
    google?.servesBreakfast && "breakfast",
    google?.servesLunch && "lunch",
    google?.servesDinner && "dinner",
  ].filter(Boolean);
  const scrapedFood = scraperOptions(scraped, ["offerings", "dining_options"])
    .filter((option) => /food|dining|table service|seating/i.test(option));
  const foodMessage =
    tags.food === "no"
      ? "Food is not listed as served."
      : cuisine ||
        (googleMealTypes.length
          ? `Serves ${googleMealTypes.join(", ")}.`
          : scrapedFood.length
            ? `${scrapedFood.join(" · ")}.`
          : tags.food === "yes"
            ? "Food is served."
            : "Food availability has not been added to the available sources.");
  document.querySelector("#food-details").textContent = foodMessage;
  document.querySelector("#food-hours").textContent = tags["opening_hours:kitchen"]
    ? `Food serving times\n${formatHours(tags["opening_hours:kitchen"])}`
    : "Food serving times have not been added.";

  renderActions(pub, tags, google, scraped);
  renderContact(pub, tags, osmElement, google, scraped);
  renderDrinks(tags, google, scraped);
  renderFacilities(tags, google, scraped);
  renderOfferings(scraped);
  renderMenu(tags, scraped);
  renderHygiene(fsa);
  renderPublicRating(google, scraped);
}

function stripHtml(value = "") {
  return new DOMParser().parseFromString(value, "text/html").body.textContent?.trim() ?? "";
}

async function commonsRequest(parameters) {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  const params = new URLSearchParams({ action: "query", format: "json", origin: "*", ...parameters });
  url.search = params.toString();
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Wikimedia Commons returned ${response.status}`);
  return response.json();
}

function photoFromCommonsPage(page) {
  const info = page.imageinfo?.[0];
  if (!info?.url || !info.mime?.startsWith("image/")) return null;
  const metadata = info.extmetadata ?? {};
  return {
    url: info.thumburl ?? info.url,
    sourceUrl: info.descriptionurl ?? info.url,
    title: page.title?.replace(/^File:/, "") ?? "Pub photograph",
    description: stripHtml(metadata.ImageDescription?.value),
    artist: stripHtml(metadata.Artist?.value),
    license: stripHtml(metadata.LicenseShortName?.value),
  };
}

async function fetchCommonsFile(title) {
  const data = await commonsRequest({
    prop: "imageinfo",
    iiprop: "url|mime|extmetadata",
    iiurlwidth: "1400",
    titles: title.startsWith("File:") ? title : `File:${title}`,
  });
  return Object.values(data.query?.pages ?? {}).map(photoFromCommonsPage).filter(Boolean);
}

async function fetchCommonsCategory(category) {
  const data = await commonsRequest({
    generator: "categorymembers",
    gcmtitle: category.startsWith("Category:") ? category : `Category:${category}`,
    gcmtype: "file",
    gcmlimit: "10",
    prop: "imageinfo",
    iiprop: "url|mime|extmetadata",
    iiurlwidth: "1400",
  });
  return Object.values(data.query?.pages ?? {}).map(photoFromCommonsPage).filter(Boolean);
}

async function fetchWikidataPhoto(qid) {
  if (!/^Q\d+$/.test(qid ?? "")) return [];
  const response = await fetch(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`);
  if (!response.ok) return [];
  const data = await response.json();
  const filename = data.entities?.[qid]?.claims?.P18?.[0]?.mainsnak?.datavalue?.value;
  return filename ? fetchCommonsFile(filename) : [];
}

async function fetchNearbyPhotos(pub) {
  const data = await commonsRequest({
    generator: "geosearch",
    ggsprimary: "all",
    ggsnamespace: "6",
    ggsradius: "250",
    ggslimit: "30",
    ggscoord: `${pub.latitude}|${pub.longitude}`,
    prop: "imageinfo",
    iiprop: "url|mime|extmetadata",
    iiurlwidth: "1400",
  });
  const terms = normaliseText(pub.name).split(" ").filter((term) => term.length >= 3);

  return Object.values(data.query?.pages ?? {})
    .map(photoFromCommonsPage)
    .filter(Boolean)
    .filter((photo) => {
      const haystack = normaliseText(`${photo.title} ${photo.description}`);
      return terms.some((term) => haystack.includes(term));
    });
}

async function fetchPhotos(pub, tags, google = null, scraped = null, wikipedia = null) {
  const jobs = [fetchNearbyPhotos(pub)];
  const commons = tags.wikimedia_commons;
  if (commons?.startsWith("File:")) jobs.push(fetchCommonsFile(commons));
  if (commons?.startsWith("Category:")) jobs.push(fetchCommonsCategory(commons));
  if (tags.wikidata) jobs.push(fetchWikidataPhoto(tags.wikidata));

  const results = await Promise.allSettled(jobs);
  const photos = results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));

  const wikipediaImage = wikipedia?.original?.source || wikipedia?.thumbnail?.source;
  if (wikipediaImage) {
    photos.unshift({
      url: wikipediaImage,
      sourceUrl: wikipedia.fullurl,
      title: `${pub.name} photograph`,
      description: "",
      artist: "Wikipedia",
      license: "View article for image credit",
    });
  }

  const scrapedPhotos = (scraped?.images?.slice(0, 8) ?? []).map((photo) => ({
    url: photo.url,
    sourceUrl: scraped.googleMapsUrl,
    title: photo.title || `${pub.name} photograph`,
    description: `${photo.title || "Venue"} photograph for ${pub.name}`,
    artist: "Google Maps",
    license: photo.title || "Venue photograph",
  }));
  photos.unshift(...scrapedPhotos);

  for (const photo of google?.photos?.slice(0, 6) ?? []) {
    const attribution = photo.authorAttributions?.[0];
    photos.unshift({
      url: `/api/google-photo?name=${encodeURIComponent(photo.name)}`,
      sourceUrl: attribution?.uri || google.googleMapsUri,
      title: `${pub.name} photograph`,
      description: "",
      artist: attribution?.displayName || "Google Places contributor",
      license: "Google Places",
    });
  }

  const directImage = safeUrl(tags.image);
  if (directImage) {
    photos.unshift({
      url: directImage,
      sourceUrl: directImage,
      title: `${pub.name} photograph`,
      description: "",
      artist: "",
      license: "Source linked from OpenStreetMap",
    });
  }

  const seen = new Set();
  return photos.filter((photo) => {
    if (seen.has(photo.url)) return false;
    seen.add(photo.url);
    return true;
  }).slice(0, 7);
}

function renderPhotos(pub, photos) {
  const gallery = document.querySelector("#photo-gallery");
  gallery.replaceChildren();

  if (!photos.length) {
    const message = document.createElement("p");
    message.className = "unavailable";
    message.textContent = "No clearly matching photographs were found for this pub.";
    gallery.append(message);
    return;
  }

  let settledPhotos = 0;
  let loadedPhotos = 0;
  const settlePhoto = (loaded) => {
    settledPhotos += 1;
    if (loaded) loadedPhotos += 1;
    if (settledPhotos === photos.length && loadedPhotos === 0) {
      const message = document.createElement("p");
      message.className = "unavailable";
      message.textContent = "No clearly matching photographs could be loaded for this pub.";
      gallery.append(message);
    }
  };

  for (const photo of photos) {
    const figure = document.createElement("figure");
    figure.className = "photo-card skeleton";
    const image = document.createElement("img");
    image.src = photo.url;
    image.alt = photo.description || `${pub.name} photograph`;
    image.loading = "lazy";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("load", () => {
      figure.classList.remove("skeleton");
      settlePhoto(true);
    }, { once: true });
    image.addEventListener("error", () => {
      figure.remove();
      settlePhoto(false);
    }, { once: true });
    const caption = document.createElement("figcaption");
    const link = document.createElement("a");
    link.href = photo.sourceUrl;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.textContent = [photo.artist, photo.license].filter(Boolean).join(" · ") || "View image source";
    caption.append(link);
    figure.append(image, caption);
    gallery.append(figure);
  }
}

function renderReviewStars(container, rating) {
  container.replaceChildren();
  container.setAttribute("aria-label", `${Number(rating).toFixed(1)} out of 5 stars`);
  for (let index = 0; index < 5; index += 1) {
    const star = document.createElement("span");
    star.className = "review-star";
    const fill = Math.max(0, Math.min(1, rating - index)) * 100;
    star.style.setProperty("--fill", `${fill}%`);
    star.textContent = "★";
    star.setAttribute("aria-hidden", "true");
    container.append(star);
  }
}

function editCommunityReview(review) {
  const form = document.querySelector("#review-form");
  form.elements.rating.value = review.rating;
  form.elements.text.value = review.text;
  document.querySelector("#review-submit").textContent = "Update review";
  updateReviewComposer();
  form.scrollIntoView({ behavior: "smooth", block: "center" });
  window.setTimeout(() => form.elements.text.focus(), 350);
}

async function deleteCommunityReview(pub) {
  const url = new URL("/api/reviews", window.location.origin);
  url.searchParams.set("pubId", pub.id);
  const response = await fetch(url, { method: "DELETE" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "The review could not be deleted.");
  await refreshCommunityReviews(pub);
}

function renderCommunityReviewList(reviews, pub) {
  const list = document.querySelector("#review-list");
  const summary = document.querySelector("#review-summary");
  list.replaceChildren();
  if (!reviews.length) {
    summary.textContent = "No reviews yet";
    const message = document.createElement("p");
    message.className = "unavailable";
    message.textContent = "Be the first member to review this pub.";
    list.append(message);
    return;
  }

  const average = reviews.reduce((total, review) => total + review.rating, 0) / reviews.length;
  summary.textContent = `${average.toFixed(1)} average · ${reviews.length.toLocaleString("en-GB")} ${reviews.length === 1 ? "review" : "reviews"}`;
  for (const review of reviews) {
    const card = document.createElement("article");
    card.className = "review-card";
    const header = document.createElement("div");
    header.className = "review-card-header";
    const author = document.createElement("p");
    author.className = "review-author";
    author.textContent = review.username;
    const stars = document.createElement("div");
    stars.className = "review-stars";
    renderReviewStars(stars, review.rating);
    header.append(author, stars);
    const copy = document.createElement("p");
    copy.className = "review-copy";
    copy.textContent = review.text;
    const date = document.createElement("p");
    date.className = "review-date";
    date.textContent = `Updated ${formatDate(review.updatedAt)}`;
    card.append(header, copy, date);
    if (review.isOwn) {
      const actions = document.createElement("div");
      actions.className = "review-actions";
      const editButton = document.createElement("button");
      editButton.className = "review-action";
      editButton.type = "button";
      editButton.textContent = "Edit review";
      editButton.addEventListener("click", () => editCommunityReview(review));
      const deleteButton = document.createElement("button");
      deleteButton.className = "review-action danger";
      deleteButton.type = "button";
      deleteButton.textContent = "Delete review";
      deleteButton.addEventListener("click", async () => {
        if (!window.confirm("Delete your review? This cannot be undone.")) return;
        deleteButton.disabled = true;
        try {
          await deleteCommunityReview(pub);
        } catch (error) {
          window.alert(error.message);
          deleteButton.disabled = false;
        }
      });
      actions.append(editButton, deleteButton);
      card.append(actions);
    }
    list.append(card);
  }
}

async function fetchCommunityReviews(pub) {
  const url = new URL("/api/reviews", window.location.origin);
  url.searchParams.set("pubId", pub.id);
  const response = await fetch(url);
  if (!response.ok) throw new Error("Reviews could not be loaded.");
  return response.json();
}

async function fetchAccountProfile() {
  const response = await fetch("/api/me");
  if (!response.ok) throw new Error("Account details could not be loaded.");
  return response.json();
}

async function refreshCommunityReviews(pub, accountProfile = null) {
  const [reviewData, memberData] = await Promise.all([
    fetchCommunityReviews(pub),
    accountProfile ? Promise.resolve(accountProfile) : fetchAccountProfile(),
  ]);
  const form = document.querySelector("#review-form");
  const loginPrompt = document.querySelector("#review-login-prompt");
  const summary = document.querySelector("#review-summary");
  renderCommunityReviewList(reviewData.reviews, pub);

  if (!reviewData.configured || !memberData.configured) {
    form.hidden = true;
    loginPrompt.hidden = true;
    summary.textContent = "Reviews are not configured";
    return memberData;
  }
  if (!memberData.account) {
    form.hidden = true;
    loginPrompt.hidden = false;
    return memberData;
  }

  loginPrompt.hidden = true;
  form.hidden = false;
  const ownReview = memberData.reviews.find((review) => review.pubId === pub.id);
  const rating = ownReview?.rating ?? 3;
  form.elements.rating.value = rating;
  form.elements.text.value = ownReview?.text ?? "";
  document.querySelector("#review-submit").textContent = ownReview ? "Update review" : "Publish review";
  updateReviewComposer();
  return memberData;
}

function updateReviewComposer() {
  const ratingInput = document.querySelector("#review-rating");
  const textInput = document.querySelector("#review-text");
  const rating = Number(ratingInput.value);
  document.querySelector("#review-rating-output").textContent = `${rating.toFixed(1)} stars`;
  renderReviewStars(document.querySelector("#review-star-preview"), rating);
  document.querySelector("#review-character-count").textContent =
    `${[...textInput.value].length.toLocaleString("en-GB")} / 1,000`;
}

function initialiseCommunityReviews(pub) {
  const form = document.querySelector("#review-form");
  const ratingInput = document.querySelector("#review-rating");
  const textInput = document.querySelector("#review-text");
  const submit = document.querySelector("#review-submit");
  const message = document.querySelector("#review-form-message");
  const loginLink = document.querySelector("#review-login-link");
  loginLink.href = `login.html?next=${encodeURIComponent(`/pub.html?id=${pub.id}#community-reviews`)}`;
  ratingInput.addEventListener("input", updateReviewComposer);
  textInput.addEventListener("input", updateReviewComposer);
  updateReviewComposer();

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    message.hidden = true;
    const text = textInput.value.trim();
    if (!text || [...text].length > 1_000) {
      message.textContent = "Review text must contain 1–1,000 characters.";
      message.classList.add("is-error");
      message.hidden = false;
      return;
    }
    submit.disabled = true;
    submit.textContent = "Saving…";
    try {
      const response = await fetch("/api/reviews", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pubId: pub.id, rating: Number(ratingInput.value), text }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "The review could not be saved.");
      message.textContent = "Your review has been saved.";
      message.classList.remove("is-error");
      message.hidden = false;
      await refreshCommunityReviews(pub);
    } catch (error) {
      message.textContent = error.message;
      message.classList.add("is-error");
      message.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });

  refreshCommunityReviews(pub).catch((error) => {
    document.querySelector("#review-summary").textContent = "Reviews unavailable";
    const list = document.querySelector("#review-list");
    list.replaceChildren();
    const messageElement = document.createElement("p");
    messageElement.className = "unavailable";
    messageElement.textContent = error.message;
    list.append(messageElement);
  });
}

function initialiseListSaving(pub) {
  const button = document.querySelector("#save-to-list-button");
  const panel = document.querySelector("#save-to-list-panel");
  const status = document.querySelector("#save-to-list-status");
  const form = document.querySelector("#save-to-list-form");
  const select = document.querySelector("#save-to-list-select");
  let loaded = false;

  async function loadMemberLists() {
    status.hidden = false;
    status.textContent = "Loading your lists…";
    form.hidden = true;
    try {
      const response = await fetch("/api/lists?mine=1");
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Your lists could not be loaded.");
      select.replaceChildren();
      for (const list of result.lists) {
        const option = document.createElement("option");
        option.value = list.id;
        option.textContent = `${list.name} (${list.itemCount})`;
        select.append(option);
      }
      if (!result.lists.length) {
        status.textContent = "You do not have any lists yet. Create one on the Lists page first.";
        return;
      }
      status.hidden = true;
      form.hidden = false;
      loaded = true;
    } catch (error) {
      status.textContent = error.message;
    }
  }

  button.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    button.setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden && !loaded) loadMemberLists();
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    status.hidden = true;
    try {
      const response = await fetch("/api/list-items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ listId: select.value, pubId: pub.id }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "The pub could not be added.");
      status.hidden = false;
      status.textContent = "Added to your list.";
      form.hidden = true;
      loaded = false;
    } catch (error) {
      status.hidden = false;
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}

async function initialiseProfile() {
  if (!pubId) {
    profileStatus.hidden = true;
    profileError.hidden = false;
    return;
  }

  try {
    const pub = await loadPub();
    if (!pub) throw new Error("Unknown pub ID");

    renderLocalProfile(pub);
    profileStatus.hidden = true;
    profile.hidden = false;
    initialiseCommunityReviews(pub);
    initialiseListSaving(pub);

    const [osmResult, fsaResult, googleResult, scrapedResult, wikipediaResult] = await Promise.allSettled([
      fetchOsmDetails(pub),
      fetchFsaDetails(pub),
      fetchGoogleDetails(pub),
      fetchScrapedGoogleDetails(pub),
      fetchWikipediaDetails(pub),
    ]);
    const osmElement = osmResult.status === "fulfilled" ? osmResult.value : null;
    const fsa = fsaResult.status === "fulfilled" ? fsaResult.value : null;
    const google = googleResult.status === "fulfilled" ? googleResult.value : null;
    const scraped = scrapedResult.status === "fulfilled" ? scrapedResult.value : null;
    const wikipedia = wikipediaResult.status === "fulfilled" ? wikipediaResult.value : null;

    if (osmResult.status === "rejected") {
      console.warn("Live OpenStreetMap details are unavailable", osmResult.reason);
    }
    if (fsaResult.status === "rejected") {
      console.warn("Food Standards Agency details are unavailable", fsaResult.reason);
    }
    if (googleResult.status === "rejected") {
      console.warn("Google Places details are unavailable", googleResult.reason);
    }
    if (scrapedResult.status === "rejected") {
      console.warn("Google Maps scraper details are unavailable", scrapedResult.reason);
    }
    if (wikipediaResult.status === "rejected") {
      console.warn("Wikipedia details are unavailable", wikipediaResult.reason);
    }

    renderOnlineDetails(pub, osmElement, fsa, google, scraped, wikipedia);
    const photos = await fetchPhotos(pub, osmElement?.tags ?? {}, google, scraped, wikipedia);
    renderPhotos(pub, photos);
    renderSources({ fsa, osm: osmElement, google, scraped, wikipedia, photos });
    profile.setAttribute("aria-busy", "false");
    liveStatus.classList.add("is-complete");
    const sourceCount = [osmElement, fsa, google, scraped, wikipedia].filter(Boolean).length;
    liveStatus.lastChild.textContent = sourceCount
      ? ` Profile enriched from ${sourceCount} current venue source${sourceCount === 1 ? "" : "s"}. Confirm time-sensitive information with the venue.`
      : " The core profile is ready; current matching venue information was not available.";
  } catch (error) {
    console.error(error);
    profileStatus.hidden = true;
    profile.hidden = true;
    profileError.hidden = false;
  }
}

initialiseProfile();
