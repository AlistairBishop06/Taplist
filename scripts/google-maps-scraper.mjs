import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CACHE_DIRECTORY = resolve(ROOT, "data/google-enrichment");
const WORK_DIRECTORY = resolve(ROOT, ".scraper-work/jobs");
const DEFAULT_WINDOWS_EXECUTABLE = resolve(ROOT, ".tools/google-maps-scraper.exe");
const SCRAPER_EXECUTABLE = process.env.GOOGLE_MAPS_SCRAPER_PATH ||
  (process.platform === "win32" ? DEFAULT_WINDOWS_EXECUTABLE : "google-maps-scraper");
const CACHE_MAX_AGE_MS = Number(process.env.GOOGLE_MAPS_CACHE_DAYS || 30) * 86_400_000;

function cleanMojibake(value) {
  if (typeof value !== "string" || !/[\u00c2\u00c3\u00e2]/.test(value)) return value;
  const windows1252 = new Map([
    [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85],
    [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a],
    [0x2039, 0x8b], [0x0152, 0x8c], [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92],
    [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
    [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b], [0x0153, 0x9c],
    [0x017e, 0x9e], [0x0178, 0x9f],
  ]);
  const bytes = [];
  for (const character of value) {
    const codepoint = character.codePointAt(0);
    const byte = codepoint <= 0xff ? codepoint : windows1252.get(codepoint);
    if (byte === undefined) return value;
    bytes.push(byte);
  }
  const repaired = Buffer.from(bytes).toString("utf8");
  return repaired.includes("\ufffd") ? value : repaired;
}

function cleanValue(value) {
  if (typeof value === "string") return cleanMojibake(value).trim();
  if (Array.isArray(value)) return value.map(cleanValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanValue(item)]));
  }
  return value;
}

