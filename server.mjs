import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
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
const IS_VERCEL = Boolean(process.env.VERCEL);
const PASSWORD_MIN_LENGTH = 8;
const REVIEW_MAX_LENGTH = 1_000;
const LIST_NAME_MAX_LENGTH = 80;
const LIST_DESCRIPTION_MAX_LENGTH = 300;
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const ENABLE_GOOGLE_MAPS_SCRAPER =
  !IS_VERCEL && process.env.ENABLE_GOOGLE_MAPS_SCRAPER !== "0" && isScraperInstalled();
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
const loginUsage = new Map();
const reviewUsage = new Map();
const listUsage = new Map();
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
      await sql`
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS sessions_account_id_index
        ON sessions (account_id)
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS pub_reviews (
          id UUID PRIMARY KEY,
          account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          pub_id TEXT NOT NULL,
          rating NUMERIC(2, 1) NOT NULL CHECK (
            rating >= 1 AND rating <= 5 AND rating * 2 = TRUNC(rating * 2)
          ),
          review_text TEXT NOT NULL CHECK (
            CHAR_LENGTH(review_text) > 0 AND CHAR_LENGTH(review_text) <= 1000
          ),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (account_id, pub_id)
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS pub_reviews_pub_id_index
        ON pub_reviews (pub_id, updated_at DESC)
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS pub_lists (
          id UUID PRIMARY KEY,
          account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          name TEXT NOT NULL CHECK (CHAR_LENGTH(name) > 0 AND CHAR_LENGTH(name) <= 80),
          description TEXT NOT NULL DEFAULT '' CHECK (CHAR_LENGTH(description) <= 300),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS pub_lists_account_id_index
        ON pub_lists (account_id, updated_at DESC)
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS pub_list_items (
          list_id UUID NOT NULL REFERENCES pub_lists(id) ON DELETE CASCADE,
          pub_id TEXT NOT NULL,
          position INTEGER NOT NULL DEFAULT 0,
          added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (list_id, pub_id)
        )
      `;
      await sql`
        CREATE INDEX IF NOT EXISTS pub_list_items_list_position_index
        ON pub_list_items (list_id, position, added_at)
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

function allowTimedAction(store, request, maximum) {
  const now = Date.now();
  const address = request.socket.remoteAddress ?? "unknown";
  const recent = (store.get(address) ?? []).filter((time) => now - time < 60 * 60 * 1_000);
  if (recent.length >= maximum) return false;
  recent.push(now);
  store.set(address, recent);
  return true;
}

function normalizedIdentity(value) {
  return value.trim().normalize("NFKC").toLocaleLowerCase("en-GB");
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scryptAsync(password, salt, 64, { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt-v1$16384$8$1$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

async function verifyPassword(password, storedHash) {
  const [version, cost, blockSize, parallelization, saltValue, hashValue] =
    String(storedHash).split("$");
  if (version !== "scrypt-v1" || !saltValue || !hashValue) return false;
  const expected = Buffer.from(hashValue, "base64url");
  const actual = await scryptAsync(password, Buffer.from(saltValue, "base64url"), expected.length, {
    N: Number(cost),
    r: Number(blockSize),
    p: Number(parallelization),
    maxmem: 64 * 1024 * 1024,
  });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function cookieValue(request, name) {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return "";
}

function sessionHash(token) {
  return createHash("sha256").update(token).digest("hex");
}

function sessionCookie(request, token, maxAge = SESSION_MAX_AGE_SECONDS) {
  const forwardedProtocol = request.headers["x-forwarded-proto"]?.split(",")[0]?.trim();
  const secure = forwardedProtocol === "https" || request.socket.encrypted;
  return [
    `pub_session=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    secure && "Secure",
  ].filter(Boolean).join("; ");
}

async function createSession(sql, request, accountId) {
  const token = randomBytes(32).toString("base64url");
  const tokenHash = sessionHash(token);
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1_000).toISOString();
  await sql`DELETE FROM sessions WHERE expires_at < NOW()`;
  await sql`
    INSERT INTO sessions (token_hash, account_id, expires_at)
    VALUES (${tokenHash}, ${accountId}, ${expiresAt})
  `;
  return sessionCookie(request, token);
}

