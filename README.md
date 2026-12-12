# GPX Route Creator V2

A small browser-based GPX route tool. It:

- accepts one `latitude,longitude` point per line and previews valid lists of up to 2,000 unique points as map pins;
- imports `.gpx` and `.txt` files (including GPX XML saved with a `.txt` extension);
- reads GPX waypoints, route points, track points, and the GPX metadata name;
- removes duplicates and uses an exact/heuristic closed-loop route optimizer;
- identifies an enclosing OSM gathering-place polygon geometrically and suggests its editable name;
- previews the route on an OpenStreetMap map;
- lets you enter **Add/Edit Points** mode after a build, place extra markers directly on
  the map, remove markers, and automatically rebuild when you finish;
- draws the exact enclosing OSM place boundary when one exists and lets you edit its vertices;
- writes every imported and exported latitude/longitude value with six decimal places;
- downloads a closed-loop GPX file, the same GPX content as TXT, and a tightly framed 1250 × 885 PNG map with the
  existing pins/footer, the validated boundary, and repeated double-chevron direction markers;

Supported places include parks, gardens, recreation grounds, nature reserves, malls,
shopping centres, plazas/squares, pedestrian areas, markets, cultural/event venues,
tourist attractions, places of worship, sports grounds, playgrounds, and beaches.
Route coverage and containment come first; equally matching places prefer parks, then
gardens, then other green spaces, then other venues. Place types are proxies for
gathering spots, not live crowd estimates or guarantees of public access.

## Choosing a route name

Route Lab uses up to six route positions to find candidate OpenStreetMap venues.
It checks every unique source point against each returned polygon, including holes,
then shows up to five matches with the best coverage first. The count describes
source points, independent of pass distance. The list depends on available OSM data.
Choose a match to preview its boundary. **Use suggested name** changes the route
title. Imported, typed and accepted names survive coordinate edits. An approximate
address or locality can be suggested when no venue boundary is confirmed.

## Editing and exporting

- Select a validation message to jump to its row. Correct invalid entries before
  building. Duplicate coordinates count once.
- **Undo** restores the previous coordinates and name after clearing, replacing
  a list or editing map points. **Edit route** returns to the full draft.
- The editor accepts up to 2,000 unique points per build. Larger selections need
  to be split. **Cancel build** stops a running optimization.
- Changing pass distance suspends downloads until the new route is ready.
  Revert restores the previous successful distance when the points still match.
- GPX and **GPX as TXT** use the same XML. Multi-point loops repeat the start
  in the file. The displayed visits exclude that final copy.
- **Map PNG** previews the selected layers. A missing tile can be retried
  separately from GPX and TXT. Straight lines do not establish walkable paths.

Route optimization runs in the browser. Turn off **Look up names automatically**
before entering coordinates to skip Nominatim and Overpass, including boundary
lookup during PNG export. OpenStreetMap tiles still load for the visible area.

The shared workspace checks live outside this standalone site. Run `node --test place-detection.test.js route-editor.test.cjs` from the parent folder.

After coordinates are imported, pasted, or edited, click **Build optimized route**.
The GPX/PNG download buttons only appear for the currently built route and disappear
again as soon as its coordinates change.

## Add or edit points from the map

1. Build the initial route.
2. Click **Add/Edit Points** above the map.
3. Click the map for every extra coordinate you want to add.
4. To remove a point, click its marker and choose **Remove point**.
5. Click **Finish editing**. The route automatically rebuilds with the updated points.
