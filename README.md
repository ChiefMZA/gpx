# GPX Route Creator V2

[Open the route editor](https://chiefmza.github.io/gpx/) to turn a coordinate list or an existing GPX file into a loop. For local use, serve this folder over HTTP on localhost. Browsers can block the route worker when opening `index.html` directly.

## Build a route

1. Paste one latitude and longitude pair per line, or choose **Import file** to open a GPX or TXT file. **Try sample route** opens an example.
2. Select any error message to jump to the row that needs fixing. Duplicate coordinates count once. A route can contain up to 2,000 unique points.
3. Set **Pass distance** to 0 m to visit every point. A value up to 80 m lets the route pass near points and can shorten the loop.
4. Choose a **Route pattern**. Optimized loop and the zigzag, spiral, and perimeter patterns run locally. Area Sweep, Auto Sweep, OSM walking paths and trails, and Hybrid use the selected OpenStreetMap boundary. Coverage spacing controls sweep density. Walking-path patterns query current OpenStreetMap ways and can take longer.
5. Choose **Build route** or **Build optimized route**. Check the route on the map before exporting. Straight lines can cross obstacles or private land.

Example coordinates

```text
40.754080,-73.983280
40.753720,-73.983000
40.753400,-73.982790
```

For GPX files with several kinds of points, the editor uses waypoints first, then route points, then track points. It also reads the route name from GPX metadata.

## Name and edit the route

An approximate name can appear while the editor checks OpenStreetMap boundaries. If Overpass is slow or unavailable, the editor checks up to ten nearby parks through Nominatim. Only outlines containing at least one route point qualify. A partial park match can appear while the editor checks for venues covering more of the route. Choose a suggestion to preview its outline. **Use suggested name** applies it to your route. You can keep your own title or the imported name.

For GPX files and coordinate lists, **Area boundary** lists matching parks and shows how many points each contains. **Automatic** uses a park containing every point when available. Otherwise it uses a rectangle with a 25 m margin. Choose a partial park to route only the points inside it. Outside points stay in your list and appear in grey. A GPX outline tagged by Route Creator takes priority.

**Stay inside boundary** constrains route geometry to the selected outline. **Avoid mapped water** adds a bounded water lookup and is off by default. The boundary editor lets you adjust the outline before rebuilding.

**Walking paths** may skip unreachable points. **Hybrid** allows off-trail links, shown in purple. The editor reports any automatic increase in pass distance, up to 80 m. Check access and local conditions before following the route.

- **Edit points** lets you click the map to add a point. To delete one, click its marker and choose **Remove point**. **Finish editing** rebuilds the route.
- **Edit route** opens the coordinate list. **Undo** restores the previous list and title after clearing or replacing them.
- **Edit OSM boundary** lets you adjust a mapped outline by dragging its handles. **Reset OSM boundary** restores the original.

## Export

- **Download GPX** saves the route with six decimal places per coordinate. A loop repeats the start at the end of the file. The visit count excludes that return.
- **GPX as TXT** saves the same GPX content with a `.txt` extension.
- **Map PNG** lets you preview the pins and boundary before saving a 1250 × 885 image. If a map tile fails to load, use **Retry PNG**. GPX and TXT remain available.

Changing the coordinates or pass distance pauses downloads until the route is rebuilt. **Revert distance** restores the last successful setting if the coordinates are unchanged.

## Privacy

Route optimization runs in your browser. To skip sending coordinates to Nominatim and Overpass for place names and boundaries, turn off **Look up names automatically** before adding points. OpenStreetMap tiles still load for the visible area. Walking-path, water, and boundary lookups are made directly from the public editor to OpenStreetMap services.
