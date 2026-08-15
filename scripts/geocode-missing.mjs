import { readFile, writeFile } from "node:fs/promises";

const SOURCE_PATH = new URL("../data/open_pubs.csv", import.meta.url);
const OUTPUT_PATH = new URL("../data/postcode_coordinates.json", import.meta.url);
const BATCH_SIZE = 100;
const CONCURRENCY = 4;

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

function postcodeKey(postcode) {
  return postcode.trim().toUpperCase().replace(/\s+/g, "");
}

async function fetchBatch(postcodes, attempt = 1) {
  try {
    const response = await fetch(
      "https://api.postcodes.io/postcodes?filter=postcode,longitude,latitude",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ postcodes }),
      },
    );

    if (!response.ok) throw new Error(`Postcodes.io returned ${response.status}`);
    return response.json();
  } catch (error) {
    if (attempt >= 3) throw error;
    await new Promise((resolve) => setTimeout(resolve, attempt * 750));
    return fetchBatch(postcodes, attempt + 1);
  }
}

const csv = await readFile(SOURCE_PATH, "utf8");
const rows = parseCsv(csv);
const missingPostcodes = [
  ...new Set(
    rows
      .filter((row) => !Number.isFinite(Number(row[6])) || !Number.isFinite(Number(row[7])))
      .map((row) => row[3]?.trim())
      .filter(Boolean),
  ),
];
const batches = [];

for (let index = 0; index < missingPostcodes.length; index += BATCH_SIZE) {
  batches.push(missingPostcodes.slice(index, index + BATCH_SIZE));
}

const coordinates = {};
const unmatched = new Set();
let nextBatch = 0;

async function worker() {
  while (nextBatch < batches.length) {
    const batchIndex = nextBatch;
    nextBatch += 1;
    const data = await fetchBatch(batches[batchIndex]);

    for (const match of data.result ?? []) {
      if (!match.result) {
        unmatched.add(match.query);
        continue;
      }
      coordinates[postcodeKey(match.query)] = [
        match.result.latitude,
        match.result.longitude,
      ];
    }

    console.log(`Geocoded batch ${batchIndex + 1} of ${batches.length}`);
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));

for (const postcode of unmatched) {
  const key = postcodeKey(postcode);
  let response = await fetch(
    `https://api.postcodes.io/terminated_postcodes/${encodeURIComponent(key)}`,
  );

  if (response.ok) {
    const data = await response.json();
    if (Number.isFinite(data.result?.latitude) && Number.isFinite(data.result?.longitude)) {
      coordinates[key] = [data.result.latitude, data.result.longitude];
      continue;
    }
  }

  const outcode = key.slice(0, -3);
  response = await fetch(`https://api.postcodes.io/outcodes/${encodeURIComponent(outcode)}`);
  if (!response.ok) continue;
  const data = await response.json();
  if (Number.isFinite(data.result?.latitude) && Number.isFinite(data.result?.longitude)) {
    coordinates[key] = [data.result.latitude, data.result.longitude];
  }
}

await writeFile(OUTPUT_PATH, JSON.stringify(coordinates), "utf8");
console.log(`Saved ${Object.keys(coordinates).length} postcode locations.`);
