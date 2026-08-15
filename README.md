# UK Pub List

A dependency-free web app that lists 49,841 UK pubs and their locations using the
August 2024 Open Pubs dataset.

The app has two views: a searchable list and a pannable, zoomable map. Map markers
are clustered for performance and reveal each pub's full address, local authority,
coordinates, and an OpenStreetMap link when clicked. Leaflet and its marker-cluster
plugin load from a CDN; map tiles require an internet connection.

Every pub also has a shareable `pub.html?id=...` profile. Profiles render the core
listing immediately, then request carefully matched records from the Food Standards
Agency, OpenStreetMap, Wikimedia Commons and a local
[gosom/google-maps-scraper](https://github.com/gosom/google-maps-scraper) connector.
Available food hygiene ratings, opening hours, kitchen hours, cuisine, menu links and
menu pictures, food and drink photos, offerings, amenities, contact details, booking
and order links, public ratings, and status are shown. Absent fields are marked rather
than guessed. OpenStreetMap searches are cached in the visitor's browser for seven
days; normalized scraper metadata is cached on the server for 30 days.

Records without venue coordinates use an approximate postcode-centre position from
[Postcodes.io](https://postcodes.io/). Refresh those bundled fallbacks with:

```powershell
node scripts/geocode-missing.mjs
```

## Run locally

The app must be served over HTTP so the browser can request the pub data:

```powershell
node server.mjs
```

Then open <http://localhost:8000>.

## Accounts with Neon

The account page is available at <http://localhost:8000/account.html>. Copy
`.env.example` to `.env`, then replace `DATABASE_URL` with the pooled connection
string from the **Connect** panel in your Neon project:

```powershell
Copy-Item .env.example .env
npm start
```

On the first account request, the server creates its `accounts`, `sessions` and
`pub_reviews` tables, plus case-insensitive unique indexes for username and email.
Passwords are hashed with Node's built-in `scrypt` and are never returned by the API.
Usernames have no length or character rules. Passwords require at least 8 characters
but have no other complexity rules.

Accounts can log in with either username or email. Sessions use a random, hashed token
in an `HttpOnly`, `SameSite=Lax` cookie and expire after 30 days. Signed-in members
have a profile at `me.html`, and can publish, edit or delete their own review for each
pub. Edit and delete controls appear on both the pub page and member profile. Ratings
run from 1 to 5 in half-star steps and review text is limited to 1,000 characters.
Ownership and these constraints are checked by both the API and Postgres.

The `.env` file and `node_modules` are ignored by Git. Never put the Neon connection
string in browser code or commit it to the repository.

Food Standards Agency, OpenStreetMap and Wikimedia enrichment work without an API
key. The included local setup uses the official Windows binary for
`gosom/google-maps-scraper` v1.17.3 at `.tools/google-maps-scraper.exe`. That folder is
ignored by Git. On another machine, download the matching release asset from the
[project releases](https://github.com/gosom/google-maps-scraper/releases), or set
`GOOGLE_MAPS_SCRAPER_PATH` to the executable. Start `server.mjs` normally: the first
uncached profile view runs one telemetry-disabled scrape, validates the result against
the pub name and location, and stores only compact metadata and remote image URLs.

To pre-fill selected profiles in the background:

```powershell
node scripts/scrape-pubs.mjs --ids 94614,12345
node scripts/scrape-pubs.mjs --limit 100
```

Add `--refresh` to replace existing cache entries. A complete 49,841-record pass is:

```powershell
node scripts/scrape-pubs.mjs --limit 49841
```

That is a substantial, long-running crawl. The scraper maintainers recommend proxies
for larger jobs. Put credentials in a local file (never in source control or chat) and
set its path before running the batch:

```powershell
$env:GOOGLE_MAPS_SCRAPER_PROXIES_FILE="C:\secure\proxies.txt"
node scripts/scrape-pubs.mjs --limit 49841
```

Set `ENABLE_GOOGLE_MAPS_SCRAPER=0` to disable on-demand scraping while continuing to
serve existing cache records. `GOOGLE_MAPS_CACHE_DAYS` changes the default 30-day
freshness window.

The scraper's MIT licence applies to its source code, not to Google listing data or
photographs. This app does not download image files: browser clients stream the
scraped image URLs from Google. Review Google's terms and the rights attached to any
third-party content before redistributing or deploying the resulting data.

An official Google Places API connector remains available as an optional fallback.
Configure a Google Cloud project with Places API (New), then start the server with:

```powershell
$env:GOOGLE_PLACES_API_KEY="your-key"
node server.mjs
```

The official Google Places connector is optional and billed according to the fields requested in
`server.mjs`. The key remains server-side, Google responses are not cached, and photo
attributions are displayed on the profile. Running a basic static server still works,
but disables this optional connector.

## Vercel deployment

Vercel serves the frontend as static files and routes every `/api/*` request through
`api/index.mjs`, which delegates to the same request handler used by the local Node
server. Import the repository with the **Other** framework preset and leave the build
command and output directory empty. Add the pooled Neon connection string as
`DATABASE_URL` for Production and Preview, then create a new deployment.

After deployment, open `/api/health`. A working database reports:

```json
{"ok":true,"database":{"configured":true,"connected":true},"runtime":"vercel"}
```

Vercel's function filesystem is not persistent, so on-demand gosom scraper jobs are
disabled there. Set `GOOGLE_PLACES_API_KEY` for live production enrichment, or run the
gosom scraper outside Vercel and persist its normalized results in durable storage.

The app loads its data from `data/open_pubs.csv`, so it does not depend on a live API.
The dataset is published by [GetTheData](https://www.getthedata.com/open-pubs), derived
from Food Standards Agency Food Hygiene Ratings and the ONS Postcode Directory, and
is free to use for any purpose under the source terms.
