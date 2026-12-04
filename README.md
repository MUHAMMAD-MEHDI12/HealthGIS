# HealthGIS

A browser-based GIS for health accessibility analysis and publication-ready map layouts. No desktop software, no server, no account — everything runs in the page.

**Live app:** https://muhammad-mehdi12.github.io/HealthGIS/

---

## What it does

### Map mode

Load your data, style it, and analyse it.

**Your location** — put yourself on the map from the browser's geolocation, then route to the nearest facility along real roads and get the distance and driving time.

**Works anywhere in the world.** Search any city, district or address (Nominatim), then download live OpenStreetMap data for the current view — or for a shape you drew, with results clipped back to it: hospitals, clinics and doctors, pharmacies, schools, fast food, restaurants and cafes, the driving or walking road network, buildings, residential land use, administrative boundaries, and rivers and water. Downloads are tried across three public Overpass mirrors in turn, tags are trimmed to the ones that matter for analysis, and the extent is refused above 10,000 km² because the query would time out.

**Supported formats** — GeoJSON, CSV (latitude/longitude or WKT), KML, GPX, and zipped Shapefiles. Drop files anywhere on the map or use the Data tab.

**New project** — the button in the top bar clears every layer and layout element and wipes the saved session, after asking. Ctrl+Z still brings the old one back.

**Digitizing** — draw your own points, lines, polygons, rectangles and circles straight onto the map, with snapping to existing features. **Erase** turns the map into a target: click any feature, in any layer, to delete it, with Ctrl+Z to undo and Esc to stop. A layer emptied by erasing removes itself.

Type a label in the toolbar — `Pharmacy`, say — and every shape you draw is named from it and numbered, with the label kept as a `category` field. That matters more than it sounds: OpenStreetMap coverage is uneven, and in many smaller towns the shops, clinics and pharmacies plainly visible on satellite imagery were never tagged. Mapping them yourself over the imagery basemap is then the only way to have data at all, and an unnamed point cannot be labelled, grouped or joined to anything afterwards. Shapes land in an ordinary layer that can be styled, analysed and exported like any other, and each one carries its own measurements: length in metres and kilometres for lines, geodesic area in m², km² and hectares for polygons. Vertices can be moved afterwards in Edit mode, and new shapes can be appended to an existing layer.

**Analysis toolbox** — twenty-five tools, searchable and grouped, each opening a parameter dialog that remembers your last settings.

| Group | Tools |
|---|---|
| Outbreak & epidemiology | Extract features inside a shape · Assign cases to nearest source · Thiessen catchments · Cluster detection (spatial scan) · Clustering test (nearest neighbour) · Exposure rings · Spread simulation along roads |
| Health accessibility | Network service area · Network distance to nearest facility · Two-step floating catchment (E2SFCA) · Coverage gap |
| Proximity | Buffer · Count within radius · Join nearest feature |
| Overlay | Clip · Intersect · Difference · Dissolve |
| Geometry | Centroids · Convex hull · Simplify · Bounding box |
| Density & statistics | Kernel density · Count points in polygons · Field statistics |

Notes on the ones that aren't obvious:

- **Network service area** defaults to a 150 m detail distance, which keeps bands hugging the street network and gives the hatched texture of a published isochrone map. Raising it merges the streets into a smooth blob — occasionally what you want for a small-scale overview, rarely otherwise. It offers two output styles: a few discrete **bands**, or a **smooth surface** that divides the longest break into twelve steps and drops the outlines, giving the continuous accessibility gradient familiar from published maps. It builds a routable graph from your road layer, runs multi-source Dijkstra from every facility, extracts the reachable sub-network — including the partially-traversed tail of each edge where the time budget runs out mid-segment, which is what gives an isochrone its network-following edge — then buffers and dissolves it. Successive bands are differenced so they nest as true rings. Honours `highway`/`fclass` classes, `maxspeed` and `oneway`.
- **Network distance to nearest facility** returns, for every origin point, the travel time and road distance to its nearest facility, the facility's name, and optionally the route line itself, reconstructed from the shortest-path tree.
- **Cluster detection** is Kulldorff's circular spatial scan. Circles grow around candidate centres; for each, the Poisson log-likelihood ratio of the case rate inside against outside is computed, and the largest is the most likely cluster. Significance comes from Monte Carlo replications that scatter the same number of cases across the population at random — so the p-value is earned, not assumed. A cluster that fails the test is drawn dashed and grey rather than red.
- **Assign cases to nearest source** is John Snow's Broad Street argument: every case goes to its closest candidate source, and the share taken by the leading one is reported. Pair it with **Thiessen catchments** to draw the territory each source owns, and with **Clustering test** (Clark–Evans) to check whether the pattern is clustered at all before reading anything into it.
- **Spread simulation** propagates a constant-rate front along the street network from an origin and returns the area reached each day. It is a geometric model, not an epidemiological one: it says nothing about transmission, immunity or intervention, and the tool says so when it runs. It refuses outright if the origin sits in an isolated fragment of the network rather than returning a misleadingly small result.
- **E2SFCA** is the enhanced two-step floating catchment area method — the standard spatial accessibility index in health geography. Step one computes a supply-to-demand ratio at each facility, weighting population by Gaussian distance decay; step two sums those ratios at each population point. Capacity and population fields are optional; without them every facility and point counts as one.