function externalUrl(value) {
  const cleaned = cleanMojibake(value || "");
  if (!cleaned) return "";
  try {
    if (cleaned.startsWith("/url?")) {
      const redirect = new URL(cleaned, "https://www.google.com");
      return redirect.searchParams.get("q") || "";
    }
    const url = new URL(cleaned);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function normaliseLinkSource(value) {
  const link = externalUrl(value?.link);
  return link ? { link, source: cleanMojibake(value?.source || "") } : null;
}

function normaliseAbout(groups = []) {
  return groups
    .map((group) => ({
      id: String(group?.id || ""),
      name: cleanMojibake(group?.name || ""),
      options: (group?.options || [])
        .filter((option) => option?.name)
        .map((option) => ({
          name: cleanMojibake(option.name),
          enabled: Boolean(option.enabled),
          values: (option.values || []).map(cleanMojibake).filter(Boolean),
        })),
    }))
    .filter((group) => group.name && group.options.length);
}

export function normaliseScraperEntry(raw) {
  const entry = cleanValue(raw);
  const images = (entry.images || [])
    .map((image) => ({ title: image.title || "Photo", url: externalUrl(image.image) }))
    .filter((image) => image.url && !/street view|video/i.test(image.title));
  const thumbnail = externalUrl(entry.thumbnail);
  if (thumbnail && !images.some((image) => image.url === thumbnail)) {
    images.unshift({ title: "Pub", url: thumbnail });
  }

  return {
    source: "gosom/google-maps-scraper",
    scraperVersion: "1.17.3",
    fetchedAt: new Date().toISOString(),
    inputId: String(entry.input_id || ""),
    title: entry.title || "",
    categories: entry.categories || [],
    category: entry.category || "",
    address: entry.address || "",
    completeAddress: entry.complete_address || {},
    openHours: entry.open_hours || {},
    website: externalUrl(entry.web_site),
    phone: entry.phone || "",
    rating: Number(entry.review_rating) || 0,
    reviewCount: Number(entry.review_count) || 0,
    latitude: Number(entry.latitude),
    longitude: Number(entry.longitude ?? entry.longtitude),
    status: entry.status || "",
    description: entry.description || "",
    priceRange: entry.price_range || "",
    googleMapsUrl: externalUrl(entry.link),
    thumbnail,
    images,
    reservations: (entry.reservations || []).map(normaliseLinkSource).filter(Boolean),
    orderOnline: (entry.order_online || []).map(normaliseLinkSource).filter(Boolean),
    menu: normaliseLinkSource(entry.menu),
    creditCardsAccepted: entry.credit_cards_accepted || [],
    about: normaliseAbout(entry.about),
  };
}

function normaliseName(value = "") {
  return value
    .toLocaleLowerCase("en-GB")
    .normalize("NFKD")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(the|and|at|of|pub|public house|inn|hotel|bar|club)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameSimilarity(first, second) {
  const firstTokens = new Set(normaliseName(first).split(" ").filter(Boolean));
  const secondTokens = new Set(normaliseName(second).split(" ").filter(Boolean));
  if (!firstTokens.size || !secondTokens.size) return 0;
  const shared = [...firstTokens].filter((token) => secondTokens.has(token)).length;
  return shared / new Set([...firstTokens, ...secondTokens]).size;
}

function distanceMetres(firstLat, firstLon, secondLat, secondLon) {
  if (![firstLat, firstLon, secondLat, secondLon].every(Number.isFinite)) return Infinity;
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(secondLat - firstLat);
  const longitudeDelta = radians(secondLon - firstLon);
  const value = Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(firstLat)) * Math.cos(radians(secondLat)) * Math.sin(longitudeDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function chooseMatch(pub, entries) {
  const postcode = String(pub.postcode || pub.address || "").toUpperCase().replace(/\s+/g, "");
  return entries
    .map(normaliseScraperEntry)
    .map((entry) => {
      const similarity = nameSimilarity(pub.name, entry.title);
      const distance = distanceMetres(pub.latitude, pub.longitude, entry.latitude, entry.longitude);
      const address = `${entry.address} ${entry.completeAddress?.postal_code || ""}`
        .toUpperCase().replace(/\s+/g, "");
      const postcodeMatches = postcode.length >= 5 && address.includes(postcode);
      return { entry, similarity, distance, postcodeMatches };
    })
    .filter(({ similarity, distance, postcodeMatches }) =>
      similarity >= 0.3 && (postcodeMatches || distance <= 750))
    .sort((first, second) =>
      Number(second.postcodeMatches) - Number(first.postcodeMatches) ||
      second.similarity - first.similarity || first.distance - second.distance)[0]?.entry ?? null;
}

function parseJsonLines(contents) {
  return contents.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map(JSON.parse);
}

function runProcess(executable, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(executable, args, { ...options, windowsHide: true, shell: false });
    let output = "";
    let errorOutput = "";
    const timeout = setTimeout(() => {
      child.kill();
      rejectPromise(new Error("Google Maps scraper timed out after 90 seconds."));
    }, 90_000);
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errorOutput += chunk; });
    child.once("error", (error) => {
      clearTimeout(timeout);
      rejectPromise(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolvePromise(output);
      else rejectPromise(new Error(`Google Maps scraper exited with ${code}: ${errorOutput.slice(-500)}`));
    });
  });
}

export function isScraperInstalled() {
  return SCRAPER_EXECUTABLE === "google-maps-scraper" || existsSync(SCRAPER_EXECUTABLE);
}

export async function readCachedGooglePlace(id, { allowStale = false } = {}) {
  if (!/^\d+$/.test(String(id))) return null;
  try {
    const cached = JSON.parse(await readFile(resolve(CACHE_DIRECTORY, `${id}.json`), "utf8"));
    const age = Date.now() - new Date(cached.fetchedAt).getTime();
    return allowStale || age <= CACHE_MAX_AGE_MS ? cached : null;
  } catch {
    return null;
  }
}

export async function scrapeAndCacheGooglePlace(pub) {
  if (!isScraperInstalled()) throw new Error(`Scraper executable not found: ${SCRAPER_EXECUTABLE}`);
  await Promise.all([mkdir(CACHE_DIRECTORY, { recursive: true }), mkdir(WORK_DIRECTORY, { recursive: true })]);
  const jobDirectory = await mkdtemp(join(WORK_DIRECTORY, `${pub.id}-`));
  const inputPath = join(jobDirectory, "query.txt");
  const resultsPath = join(jobDirectory, "results.json");
  const query = `${pub.name}, ${pub.address} #!#${pub.id}\n`;
  await writeFile(inputPath, query, "utf8");

  try {
    const scraperArguments = [
      "-input", inputPath,
      "-results", resultsPath,
      "-json",
      "-depth", "1",
      "-c", "1",
      "-browser-pool-size", "1",
      "-pages-per-browser", "1",
      "-exit-on-inactivity", "45s",
    ];
    if (process.env.GOOGLE_MAPS_SCRAPER_PROXIES_FILE) {
      scraperArguments.push("-proxies-file", resolve(process.env.GOOGLE_MAPS_SCRAPER_PROXIES_FILE));
    }
    await runProcess(SCRAPER_EXECUTABLE, scraperArguments, {
      cwd: ROOT,
      env: { ...process.env, DISABLE_TELEMETRY: "1" },
    });
    const match = chooseMatch(pub, parseJsonLines(await readFile(resultsPath, "utf8")));
    if (!match) throw new Error(`No confident Google Maps match for ${pub.name}.`);
    const cachePath = resolve(CACHE_DIRECTORY, `${pub.id}.json`);
    await writeFile(cachePath, `${JSON.stringify(match, null, 2)}\n`, "utf8");
    return match;
  } finally {
    const resolvedJob = resolve(jobDirectory);
    if (dirname(resolvedJob) === WORK_DIRECTORY && basename(resolvedJob).startsWith(`${pub.id}-`)) {
      await rm(resolvedJob, { recursive: true, force: true });
    }
  }
}
