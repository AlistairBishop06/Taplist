const PAGE_SIZE = 500;

const state = {
  pubs: [],
  filteredPubs: [],
  visibleCount: PAGE_SIZE,
  activeView: "list",
  map: null,
  markerCluster: null,
  markerIcon: null,
  mapReady: false,
  mapNeedsUpdate: true,
  filterTimer: null,
};

const list = document.querySelector("#pub-list");
const search = document.querySelector("#search");
const resultCount = document.querySelector("#result-count");
const status = document.querySelector("#status");
const statusMessage = document.querySelector("#status-message");
const errorPanel = document.querySelector("#error");
const showMore = document.querySelector("#show-more");
const retry = document.querySelector("#retry");
const listTab = document.querySelector("#list-tab");
const mapTab = document.querySelector("#map-tab");
const listPanel = document.querySelector("#list-panel");
const mapPanel = document.querySelector("#map-panel");
const mapStatus = document.querySelector("#map-status");
const initialUrl = new URL(window.location.href);
const initialQuery = initialUrl.searchParams.get("q")?.trim() ?? "";
const initialView = ["#map", "#map-tab"].includes(initialUrl.hash) ? "map" : "list";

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

  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function postcodeKey(postcode = "") {
  return postcode.trim().toUpperCase().replace(/\s+/g, "");
}

function normalisePubs(csv, postcodeCoordinates = {}) {
  return parseCsv(csv)
    .map((row) => {
      const address = row[2]?.trim();
      const postcode = row[3]?.trim();
      const localAuthority = row[8]?.trim();
      const suppliedLatitude = Number(row[6]);
      const suppliedLongitude = Number(row[7]);
      const hasSuppliedCoordinates =
        Number.isFinite(suppliedLatitude) && Number.isFinite(suppliedLongitude);
      const fallbackCoordinates = postcodeCoordinates[postcodeKey(postcode)];

      return {
        id: row[0],
        name: row[1]?.trim(),
        address,
        postcode,
        localAuthority,
        latitude: hasSuppliedCoordinates
          ? suppliedLatitude
          : Number(fallbackCoordinates?.[0]),
        longitude: hasSuppliedCoordinates
          ? suppliedLongitude
          : Number(fallbackCoordinates?.[1]),
        coordinateSource: hasSuppliedCoordinates ? "venue" : "postcode",
        location:
          [address, postcode].filter(Boolean).join(", ") ||
          localAuthority ||
          "Location not supplied",
      };
    })
    .filter((pub) => pub.id && pub.name)
    .sort(
      (first, second) =>
        first.name.localeCompare(second.name, "en-GB") ||
        first.location.localeCompare(second.location, "en-GB"),
    );
}

async function fetchPubs() {
  const [pubResponse, coordinatesResponse] = await Promise.all([
    fetch("data/open_pubs.csv"),
    fetch("data/postcode_coordinates.json"),
  ]);

  if (!pubResponse.ok) throw new Error(`The pub list returned ${pubResponse.status}`);
  if (!coordinatesResponse.ok) {
    throw new Error(`The postcode locations returned ${coordinatesResponse.status}`);
  }

  return {
    csv: await pubResponse.text(),
    postcodeCoordinates: await coordinatesResponse.json(),
  };
}

function createRow(pub) {
  const item = document.createElement("li");
  item.className = "pub-row";

  const name = document.createElement("a");
  name.className = "pub-name";
  name.textContent = pub.name;
  name.href = `pub.html?id=${encodeURIComponent(pub.id)}`;

  const location = document.createElement("span");
  location.className = "pub-location";
  location.textContent = pub.location;

  item.append(name, location);
  return item;
}

