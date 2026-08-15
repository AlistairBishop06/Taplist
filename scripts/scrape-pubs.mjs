import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readCachedGooglePlace, scrapeAndCacheGooglePlace } from "./google-maps-scraper.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function parseCsv(csv) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let index = 0; index < csv.length; index += 1) {
    const character = csv[index];
    if (character === '"') {
      if (inQuotes && csv[index + 1] === '"') { field += '"'; index += 1; }
      else inQuotes = !inQuotes;
    } else if (character === "," && !inQuotes) { row.push(field); field = ""; }
    else if ((character === "\n" || character === "\r") && !inQuotes) {
      if (character === "\r" && csv[index + 1] === "\n") index += 1;
      row.push(field); if (row.some(Boolean)) rows.push(row); row = []; field = "";
    } else field += character;
  }
  return rows;
}

const argumentsList = process.argv.slice(2);
const optionValue = (name, fallback = "") => {
  const index = argumentsList.indexOf(name);
  return index >= 0 ? argumentsList[index + 1] : fallback;
};
const requestedIds = new Set(optionValue("--ids").split(",").map((id) => id.trim()).filter(Boolean));
const limit = Math.max(1, Number(optionValue("--limit", requestedIds.size ? requestedIds.size : "10")) || 10);
const refresh = argumentsList.includes("--refresh");
const rows = parseCsv(await readFile(resolve(ROOT, "data/open_pubs.csv"), "utf8"));
const pubs = rows
  .filter((row) => !requestedIds.size || requestedIds.has(row[0]))
  .slice(0, limit)
  .map((row) => ({
    id: row[0],
    name: row[1]?.trim(),
    postcode: row[3]?.trim(),
    address: [row[2]?.trim(), row[3]?.trim()].filter(Boolean).join(", "),
    latitude: Number(row[6]),
    longitude: Number(row[7]),
  }));

console.log(`Enriching ${pubs.length} pub${pubs.length === 1 ? "" : "s"} sequentially.`);
for (const [index, pub] of pubs.entries()) {
  if (!refresh && await readCachedGooglePlace(pub.id, { allowStale: true })) {
    console.log(`[${index + 1}/${pubs.length}] ${pub.name}: cached`);
    continue;
  }
  try {
    const place = await scrapeAndCacheGooglePlace(pub);
    console.log(`[${index + 1}/${pubs.length}] ${pub.name}: ${place.title}`);
  } catch (error) {
    console.error(`[${index + 1}/${pubs.length}] ${pub.name}: ${error.message}`);
  }
}
