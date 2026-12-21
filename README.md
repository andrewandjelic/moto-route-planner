# Hill Country Moto Planner

Plans twisty, scenic motorcycle loops in the Texas Hill Country: north San Antonio to south Austin, west past Fredericksburg and Comfort.
Sibling of the ACR coffee-ride planner: same map-and-GPX shell, different brain (its own road graph instead of proven club rides).

```bash
node server.js          # http://localhost:5055  (no dependencies, Node 18+)
node server.js --check  # self-test: plans a few loops and asserts they are sane
node build.js           # rebuild data/ from OpenStreetMap + SRTM elevation (cached in data/raw/, ~100 MB, safe to delete)
```

- **Area**: the box at the top of `build.js` (`S, W, N, E`). Widen it and re-run the build to cover more country.
- **Taste**: the cost formula in `server.js` (`BASE`, `costs`, `scenicOf`, `twistOf`). Those numbers were tuned by eye against known roads.
- **Data limits**: gravel and stop signs are only as good as OpenStreetMap tagging here. About 71 miles of public unpaved through-road are tagged in this box. Private ranch tracks and dead ends are left out on purpose.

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
| `MOTO_ACCESS_CODE` | The code riders type (any letter case). Leave it unset for an open site. |
| `MOTO_SESSION_SECRET` | A long random string that keeps riders signed in across restarts. |
| `MOTO_TRUST_PROXY=1` | Behind a hosting proxy, so lockouts and limits see each visitor's real address. Already set in `fly.toml`. |

The repo includes a `Dockerfile` and a `fly.toml` for [Fly.io](https://fly.io): one small machine that sleeps when nobody is planning.

```bash
fly launch --copy-config --no-deploy      # once: creates the app
fly secrets set MOTO_ACCESS_CODE="more than one word" MOTO_SESSION_SECRET="$(openssl rand -hex 32)"
fly deploy
```

Deploys go out from the `deploy` branch, checked out as a second folder (a git worktree) next to this one:
merge `main` into it, then run `fly deploy` there.

Map data © OpenStreetMap contributors (ODbL). Elevation: SRTM via the AWS Terrain Tiles open dataset.