### Performance

The network tools — service area, nearest facility, spread simulation — run in a Web Worker, so a long computation never freezes the page. The spinner names the stage it is on and the interface stays usable throughout.

Bands are built incrementally: each one buffers only the line work that is new to it, rather than re-buffering everything inside it once per band.

Those increments already tile the reachable area, so painting them outermost-first gives nested bands with no polygon boolean operations at all. union and difference are by far the slowest step on a dense network — they are what used to lock the tab — so they run only when you tick **Exact non-overlapping rings**, which matters for export and not for display. Twelve bands now cost about the same as four.

Any running analysis can be cancelled from the progress overlay, which names the stage it is on.

Undo history shares feature geometry by reference rather than deep-cloning it. A road network is megabytes; twenty-five copies of one would exhaust memory. Only the containers are copied, which is enough because tools build new collections instead of editing existing ones in place.

### Accuracy

Distances are geodesic (haversine). Areas are computed on the ellipsoid. Buffers are built in an azimuthal equidistant projection centred on each feature, so a 1,000 m buffer is 1,000 m in every direction rather than an ellipse. Simplify works in the data's own UTM zone — or an azimuthal equidistant projection when the extent spans more than two zones — so its tolerance is genuinely in metres; the chosen CRS is reported with the result.

**This is not QGIS or ArcGIS.** It has no topology checking, no raster analysis, no CRS re-projection of your inputs, no geometry validation or repair, and no coordinate system other than WGS84 for storage. The algorithms above are implemented honestly and give the same answers for the cases they cover, but a page in a browser is not a substitute for a desktop GIS on a serious project. Export to GeoJSON and finish in QGIS when the work demands it.

**Styling** — per-layer stroke, fill, opacity, width, dash, point size, labels, and graduated colour ramps on any numeric field (quantile breaks, six ramps). Service areas are rendered with an ordered green-to-red accessibility ramp and a darker casing drawn from each band's own fill, so nested bands separate cleanly in print.

**Cartographic defaults** — layers load with restrained styling rather than a random palette, auto-labelling only engages where there are few enough points to stay readable, and labels carry a white halo.

**Basemaps** — Topographic (the default: shaded terrain with vegetation and full labels, the closest keyless equivalent to the Google base map that Earth Engine shows), Terrain & shaded relief, Light Grey Canvas, Street Map, Satellite Imagery, Dark Grey Canvas, OpenStreetMap, OpenStreetMap Humanitarian, OpenTopoMap, or none.

Google's own map tiles are not among them and will not be: serving them outside the Maps Platform breaches Google's terms, and a site doing it can be blocked. Everything here is keyless and licensed for this use.

Pick **Light Grey Canvas** when analysis bands sit on top of the map — a busy basemap competes with the thing you are trying to show. All keyless: providers that now require an API key (Carto, Stadia/Stamen) are deliberately excluded, because a basemap that silently fails is worse than one fewer choice. The grey canvases and the terrain base load a separate label layer over the base, which is what keeps place names legible under translucent analysis bands.

**Nothing is lost.** Every layer, style and page setting is written to IndexedDB as you work and restored when you come back — a crash, a reload or a closed tab costs you nothing. **Ctrl+Z** and **Ctrl+Shift+Z** undo and redo the last twenty-five changes; **Ctrl+S** saves a project file.

