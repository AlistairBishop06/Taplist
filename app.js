const PAGE_SIZE = 500;

const state = {
  pubs: [],
  filteredPubs: [],
  visibleCount: PAGE_SIZE,
};

const list = document.querySelector("#pub-list");
const search = document.querySelector("#search");
const resultCount = document.querySelector("#result-count");
const status = document.querySelector("#status");
const statusMessage = document.querySelector("#status-message");
const errorPanel = document.querySelector("#error");
const showMore = document.querySelector("#show-more");
const retry = document.querySelector("#retry");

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

function normalisePubs(csv) {
  return parseCsv(csv)
    .map((row) => {
      const address = row[2]?.trim();
      const postcode = row[3]?.trim();
      const localAuthority = row[8]?.trim();

      return {
        id: row[0],
        name: row[1]?.trim(),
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
  const response = await fetch("data/open_pubs.csv");
  if (!response.ok) throw new Error(`The pub list returned ${response.status}`);
  return response.text();
}

function createRow(pub) {
  const item = document.createElement("li");
  item.className = "pub-row";

  const name = document.createElement("span");
  name.className = "pub-name";
  name.textContent = pub.name;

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
    total === state.pubs.length
      ? `${total.toLocaleString("en-GB")} pubs · showing ${shown.toLocaleString("en-GB")}`
      : `${total.toLocaleString("en-GB")} matches · showing ${shown.toLocaleString("en-GB")}`;

  showMore.hidden = shown >= total;
  if (!showMore.hidden) {
    showMore.textContent = `Show more pubs (${(total - shown).toLocaleString("en-GB")} remaining)`;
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
  render();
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
    state.pubs = normalisePubs(data);
    state.filteredPubs = state.pubs;
    state.visibleCount = PAGE_SIZE;

    status.hidden = true;
    search.disabled = false;
    render();
  } catch (error) {
    console.error(error);
    status.hidden = true;
    errorPanel.hidden = false;
    resultCount.textContent = "Unable to load pubs";
  }
}

search.addEventListener("input", filterPubs);
showMore.addEventListener("click", () => {
  state.visibleCount += PAGE_SIZE;
  render();
});
retry.addEventListener("click", loadPubs);

loadPubs();
