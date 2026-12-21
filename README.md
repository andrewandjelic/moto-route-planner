# Moto Route Planner

Plans twisty, scenic motorcycle loops. The Texas Hill Country (north San Antonio to south Austin, west past Fredericksburg
and Comfort) is preloaded; a start anywhere else gets its own map area built the first time someone asks for it.
Sibling of the ACR coffee-ride planner: same map-and-GPX shell, different brain (its own road graph instead of proven club rides).

```bash
node server.js          # http://localhost:5055  (no dependencies, Node 18+)
node server.js --check  # self-test: plans a few loops and asserts they are sane
node build.js --check   # self-test of the download parser and the area file format
MOTO_RAW=data/raw node build.js home   # rebuild the preloaded area (data/home.bin) from OpenStreetMap + SRTM elevation
```

`MOTO_RAW` names a folder that keeps the raw downloads (~110 MB for the home area, safe to delete), so repeat builds are offline.

## Areas

- **Home**: `data/home.bin`, the `HOME` box at the top of `build.js`. Always in memory; any start inside it plans at once.
- **On demand**: a start outside home has no map yet, so the page asks before preparing one (about two minutes).
  The server then runs `node build.js <lat> <lon> <file>` as its own process: roughly 70 x 70 miles centred on the start,
  snapped to a quarter degree so nearby starts share it, saved in `data/areas/` (or `MOTO_AREAS`) and reused from then on.
- **Caps**, all near the top of `build.js` and the "areas" section of `server.js`:
  - `BUDGET`: at most 128 MB of road data per area. It downloads in nine pieces from the middle out and stops when the
    budget is spent, so a big city gets its middle and the page says the area is partial.
  - The download is read as a stream, one road at a time, and elevation tiles one at a time. Measured on the 512 MB
    Fly host: a full Austin-area build (101 MB download, 130 s) peaked at 186 MB beside a server using 86 MB. The old
    one-shot build needed about 850 MB for an area that size.
  - `BUILD_HEAP_MB` is a hard ceiling on top of that: a build that hits it fails, and the server carries on.
    If builds ever run short of memory, lower `BUDGET` rather than raising the host size.
  - One build at a time, `BUILDS_PER_HOUR` of them, `DISK_MB` of saved areas (least recently used deleted first),
    two on-demand areas in memory beside home.
- **Away from Texas**: distances and speeds stay in miles and mph. Unsigned roads get US-style default speeds, so ride
  times abroad are rough. The taste numbers below were tuned on Hill Country roads.
- **Taste**: the cost formula in `server.js` (`BASE`, `costs`, `scenicOf`, `twistOf`). Those numbers were tuned by eye against known roads.
- **Data limits**: gravel and stop signs are only as good as OpenStreetMap tagging. About 71 miles of public unpaved through-road are tagged in the home area. Private ranch tracks and dead ends are left out on purpose.

**Start** from a preset town, a typed town, address or `lat, lon` (looked up with OpenStreetMap's Nominatim search, one
request per submit), the **My location** button on the map (browser geolocation, so HTTPS or localhost only), a click
on the map, or by dragging the pin.

**Tour** (top of the panel) plays a hands-free walkthrough on the real planner. Clicking a pin shows a live Street View
looking down the road toward it, an aerial view (Esri World Imagery), and a nearby Wikimedia Commons photo when one
exists. On a phone this opens as a sheet over the panel. The Street View picture uses Google's older no-key embed
address; if that ever stops working, the Maps Embed API is the supported replacement (free, but it needs a key).

## Host it (optional)

Same model as the ACR planner. Setting `MOTO_ACCESS_CODE` puts a sign-in page in front of everything:
sign-in lasts 30 days, five wrong codes from one address lock it out for 15 minutes, and each visitor is limited to 60 route requests a minute.

| Setting | What it does |
|---|---|
| `MOTO_ACCESS_CODE` | The code riders type (any letter case). Several codes separated by commas all work. Leave it unset for an open site. |
| `MOTO_SESSION_SECRET` | A long random string that keeps riders signed in across restarts. |
| `MOTO_TRUST_PROXY=1` | Behind a hosting proxy, so lockouts and limits see each visitor's real address. Already set in `fly.toml`. |

The repo includes a `Dockerfile` and a `fly.toml` for [Fly.io](https://fly.io): one small machine that sleeps when nobody is planning.

```bash
fly launch --copy-config --no-deploy      # once: creates the app
fly volumes create areas --size 1 --region iad   # once: the small disk that keeps on-demand areas across naps and deploys
fly secrets set MOTO_ACCESS_CODE="more than one word" MOTO_SESSION_SECRET="$(openssl rand -hex 32)"
fly deploy
```

Deploys go out from the `deploy` branch, checked out as a second folder (a git worktree) next to this one:
merge `main` into it, then run `fly deploy` there.

Map data © OpenStreetMap contributors (ODbL). Elevation: SRTM via the AWS Terrain Tiles open dataset.