async function signedInAccount(request) {
  if (!DATABASE_URL) return null;
  const token = cookieValue(request, "pub_session");
  if (!token) return null;
  const sql = await database();
  const [account] = await sql`
    SELECT accounts.id, accounts.username, accounts.email, accounts.created_at
    FROM sessions
    JOIN accounts ON accounts.id = sessions.account_id
    WHERE sessions.token_hash = ${sessionHash(token)}
      AND sessions.expires_at > NOW()
    LIMIT 1
  `;
  return account ?? null;
}

function publicReview(row) {
  return {
    id: row.id,
    pubId: row.pub_id,
    username: row.username,
    rating: Number(row.rating),
    text: row.review_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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

function publicPub(pubId) {
  const pub = PUBS_BY_ID.get(pubId);
  if (!pub) return null;
  return {
    id: pubId,
    name: pub.name,
    address: pub.address,
    postcode: pub.postcode,
    latitude: pub.latitude,
    longitude: pub.longitude,
  };
}

function distanceInKilometres(firstLatitude, firstLongitude, secondLatitude, secondLongitude) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const latitudeDelta = radians(secondLatitude - firstLatitude);
  const longitudeDelta = radians(secondLongitude - firstLongitude);
  const calculation =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(firstLatitude)) * Math.cos(radians(secondLatitude)) *
    Math.sin(longitudeDelta / 2) ** 2;
  return 6_371 * 2 * Math.atan2(Math.sqrt(calculation), Math.sqrt(1 - calculation));
}

function publicList(row, extra = {}) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    username: row.username,
    itemCount: Number(row.item_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...extra,
  };
}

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

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

async function healthCheck(request, response) {
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (!DATABASE_URL) {
    sendJson(response, 503, {
      ok: false,
      database: { configured: false, connected: false },
    });
    return;
  }

  try {
    const sql = await database();
    await sql`SELECT 1 AS connected`;
    sendJson(response, 200, {
      ok: true,
      database: { configured: true, connected: true },
      runtime: IS_VERCEL ? "vercel" : "node",
    });
  } catch (error) {
    console.error("Database health check failed", error);
    sendJson(response, 503, {
      ok: false,
      database: { configured: true, connected: false },
    });
  }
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
    sendJson(response, 400, { error: "Enter a username and email." });
    return;
  }
  if ([...body.password].length < PASSWORD_MIN_LENGTH) {
    sendJson(response, 400, { error: `Password must contain at least ${PASSWORD_MIN_LENGTH} characters.` });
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
    const cookie = await createSession(sql, request, account.id);
    sendJson(response, 201, { account }, { "Set-Cookie": cookie });
  } catch (error) {
    if (error?.code === "23505" || /duplicate key|unique constraint/i.test(error?.message ?? "")) {
      sendJson(response, 409, { error: "That username or email is already in use." });
      return;
    }
    throw error;
  }
}

async function logIn(request, response) {
  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "POST", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (!DATABASE_URL) {
    sendJson(response, 503, { error: "Login is not configured yet." });
    return;
  }
  if (!allowTimedAction(loginUsage, request, 30)) {
    sendJson(response, 429, { error: "Too many login attempts. Try again later." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message });
    return;
  }
  if (typeof body?.identity !== "string" || typeof body?.password !== "string") {
    sendJson(response, 400, { error: "Username or email and password must be text values." });
    return;
  }

  const identity = normalizedIdentity(body.identity);
  const sql = await database();
  const [account] = await sql`
    SELECT id, username, email, password_hash, created_at
    FROM accounts
    WHERE username_normalized = ${identity} OR email_normalized = ${identity}
    LIMIT 1
  `;
  const passwordMatches = account && await verifyPassword(body.password, account.password_hash);
  if (!passwordMatches) {
    sendJson(response, 401, { error: "The username/email or password is incorrect." });
    return;
  }

  const cookie = await createSession(sql, request, account.id);
  sendJson(response, 200, {
    account: {
      id: account.id,
      username: account.username,
      email: account.email,
      created_at: account.created_at,
    },
  }, { "Set-Cookie": cookie });
}

async function logOut(request, response) {
  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "POST", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  const token = cookieValue(request, "pub_session");
  if (DATABASE_URL && token) {
    const sql = await database();
    await sql`DELETE FROM sessions WHERE token_hash = ${sessionHash(token)}`;
  }
  sendJson(response, 200, { signedOut: true }, {
    "Set-Cookie": sessionCookie(request, "", 0),
  });
}

