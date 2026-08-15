# UK Pub List

A dependency-free web app that lists 49,841 UK pubs and their locations using the
August 2024 Open Pubs dataset.

The app has two views: a searchable list and a pannable, zoomable map. Map markers
are clustered for performance and reveal each pub's full address, local authority,
coordinates, and an OpenStreetMap link when clicked. Leaflet and its marker-cluster
plugin load from a CDN; map tiles require an internet connection.

Records without venue coordinates use an approximate postcode-centre position from
[Postcodes.io](https://postcodes.io/). Refresh those bundled fallbacks with:

```powershell
node scripts/geocode-missing.mjs
```

## Run locally

The app must be served over HTTP so the browser can request the pub data:

```powershell
python -m http.server 8000
```

Then open <http://localhost:8000>.

The app loads its data from `data/open_pubs.csv`, so it does not depend on a live API.
The dataset is published by [GetTheData](https://www.getthedata.com/open-pubs), derived
from Food Standards Agency Food Hygiene Ratings and the ONS Postcode Directory, and
is free to use for any purpose under the source terms.