**Analysis area** — trim the inputs to the current map view or to a shape you drew before a tool runs. This is the single biggest thing you can do for speed: a tool given a city's whole road network when it needs one district spends its time on roads you are not asking about.

**Export** — any layer as GeoJSON or CSV.

### Layout mode

A print composer in the spirit of the QGIS layout designer. Add elements, drag them, resize them with corner handles, nudge with arrow keys, and set every property by hand.

**Available elements** — map frame, inset map, title, subtitle, text box, legend, scale bar, north arrow, grid/graticule, table, source/credits, rectangle, line, image, neatline.

**Titles** — set the title, subtitle and credits from the sidebar, or double-click any text on the page to edit it in place. Nothing is hard-coded to a particular city.

Each element exposes its own properties. Text elements carry twelve fonts, size in points, six weights from light to extra bold, italic, underline, capitalisation, letter spacing, line height, colour, alignment and background. Other elements expose borders, backgrounds, scale-bar divisions and style, five north-arrow designs with free rotation, table row and column limits, and exact X/Y/width/height in millimetres.

**Pages** — A4, A3, A2, Letter and a 900 × 600 mm poster, portrait or landscape, with snap-to-grid and margin guides.

Map frames open on whatever the Map tab is looking at, not a fixed location. Select a frame to pan it; **Ctrl + scroll** (or pinch on a trackpad) zooms it, while a bare scroll moves the page so a stray gesture cannot silently rescale your map.

**Export** — PNG at 96/150/300/600 dpi, PDF at true page size, or SVG (map frames embedded as raster).

Map frames are rasterised by compositing their tiles and vector panes onto a canvas directly, rather than left to the page-capture library. That library cannot reproduce Leaflet's panes — they are positioned with CSS transforms, and both the SVG overlay and the canvas renderer come out missing — which produced exports showing the basemap and none of the data. Projects save to a `.healthgis` file that restores layers, styling, page setup and every layout element.

---

## The demo data is dummy data

The app opens on a world view with no layers; the Lahore sample is loaded on demand from the Data tab, for offline demonstrations and teaching. It contains: hospitals, fast-food clusters, a road network, a study-area boundary and six schematic zones.

**These coordinates are approximate and were assembled to exercise the software. They are not surveyed, not official, and the "zones" are not administrative boundaries.**

The road layer deserves a specific warning. It combines about twenty real arterials with a **procedurally generated street grid** — a jittered lattice clipped to the district outline, with arterial vertices snapped onto the lattice so the whole thing forms one connected network. That grid exists only so the routing engine has a network dense enough to produce realistic-looking service areas in the demo. It is not Lahore's street layout, and any travel time computed over it is fictional. Grid segments carry `synthetic: true` in their attributes so you can filter them out.

Replace it with real data before producing anything you intend to publish or act on. Good sources: OpenStreetMap extracts via [Geofabrik](https://download.geofabrik.de/asia/pakistan.html) or [Overpass Turbo](https://overpass-turbo.eu/), your own QGIS exports, or official health-department facility registers.

---

## Running locally

```bash
git clone https://github.com/MUHAMMAD-MEHDI12/HealthGIS.git
cd HealthGIS
npm install
npm run dev
```

Build for production with `npm run build`; the static site lands in `dist/`.

## Stack

TypeScript (strict) · Vite · Leaflet · Leaflet-Geoman · Turf.js · proj4 · PapaParse · shpjs · togeojson · osmtogeojson · html2canvas · jsPDF

Live data comes from the public Nominatim and Overpass APIs. No key, no account, no server of mine in between — the browser talks to them directly.

The routing engine — graph construction, spatial index, binary-heap Dijkstra — is written from scratch in `src/analysis/graph.ts`. Everything runs client-side; no data you load ever leaves your browser.

## Project layout

```
src/
  analysis/   graph.ts (routing engine), tools.ts (spatial analysis),
              outbreak.ts (scan statistic, Thiessen, case assignment),
              toolbox.ts (tool registry), projection.ts (metric CRS)
  data/       demo.ts (dummy Lahore dataset)
  io/         importers.ts, exporters.ts, osm.ts (Nominatim + Overpass)
  layout/     composer.ts (print layout designer)
  map/        mapView.ts (rendering, symbology, graticule, scale bar),
              digitize.ts (on-map drawing and measurement)
  ui/         properties.ts (element property editor), toolbox.ts (tool dialogs)
  main.ts     application wiring
```

## Licence

MIT