async function accountProfile(request, response) {
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (!DATABASE_URL) {
    sendJson(response, 200, { configured: false, account: null, reviews: [] });
    return;
  }
  const account = await signedInAccount(request);
  if (!account) {
    sendJson(response, 200, { configured: true, account: null, reviews: [] });
    return;
  }
  const sql = await database();
  const rows = await sql`
    SELECT id, pub_id, rating, review_text, created_at, updated_at
    FROM pub_reviews
    WHERE account_id = ${account.id}
    ORDER BY updated_at DESC
  `;
  const reviews = rows.map((row) => {
    const pub = PUBS_BY_ID.get(row.pub_id);
    return {
      id: row.id,
      pubId: row.pub_id,
      pubName: pub?.name || "Unknown pub",
      pubLocation: pub?.address || "",
      rating: Number(row.rating),
      text: row.review_text,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
  sendJson(response, 200, { configured: true, account, reviews });
}

async function pubReviews(request, requestUrl, response) {
  if (request.method === "GET") {
    const pubId = requestUrl.searchParams.get("pubId") ?? "";
    if (!PUBS_BY_ID.has(pubId)) {
      sendJson(response, 404, { error: "Unknown pub ID." });
      return;
    }
    if (!DATABASE_URL) {
      sendJson(response, 200, { configured: false, reviews: [] });
      return;
    }
    const sql = await database();
    const viewer = await signedInAccount(request);
    const rows = await sql`
      SELECT pub_reviews.id, pub_reviews.pub_id, pub_reviews.rating,
             pub_reviews.review_text, pub_reviews.created_at,
             pub_reviews.updated_at, pub_reviews.account_id, accounts.username
      FROM pub_reviews
      JOIN accounts ON accounts.id = pub_reviews.account_id
      WHERE pub_reviews.pub_id = ${pubId}
      ORDER BY pub_reviews.updated_at DESC
      LIMIT 100
    `;
    sendJson(response, 200, {
      configured: true,
      reviews: rows.map((row) => ({
        ...publicReview(row),
        isOwn: viewer?.id === row.account_id,
      })),
    });
    return;
  }

  if (request.method === "DELETE") {
    if (!DATABASE_URL) {
      sendJson(response, 503, { error: "Reviews are not configured yet." });
      return;
    }
    if (!allowTimedAction(reviewUsage, request, 60)) {
      sendJson(response, 429, { error: "Too many review changes. Try again later." });
      return;
    }
    const account = await signedInAccount(request);
    if (!account) {
      sendJson(response, 401, { error: "Log in to delete a review." });
      return;
    }
    const pubId = requestUrl.searchParams.get("pubId") ?? "";
    if (!PUBS_BY_ID.has(pubId)) {
      sendJson(response, 404, { error: "Unknown pub ID." });
      return;
    }
    const sql = await database();
    const deleted = await sql`
      DELETE FROM pub_reviews
      WHERE account_id = ${account.id} AND pub_id = ${pubId}
      RETURNING id
    `;
    if (!deleted.length) {
      sendJson(response, 404, { error: "You do not have a review for this pub." });
      return;
    }
    sendJson(response, 200, { deleted: true });
    return;
  }

  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "GET, POST, DELETE", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (!DATABASE_URL) {
    sendJson(response, 503, { error: "Reviews are not configured yet." });
    return;
  }
  if (!allowTimedAction(reviewUsage, request, 60)) {
    sendJson(response, 429, { error: "Too many review submissions. Try again later." });
    return;
  }
  const account = await signedInAccount(request);
  if (!account) {
    sendJson(response, 401, { error: "Log in to leave a review." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message });
    return;
  }
  const pubId = typeof body?.pubId === "string" ? body.pubId : "";
  const rating = Number(body?.rating);
  const reviewText = typeof body?.text === "string" ? body.text.trim() : "";
  if (!PUBS_BY_ID.has(pubId)) {
    sendJson(response, 404, { error: "Unknown pub ID." });
    return;
  }
  if (!Number.isFinite(rating) || rating < 1 || rating > 5 || !Number.isInteger(rating * 2)) {
    sendJson(response, 400, { error: "Choose a rating from 1 to 5 stars in half-star steps." });
    return;
  }
  if (!reviewText || [...reviewText].length > REVIEW_MAX_LENGTH) {
    sendJson(response, 400, { error: `Review text must contain 1–${REVIEW_MAX_LENGTH} characters.` });
    return;
  }

  const sql = await database();
  const [row] = await sql`
    INSERT INTO pub_reviews (id, account_id, pub_id, rating, review_text)
    VALUES (${randomUUID()}, ${account.id}, ${pubId}, ${rating}, ${reviewText})
    ON CONFLICT (account_id, pub_id) DO UPDATE SET
      rating = EXCLUDED.rating,
      review_text = EXCLUDED.review_text,
      updated_at = NOW()
    RETURNING id, pub_id, rating, review_text, created_at, updated_at
  `;
  sendJson(response, 200, {
    review: publicReview({ ...row, username: account.username }),
  });
}

async function reviewDiscovery(request, requestUrl, response) {
  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (!DATABASE_URL) {
    sendJson(response, 200, { configured: false, weekly: [], allTime: [], nearby: [], recent: [] });
    return;
  }

  const sql = await database();
  const [weeklyRows, allTimeRows, recentRows] = await Promise.all([
    sql`
      SELECT pub_id, COUNT(*)::INTEGER AS review_count,
             AVG(rating)::NUMERIC(3, 2) AS average_rating,
             MAX(updated_at) AS last_review_at
      FROM pub_reviews
      WHERE updated_at >= NOW() - INTERVAL '7 days'
      GROUP BY pub_id
      ORDER BY review_count DESC, average_rating DESC, last_review_at DESC
      LIMIT 20
    `,
    sql`
      SELECT pub_id, COUNT(*)::INTEGER AS review_count,
             AVG(rating)::NUMERIC(3, 2) AS average_rating,
             MAX(updated_at) AS last_review_at
      FROM pub_reviews
      GROUP BY pub_id
      ORDER BY average_rating DESC, review_count DESC, last_review_at DESC
      LIMIT 500
    `,
    sql`
      SELECT pub_reviews.id, pub_reviews.pub_id, pub_reviews.rating,
             pub_reviews.review_text, pub_reviews.created_at,
             pub_reviews.updated_at, accounts.username
      FROM pub_reviews
      JOIN accounts ON accounts.id = pub_reviews.account_id
      ORDER BY pub_reviews.updated_at DESC
      LIMIT 20
    `,
  ]);

  const aggregate = (row) => {
    const pub = publicPub(row.pub_id);
    if (!pub) return null;
    return {
      ...pub,
      reviewCount: Number(row.review_count),
      averageRating: Number(row.average_rating),
      lastReviewAt: row.last_review_at,
    };
  };
  const allAggregates = allTimeRows.map(aggregate).filter(Boolean);
  const latitude = Number(requestUrl.searchParams.get("lat"));
  const longitude = Number(requestUrl.searchParams.get("lon"));
  const hasLocation = Number.isFinite(latitude) && Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
  const nearby = hasLocation
    ? allAggregates
        .filter((pub) => Number.isFinite(pub.latitude) && Number.isFinite(pub.longitude))
        .map((pub) => ({
          ...pub,
          distanceKm: distanceInKilometres(latitude, longitude, pub.latitude, pub.longitude),
        }))
        .filter((pub) => pub.distanceKm <= 80)
        .sort((first, second) =>
          second.averageRating - first.averageRating ||
          second.reviewCount - first.reviewCount ||
          first.distanceKm - second.distanceKm)
        .slice(0, 12)
    : [];

  sendJson(response, 200, {
    configured: true,
    weekly: weeklyRows.map(aggregate).filter(Boolean).slice(0, 12),
    allTime: allAggregates.slice(0, 12),
    nearby,
    recent: recentRows.map((row) => ({ ...publicReview(row), pub: publicPub(row.pub_id) })).filter((review) => review.pub),
  });
}

async function pubLists(request, requestUrl, response) {
  if (!DATABASE_URL) {
    sendJson(response, request.method === "GET" ? 200 : 503, {
      configured: false,
      lists: [],
      error: request.method === "GET" ? undefined : "Lists are not configured yet.",
    });
    return;
  }
  const sql = await database();
  const listId = requestUrl.searchParams.get("id") ?? "";
  if (listId && !isUuid(listId)) {
    sendJson(response, 400, { error: "Invalid list ID." });
    return;
  }

  if (request.method === "GET") {
    const viewer = await signedInAccount(request);
    if (requestUrl.searchParams.get("mine") === "1") {
      if (!viewer) {
        sendJson(response, 401, { error: "Log in to see your lists." });
        return;
      }
      const rows = await sql`
        SELECT pub_lists.id, pub_lists.name, pub_lists.description,
               pub_lists.created_at, pub_lists.updated_at, accounts.username,
               COUNT(pub_list_items.pub_id)::INTEGER AS item_count
        FROM pub_lists
        JOIN accounts ON accounts.id = pub_lists.account_id
        LEFT JOIN pub_list_items ON pub_list_items.list_id = pub_lists.id
        WHERE pub_lists.account_id = ${viewer.id}
        GROUP BY pub_lists.id, accounts.username
        ORDER BY pub_lists.updated_at DESC
      `;
      sendJson(response, 200, { configured: true, account: viewer, lists: rows.map((row) => publicList(row, { isOwn: true })) });
      return;
    }

    if (listId) {
      const [row] = await sql`
        SELECT pub_lists.id, pub_lists.account_id, pub_lists.name, pub_lists.description,
               pub_lists.created_at, pub_lists.updated_at, accounts.username,
               COUNT(pub_list_items.pub_id)::INTEGER AS item_count
        FROM pub_lists
        JOIN accounts ON accounts.id = pub_lists.account_id
        LEFT JOIN pub_list_items ON pub_list_items.list_id = pub_lists.id
        WHERE pub_lists.id = ${listId}
        GROUP BY pub_lists.id, accounts.username
        LIMIT 1
      `;
      if (!row) {
        sendJson(response, 404, { error: "That list does not exist." });
        return;
      }
      const itemRows = await sql`
        SELECT pub_id, position, added_at
        FROM pub_list_items
        WHERE list_id = ${listId}
        ORDER BY position, added_at
      `;
      const items = itemRows.map((item) => ({ ...publicPub(item.pub_id), position: item.position, addedAt: item.added_at })).filter((item) => item.id);
      sendJson(response, 200, {
        configured: true,
        list: publicList(row, { isOwn: viewer?.id === row.account_id, items }),
      });
      return;
    }

    const rows = await sql`
      SELECT pub_lists.id, pub_lists.name, pub_lists.description,
             pub_lists.created_at, pub_lists.updated_at, accounts.username,
             COUNT(pub_list_items.pub_id)::INTEGER AS item_count
      FROM pub_lists
      JOIN accounts ON accounts.id = pub_lists.account_id
      LEFT JOIN pub_list_items ON pub_list_items.list_id = pub_lists.id
      GROUP BY pub_lists.id, accounts.username
      ORDER BY item_count DESC, pub_lists.updated_at DESC
      LIMIT 100
    `;
    sendJson(response, 200, { configured: true, lists: rows.map((row) => publicList(row)) });
    return;
  }

  const viewer = await signedInAccount(request);
  if (!viewer) {
    sendJson(response, 401, { error: "Log in to manage pub lists." });
    return;
  }
  if (!allowTimedAction(listUsage, request, 100)) {
    sendJson(response, 429, { error: "Too many list changes. Try again later." });
    return;
  }
  if ((request.method === "PATCH" || request.method === "DELETE") && !isUuid(listId)) {
    sendJson(response, 400, { error: "A valid list ID is required." });
    return;
  }

  if (request.method === "DELETE") {
    const deleted = await sql`
      DELETE FROM pub_lists WHERE id = ${listId} AND account_id = ${viewer.id}
      RETURNING id
    `;
    if (!deleted.length) {
      sendJson(response, 404, { error: "That list was not found or is not yours." });
      return;
    }
    sendJson(response, 200, { deleted: true });
    return;
  }

  if (request.method !== "POST" && request.method !== "PATCH") {
    response.writeHead(405, { Allow: "GET, POST, PATCH, DELETE", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    sendJson(response, error.status || 400, { error: error.message });
    return;
  }
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const description = typeof body?.description === "string" ? body.description.trim() : "";
  if (!name || [...name].length > LIST_NAME_MAX_LENGTH) {
    sendJson(response, 400, { error: `List names must contain 1–${LIST_NAME_MAX_LENGTH} characters.` });
    return;
  }
  if ([...description].length > LIST_DESCRIPTION_MAX_LENGTH) {
    sendJson(response, 400, { error: `List descriptions can contain up to ${LIST_DESCRIPTION_MAX_LENGTH} characters.` });
    return;
  }

  if (request.method === "PATCH") {
    const [row] = await sql`
      UPDATE pub_lists SET name = ${name}, description = ${description}, updated_at = NOW()
      WHERE id = ${listId} AND account_id = ${viewer.id}
      RETURNING id, name, description, created_at, updated_at
    `;
    if (!row) {
      sendJson(response, 404, { error: "That list was not found or is not yours." });
      return;
    }
    sendJson(response, 200, { list: publicList({ ...row, username: viewer.username }) });
    return;
  }

  const [row] = await sql`
    INSERT INTO pub_lists (id, account_id, name, description)
    VALUES (${randomUUID()}, ${viewer.id}, ${name}, ${description})
    RETURNING id, name, description, created_at, updated_at
  `;
  sendJson(response, 201, { list: publicList({ ...row, username: viewer.username }) });
}

async function pubListItems(request, requestUrl, response) {
  if (!DATABASE_URL) {
    sendJson(response, 503, { error: "Lists are not configured yet." });
    return;
  }
  if (request.method !== "POST" && request.method !== "DELETE") {
    response.writeHead(405, { Allow: "POST, DELETE", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  const viewer = await signedInAccount(request);
  if (!viewer) {
    sendJson(response, 401, { error: "Log in to edit pub lists." });
    return;
  }
  const sql = await database();
  let listId = requestUrl.searchParams.get("listId") ?? "";
  let pubId = requestUrl.searchParams.get("pubId") ?? "";
  if (request.method === "POST") {
    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, error.status || 400, { error: error.message });
      return;
    }
    listId = typeof body?.listId === "string" ? body.listId : "";
    pubId = typeof body?.pubId === "string" ? body.pubId : "";
  }
  if (!isUuid(listId)) {
    sendJson(response, 400, { error: "Invalid list ID." });
    return;
  }
  if (!PUBS_BY_ID.has(pubId)) {
    sendJson(response, 404, { error: "Unknown pub ID." });
    return;
  }
  const [ownedList] = await sql`SELECT id FROM pub_lists WHERE id = ${listId} AND account_id = ${viewer.id} LIMIT 1`;
  if (!ownedList) {
    sendJson(response, 404, { error: "That list was not found or is not yours." });
    return;
  }

  if (request.method === "DELETE") {
    const deleted = await sql`DELETE FROM pub_list_items WHERE list_id = ${listId} AND pub_id = ${pubId} RETURNING pub_id`;
    if (!deleted.length) {
      sendJson(response, 404, { error: "That pub is not in this list." });
      return;
    }
    await sql`UPDATE pub_lists SET updated_at = NOW() WHERE id = ${listId}`;
    sendJson(response, 200, { deleted: true });
    return;
  }

  const inserted = await sql`
    INSERT INTO pub_list_items (list_id, pub_id, position)
    SELECT ${listId}, ${pubId}, COALESCE(MAX(position), -1) + 1
    FROM pub_list_items WHERE list_id = ${listId}
    ON CONFLICT (list_id, pub_id) DO NOTHING
    RETURNING pub_id
  `;
  if (!inserted.length) {
    sendJson(response, 409, { error: "That pub is already in this list." });
    return;
  }
  await sql`UPDATE pub_lists SET updated_at = NOW() WHERE id = ${listId}`;
  sendJson(response, 201, { added: true, pub: publicPub(pubId) });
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

export async function handleRequest(request, response) {
  const requestUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  try {
    if (requestUrl.pathname === "/api" || requestUrl.pathname === "/api/health") {
      await healthCheck(request, response);
      return;
    }
    if (requestUrl.pathname === "/api/accounts") {
      await createAccount(request, response);
      return;
    }
    if (requestUrl.pathname === "/api/login") {
      await logIn(request, response);
      return;
    }
    if (requestUrl.pathname === "/api/logout") {
      await logOut(request, response);
      return;
    }
    if (requestUrl.pathname === "/api/me") {
      await accountProfile(request, response);
      return;
    }
    if (requestUrl.pathname === "/api/reviews") {
      await pubReviews(request, requestUrl, response);
      return;
    }
    if (requestUrl.pathname === "/api/review-discovery") {
      await reviewDiscovery(request, requestUrl, response);
      return;
    }
    if (requestUrl.pathname === "/api/lists") {
      await pubLists(request, requestUrl, response);
      return;
    }
    if (requestUrl.pathname === "/api/list-items") {
      await pubListItems(request, requestUrl, response);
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
}

const IS_MAIN_MODULE = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (IS_MAIN_MODULE) {
  const HOST = "127.0.0.1";
  const server = createServer(handleRequest);
  server.listen(PORT, HOST, () => {
    console.log(`Taproom is running on ${HOST}:${PORT}`);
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
}