function render() {
  list.replaceChildren();

  const visiblePubs = state.filteredPubs.slice(0, state.visibleCount);
  const fragment = document.createDocumentFragment();
  visiblePubs.forEach((pub) => fragment.append(createRow(pub)));
  list.append(fragment);

  if (state.filteredPubs.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No pubs match that search.";
    list.append(empty);
  }

  const total = state.filteredPubs.length;
  const shown = Math.min(state.visibleCount, total);
  resultCount.textContent =
    state.activeView === "map"
      ? total === state.pubs.length
        ? `${total.toLocaleString("en-GB")} pubs mapped`
        : `${total.toLocaleString("en-GB")} matches mapped`
      : total === state.pubs.length
        ? `${total.toLocaleString("en-GB")} pubs · showing ${shown.toLocaleString("en-GB")}`
        : `${total.toLocaleString("en-GB")} matches · showing ${shown.toLocaleString("en-GB")}`;

  showMore.hidden = shown >= total;
  if (!showMore.hidden) {
    showMore.textContent = `Show more pubs (${(total - shown).toLocaleString("en-GB")} remaining)`;
  }
}

function createPopup(pub) {
  const popup = document.createElement("article");
  popup.className = "map-popup";

  const name = document.createElement("h3");
  const nameLink = document.createElement("a");
  nameLink.href = `pub.html?id=${encodeURIComponent(pub.id)}`;
  nameLink.textContent = pub.name;
  name.append(nameLink);

  const address = document.createElement("p");
  address.textContent = pub.location;

  const authority = document.createElement("p");
  authority.className = "map-popup-meta";
  authority.textContent = pub.localAuthority || "Local authority not supplied";

  const coordinates = document.createElement("p");
  coordinates.className = "map-popup-meta";
  coordinates.textContent =
    pub.coordinateSource === "postcode"
      ? `Approximate postcode position · ${pub.latitude.toFixed(5)}, ${pub.longitude.toFixed(5)}`
      : `${pub.latitude.toFixed(5)}, ${pub.longitude.toFixed(5)}`;

  const mapLink = document.createElement("a");
  mapLink.href = `https://www.openstreetmap.org/?mlat=${pub.latitude}&mlon=${pub.longitude}#map=18/${pub.latitude}/${pub.longitude}`;
  mapLink.target = "_blank";
  mapLink.rel = "noreferrer";
  mapLink.textContent = "View on OpenStreetMap";

  const profileLink = document.createElement("a");
  profileLink.className = "map-popup-primary-link";
  profileLink.href = `pub.html?id=${encodeURIComponent(pub.id)}`;
  profileLink.textContent = "View pub profile";

  const links = document.createElement("div");
  links.className = "map-popup-links";
  links.append(profileLink, mapLink);

  popup.append(name, address, authority, coordinates, links);
  return popup;
}

function createMarker(pub) {
  return L.marker([pub.latitude, pub.longitude], {
    icon: state.markerIcon,
    title: pub.name,
    alt: pub.name,
  }).bindPopup(() => createPopup(pub), { maxWidth: 290 });
}

function pubsWithCoordinates() {
  return state.filteredPubs.filter(
    (pub) => Number.isFinite(pub.latitude) && Number.isFinite(pub.longitude),
  );
}

function updateMapMarkers() {
  if (!state.mapReady || !state.markerCluster) return;

  mapStatus.hidden = false;
  mapStatus.querySelector("span:last-child").textContent = "Updating map markers…";
  state.markerCluster.clearLayers();

  const markers = pubsWithCoordinates().map(createMarker);
  state.markerCluster.addLayers(markers);
  state.mapNeedsUpdate = false;

  if (markers.length === 0) {
    mapStatus.querySelector("span:last-child").textContent =
      "No mapped pubs match that search.";
    return;
  }

}

