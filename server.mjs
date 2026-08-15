import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { randomBytes, randomUUID, scrypt } from "node:crypto";
import { extname, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  isScraperInstalled,
  readCachedGooglePlace,
  scrapeAndCacheGooglePlace,
} from "./scripts/google-maps-scraper.mjs";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)));
const PORT = Number(process.env.PORT) || 8000;
const GOOGLE_PLACES_API_KEY = process.env.GOOGLE_PLACES_API_KEY ?? "";
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const ENABLE_GOOGLE_MAPS_SCRAPER =
  process.env.ENABLE_GOOGLE_MAPS_SCRAPER !== "0" && isScraperInstalled();
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};
const issuedGooglePhotos = new Set();
const googleUsage = { day: "", total: 0, byAddress: new Map() };
const scraperUsage = { day: "", total: 0, byAddress: new Map() };
const scraperJobs = new Map();
let scraperQueue = Promise.resolve();
const accountUsage = new Map();
const scryptAsync = promisify(scrypt);
let databasePromise = null;

async function database() {
  if (!DATABASE_URL) return null;
  if (!databasePromise) {
    databasePromise = (async () => {
      const { neon } = await import("@neondatabase/serverless");
      const sql = neon(DATABASE_URL);
      await sql`
        CREATE TABLE IF NOT EXISTS accounts (
          id UUID PRIMARY KEY,
          username TEXT NOT NULL,
          username_normalized TEXT NOT NULL,
          email TEXT NOT NULL,
          email_normalized TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await sql`
        CREATE UNIQUE INDEX IF NOT EXISTS accounts_username_normalized_unique
        ON accounts (username_normalized)
      `;
      await sql`
        CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_normalized_unique
        ON accounts (email_normalized)
      `;
      return sql;
    })().catch((error) => {
      databasePromise = null;
      throw error;
    });
  }
  return databasePromise;
}

function allowAccountCreation(request) {
  const now = Date.now();
  const address = request.socket.remoteAddress ?? "unknown";
  const recent = (accountUsage.get(address) ?? []).filter((time) => now - time < 60 * 60 * 1_000);
  if (recent.length >= 20) return false;
  recent.push(now);
  accountUsage.set(address, recent);
  return true;
}

function normalizedIdentity(value) {
  return value.trim().normalize("NFKC").toLocaleLowerCase("en-GB");
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, 64, { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt-v1$16384$8$1$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

async function readJsonBody(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
    const error = new Error("Content-Type must be application/json.");
    error.status = 415;
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_048_576) {
      const error = new Error("Request body is too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must contain valid JSON.");
    error.status = 400;
    throw error;
  }
}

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

const [pubCsv, postcodeCoordinates] = await Promise.all([
  readFile(resolve(ROOT, "data/open_pubs.csv"), "utf8"),
  readFile(resolve(ROOT, "data/postcode_coordinates.json"), "utf8").then(JSON.parse),
]);
const PUBS_BY_ID = new Map(
  parseCsv(pubCsv).map((row) => {
    const postcode = row[3]?.trim();
    const suppliedLatitude = Number(row[6]);
    const suppliedLongitude = Number(row[7]);
    const fallback = postcodeCoordinates[postcodeKey(postcode)];
    const latitude = Number.isFinite(suppliedLatitude) ? suppliedLatitude : Number(fallback?.[0]);
    const longitude = Number.isFinite(suppliedLongitude) ? suppliedLongitude : Number(fallback?.[1]);
    return [
      row[0],
      {
        name: row[1]?.trim(),
        postcode,
        address: [row[2]?.trim(), postcode].filter(Boolean).join(", "),
        latitude,
        longitude,
      },
    ];
  }),
);

function allowScraperRequest(request) {
  const day = new Date().toISOString().slice(0, 10);
  if (scraperUsage.day !== day) {
    scraperUsage.day = day;
    scraperUsage.total = 0;
    scraperUsage.byAddress.clear();
  }
  const address = request.socket.remoteAddress ?? "unknown";
  const addressCount = scraperUsage.byAddress.get(address) ?? 0;
  if (scraperUsage.total >= 250 || addressCount >= 50) return false;
  scraperUsage.total += 1;
  scraperUsage.byAddress.set(address, addressCount + 1);
  return true;
}

function enqueueScrape(id, pub) {
  if (scraperJobs.has(id)) return scraperJobs.get(id);
  const job = scraperQueue
    .catch(() => undefined)
    .then(() => scrapeAndCacheGooglePlace({ id, ...pub }))
    .finally(() => scraperJobs.delete(id));
  scraperJobs.set(id, job);
  scraperQueue = job;
  return job;
}

function allowGoogleRequest(request) {
  const day = new Date().toISOString().slice(0, 10);
  if (googleUsage.day !== day) {
    googleUsage.day = day;
    googleUsage.total = 0;
    googleUsage.byAddress.clear();
  }
  const address = request.socket.remoteAddress ?? "unknown";
  const addressCount = googleUsage.byAddress.get(address) ?? 0;
  if (googleUsage.total >= 5_000 || addressCount >= 500) return false;
  googleUsage.total += 1;
  googleUsage.byAddress.set(address, addressCount + 1);
  return true;
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}

async function createAccount(request, response) {
  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "POST", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (!DATABASE_URL) {
    sendJson(response, 503, { error: "Account creation is not configured yet." });
    return;
  }
  if (!allowAccountCreation(request)) {
    sendJson(response, 429, { error: "Too many account creation attempts. Try again later." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message });
    return;
  }

  if (typeof body?.username !== "string" || typeof body?.email !== "string" ||
      typeof body?.password !== "string") {
    sendJson(response, 400, { error: "Username, email and password must be text values." });
    return;
  }

  const username = body.username.trim();
  const email = body.email.trim();
  if (!username || !email) {
    sendJson(response, 400, { error: "Enter a username and email. The password may be any value." });
    return;
  }

  const usernameNormalized = normalizedIdentity(username);
  const emailNormalized = normalizedIdentity(email);
  const sql = await database();
  const conflicts = await sql`
    SELECT username_normalized, email_normalized
    FROM accounts
    WHERE username_normalized = ${usernameNormalized}
       OR email_normalized = ${emailNormalized}
  `;
  const usernameTaken = conflicts.some((account) => account.username_normalized === usernameNormalized);
  const emailTaken = conflicts.some((account) => account.email_normalized === emailNormalized);
  if (usernameTaken || emailTaken) {
    const fields = [usernameTaken && "username", emailTaken && "email"].filter(Boolean).join(" and ");
    sendJson(response, 409, { error: `That ${fields} is already in use.` });
    return;
  }

  const id = randomUUID();
  const passwordHash = await hashPassword(body.password);
  try {
    const [account] = await sql`
      INSERT INTO accounts (
        id, username, username_normalized, email, email_normalized, password_hash
      ) VALUES (
        ${id}, ${username}, ${usernameNormalized}, ${email}, ${emailNormalized}, ${passwordHash}
      )
      RETURNING id, username, email, created_at
    `;
    sendJson(response, 201, { account });
  } catch (error) {
    if (error?.code === "23505" || /duplicate key|unique constraint/i.test(error?.message ?? "")) {
      sendJson(response, 409, { error: "That username or email is already in use." });
      return;
    }
    throw error;
  }
}

async function scrapedGooglePlace(request, requestUrl, response) {
  const id = requestUrl.searchParams.get("id") ?? "";
  const pub = PUBS_BY_ID.get(id);
  if (!pub) {
    sendJson(response, 404, { error: "Unknown pub ID." });
    return;
  }

  const cached = await readCachedGooglePlace(id);
  if (cached) {
    sendJson(response, 200, cached);
    return;
  }
  if (!ENABLE_GOOGLE_MAPS_SCRAPER) {
    response.writeHead(204, { "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (!allowScraperRequest(request)) {
    sendJson(response, 429, { error: "Google Maps enrichment limit reached." });
    return;
  }

  try {
    sendJson(response, 200, await enqueueScrape(id, pub));
  } catch (error) {
    console.error(`Google Maps scraper failed for ${id}`, error);
    const stale = await readCachedGooglePlace(id, { allowStale: true });
    if (stale) {
      sendJson(response, 200, { ...stale, stale: true });
      return;
    }
    sendJson(response, 502, { error: "Google Maps enrichment was unavailable." });
  }
}

async function googlePlace(request, requestUrl, response) {
  if (!GOOGLE_PLACES_API_KEY) {
    response.writeHead(204, { "Cache-Control": "no-store" });
    response.end();
    return;
  }

  if (!allowGoogleRequest(request)) {
    sendJson(response, 429, { error: "Google Places request limit reached." });
    return;
  }
  const pub = PUBS_BY_ID.get(requestUrl.searchParams.get("id"));
  if (!pub || !Number.isFinite(pub.latitude) || !Number.isFinite(pub.longitude)) {
    sendJson(response, 404, { error: "Unknown pub ID." });
    return;
  }
  const { name, address, latitude, longitude } = pub;

  const fields = [
    "places.id",
    "places.displayName",
    "places.formattedAddress",
    "places.location",
    "places.primaryType",
    "places.primaryTypeDisplayName",
    "places.businessStatus",
    "places.googleMapsUri",
    "places.websiteUri",
    "places.internationalPhoneNumber",
    "places.nationalPhoneNumber",
    "places.regularOpeningHours",
    "places.currentOpeningHours",
    "places.editorialSummary",
    "places.photos",
    "places.rating",
    "places.userRatingCount",
    "places.priceLevel",
    "places.servesBreakfast",
    "places.servesLunch",
    "places.servesDinner",
    "places.servesBeer",
    "places.servesWine",
    "places.takeout",
    "places.delivery",
    "places.dineIn",
    "places.outdoorSeating",
    "places.goodForGroups",
    "places.allowsDogs",
    "places.accessibilityOptions",
    "places.reservable",
  ].join(",");

  const googleResponse = await fetch("https://places.googleapis.com/v1/places:searchText", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": GOOGLE_PLACES_API_KEY,
      "X-Goog-FieldMask": fields,
    },
    body: JSON.stringify({
      textQuery: `${name}, ${address}`,
      pageSize: 1,
      languageCode: "en",
      regionCode: "GB",
      locationBias: {
        circle: {
          center: { latitude, longitude },
          radius: 500,
        },
      },
    }),
  });

  if (!googleResponse.ok) {
    const detail = await googleResponse.text();
    console.error("Google Places error", googleResponse.status, detail.slice(0, 500));
    sendJson(response, 502, { error: "Google Places could not complete the search." });
    return;
  }

  const data = await googleResponse.json();
  const place = data.places?.[0];
  if (!place) {
    response.writeHead(204, { "Cache-Control": "no-store" });
    response.end();
    return;
  }

  for (const photo of place.photos ?? []) {
    if (photo.name) issuedGooglePhotos.add(photo.name);
  }

  sendJson(response, 200, place);
}

async function googlePhoto(request, requestUrl, response) {
  if (!GOOGLE_PLACES_API_KEY) {
    response.writeHead(404);
    response.end();
    return;
  }
  if (!allowGoogleRequest(request)) {
    sendJson(response, 429, { error: "Google Places request limit reached." });
    return;
  }

  const name = requestUrl.searchParams.get("name") ?? "";
  if (!/^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/.test(name) || !issuedGooglePhotos.has(name)) {
    sendJson(response, 400, { error: "Invalid Google Places photo name." });
    return;
  }

  const url = new URL(`https://places.googleapis.com/v1/${name}/media`);
  url.searchParams.set("maxWidthPx", "1400");
  const googleResponse = await fetch(url, {
    headers: { "X-Goog-Api-Key": GOOGLE_PLACES_API_KEY },
    redirect: "manual",
  });
  const location = googleResponse.headers.get("location");

  if (location) {
    response.writeHead(302, { Location: location, "Cache-Control": "no-store" });
    response.end();
    return;
  }

  if (!googleResponse.ok) {
    response.writeHead(googleResponse.status);
    response.end();
    return;
  }

  const bytes = Buffer.from(await googleResponse.arrayBuffer());
  response.writeHead(200, {
    "Content-Type": googleResponse.headers.get("content-type") ?? "image/jpeg",
    "Cache-Control": "no-store",
  });
  response.end(bytes);
}

async function serveStatic(requestUrl, response) {
  const pathname = decodeURIComponent(requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname);
  const filePath = resolve(ROOT, `.${pathname}`);
  if (filePath !== ROOT && !filePath.startsWith(`${ROOT}${sep}`)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("Not a file");
    response.writeHead(200, {
      "Content-Type": MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
      "Content-Length": info.size,
    });
    createReadStream(filePath).pipe(response);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
}

const server = createServer(async (request, response) => {
  const requestUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  try {
    if (requestUrl.pathname === "/api/accounts") {
      await createAccount(request, response);
      return;
    }
    if (requestUrl.pathname === "/api/google-place") {
      await googlePlace(request, requestUrl, response);
      return;
    }
    if (requestUrl.pathname === "/api/scraped-google-place") {
      await scrapedGooglePlace(request, requestUrl, response);
      return;
    }
    if (requestUrl.pathname === "/api/google-photo") {
      await googlePhoto(request, requestUrl, response);
      return;
    }
    await serveStatic(requestUrl, response);
  } catch (error) {
    console.error(error);
    sendJson(response, 500, { error: "The server could not complete this request." });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`UK Pub List is running at http://127.0.0.1:${PORT}`);
  if (!GOOGLE_PLACES_API_KEY) {
    console.log("Google Places enrichment is disabled (GOOGLE_PLACES_API_KEY is not set).");
  }
  console.log(
    DATABASE_URL
      ? "Neon account storage is configured."
      : "Account creation is disabled (DATABASE_URL is not set).",
  );
  console.log(
    ENABLE_GOOGLE_MAPS_SCRAPER
      ? "gosom/google-maps-scraper enrichment is enabled (telemetry disabled; 30-day URL cache)."
      : "gosom/google-maps-scraper enrichment is disabled (executable not found or explicitly disabled).",
  );
});