function initialiseMap() {
  if (state.mapReady) {
    window.setTimeout(() => state.map.invalidateSize(), 0);
    return;
  }

  if (!window.L || typeof L.markerClusterGroup !== "function") {
    mapStatus.classList.add("has-error");
    mapStatus.querySelector(".spinner")?.remove();
    mapStatus.querySelector("span:last-child").textContent =
      "The map library could not load. Check your internet connection and try again.";
    return;
  }

  state.map = L.map("pub-map", {
    minZoom: 5,
    maxZoom: 19,
    zoomControl: true,
  });

  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
  }).addTo(state.map);

  state.map.fitBounds(
    [
      [49.8, -8.7],
      [60.9, 1.8],
    ],
    { padding: [12, 12] },
  );

  state.markerCluster = L.markerClusterGroup({
    chunkedLoading: true,
    chunkInterval: 100,
    chunkDelay: 30,
    maxClusterRadius: 55,
    removeOutsideVisibleBounds: true,
    showCoverageOnHover: false,
    chunkProgress(processed, total) {
      if (processed >= total) {
        mapStatus.hidden = true;
        return;
      }

      mapStatus.hidden = false;
      mapStatus.querySelector("span:last-child").textContent =
        `Mapping ${processed.toLocaleString("en-GB")} of ${total.toLocaleString("en-GB")} pubs…`;
    },
  });
  state.markerIcon = L.divIcon({
    className: "pub-marker-icon",
    html: "<span></span>",
    iconSize: [28, 36],
    iconAnchor: [14, 36],
    popupAnchor: [0, -32],
  });
  state.map.addLayer(state.markerCluster);
  state.mapReady = true;
  updateMapMarkers();
}

function switchView(view) {
  state.activeView = view;
  const showMap = view === "map";

  listTab.classList.toggle("is-active", !showMap);
  mapTab.classList.toggle("is-active", showMap);
  listTab.setAttribute("aria-selected", String(!showMap));
  mapTab.setAttribute("aria-selected", String(showMap));
  listPanel.hidden = showMap;
  mapPanel.hidden = !showMap;

  if (state.pubs.length) render();
  if (showMap && state.pubs.length) {
    if (state.mapReady) {
      window.setTimeout(() => state.map.invalidateSize(), 0);
      if (state.mapNeedsUpdate) updateMapMarkers();
    } else {
      initialiseMap();
    }
  }
}

function filterPubs() {
  const query = search.value.trim().toLocaleLowerCase("en-GB");
  state.filteredPubs = query
    ? state.pubs.filter((pub) =>
        `${pub.name} ${pub.location}`.toLocaleLowerCase("en-GB").includes(query),
      )
    : state.pubs;
  state.visibleCount = PAGE_SIZE;
  state.mapNeedsUpdate = true;
  render();

  window.clearTimeout(state.filterTimer);
  if (state.mapReady && state.activeView === "map") {
    state.filterTimer = window.setTimeout(updateMapMarkers, 250);
  }
}

async function loadPubs() {
  status.hidden = false;
  errorPanel.hidden = true;
  list.replaceChildren();
  showMore.hidden = true;
  search.disabled = true;
  resultCount.textContent = "Loading UK pubs…";
  statusMessage.textContent = "Opening the UK pub directory…";

  try {
    const data = await fetchPubs();
    state.pubs = normalisePubs(data.csv, data.postcodeCoordinates);
    state.filteredPubs = state.pubs;
    state.visibleCount = PAGE_SIZE;

    status.hidden = true;
    search.disabled = false;
    search.value = initialQuery;
    filterPubs();
    if (state.activeView === "map" || initialView === "map") switchView("map");
  } catch (error) {
    console.error(error);
    status.hidden = true;
    errorPanel.hidden = false;
    resultCount.textContent = "Unable to load pubs";
  }
}

search.addEventListener("input", filterPubs);
listTab.addEventListener("click", () => switchView("list"));
mapTab.addEventListener("click", () => switchView("map"));
[listTab, mapTab].forEach((tab) => {
  tab.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const nextView = state.activeView === "list" ? "map" : "list";
    switchView(nextView);
    (nextView === "map" ? mapTab : listTab).focus();
  });
});
showMore.addEventListener("click", () => {
  state.visibleCount += PAGE_SIZE;
  render();
});
retry.addEventListener("click", loadPubs);
window.addEventListener("hashchange", () => {
  if (["#map", "#map-tab"].includes(window.location.hash)) switchView("map");
});

loadPubs();
