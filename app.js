"use strict";

const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const EARTH_RADIUS_METERS = 6371008.8;
const EXACT_OPTIMIZATION_LIMIT = 14;
const FULL_HEURISTIC_START_LIMIT = 160;
const LARGE_ROUTE_SEED_LIMIT = 64;
const LARGE_ROUTE_CANDIDATE_LIMIT = 16;
const LARGE_ROUTE_TWO_OPT_PASSES = 12;
const LARGE_ROUTE_RELOCATION_LIMIT = 32;
// A dense Float64 distance matrix uses 8*n² bytes. Keep browser jobs below
// roughly 32 MB before the route worker starts allocating one.
const MAX_ROUTE_POINTS = 2000;
const MAX_ROUTE_TOLERANCE_METERS = 80;
const ROUTE_LINE_WIDTH = 5;
const PNG_DPI = 100;
const PNG_EXPORT_SCALE = PNG_DPI / 96;
const DOM_MARKER_LIMIT = 300;
const phoneLayout = window.matchMedia?.("(max-width: 800px)");
const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];

const elements = {
  parkName: document.querySelector("#park-name"),
  coordinates: document.querySelector("#coordinates"),
  lookupButton: document.querySelector("#lookup-button"),
  lookupNote: document.querySelector("#lookup-note"),
  autoLookup: document.querySelector("#auto-lookup"),
  nameSuggestion: document.querySelector("#name-suggestion"),
  useSuggestion: document.querySelector("#use-suggestion"),
  nameChoices: document.querySelector("#name-choices"),
  importButton: document.querySelector("#import-button"),
  fileInput: document.querySelector("#file-input"),
  importNote: document.querySelector("#import-note"),
  clearButton: document.querySelector("#clear-button"),
  boundaryTools: document.querySelector("#boundary-tools"),
  editOsmBoundary: document.querySelector("#edit-osm-boundary"),
  resetOsmBoundary: document.querySelector("#reset-osm-boundary"),
  buildButton: document.querySelector("#build-button"),
  routeTolerance: document.querySelector("#route-tolerance"),
  routePattern: document.querySelector("#route-pattern"),
  trailsOption: document.querySelector("#trails-option"),
  hybridOption: document.querySelector("#hybrid-option"),
  serviceControl: document.querySelector("#service-control"),
  serviceLinks: document.querySelector("#service-links"),
  coverageControl: document.querySelector("#coverage-control"),
  coverageHint: document.querySelector("#coverage-hint"),
  coverArea: document.querySelector("#cover-area"),
  sweepOption: document.querySelector("#sweep-option"),
  autoSweepOption: document.querySelector("#auto-sweep-option"),
  sweepOptions: document.querySelector("#sweep-options"),
  sweepSpacing: document.querySelector("#sweep-spacing"),
  patternNote: document.querySelector("#route-pattern-note"),
  routeLimits: document.querySelector("#route-limits"),
  gpxAreaNote: document.querySelector("#gpx-area-note"),
  gpxBoundary: document.querySelector("#gpx-boundary"),
  gpxBoundaryLabel: document.querySelector("#gpx-boundary-label"),
  stayInside: document.querySelector("#stay-inside"),
  avoidWater: document.querySelector("#avoid-water"),
  routeToleranceNote: document.querySelector("#route-tolerance-note"),
  gpxButton: document.querySelector("#gpx-button"),
  txtButton: document.querySelector("#txt-button"),
  imageButton: document.querySelector("#image-button"),
  pngOpen: document.querySelector("#png-open"),
  retryPngButton: document.querySelector("#retry-png"),
  pngShowBoundary: document.querySelector("#png-show-boundary"),
  pngShowPins: document.querySelector("#png-show-pins"),
  mapAddButton: document.querySelector("#map-add-button"),
  mapAddHint: document.querySelector("#map-add-hint"),
  actions: document.querySelector("#actions"),
  status: document.querySelector("#status"),
  statusText: document.querySelector("#status-text"),
  optimizationProgress: document.querySelector("#optimization-progress"),
  optimizationStage: document.querySelector("#optimization-stage"),
  optimizationPercent: document.querySelector("#optimization-percent"),
  optimizationTrack: document.querySelector("#optimization-track"),
  optimizationFill: document.querySelector("#optimization-fill"),
  cancelBuildButton: document.querySelector("#cancel-build-button"),
  revertDistanceButton: document.querySelector("#revert-distance-button"),
  emptyMap: document.querySelector("#empty-map"),
  footerName: document.querySelector("#footer-name"),
  footerLabel: document.querySelector("#footer-label"),
  footerPoints: document.querySelector("#footer-points"),
  footerPassDistance: document.querySelector("#footer-pass-distance"),
  footerWaypoints: document.querySelector("#footer-waypoints"),
  footerDistance: document.querySelector("#footer-distance"),
};

let currentRoute = [];
let routeTargets = [];
let routeLayer = null;
let markerLayer = null;
let inputMarkerLayer = null;
let inputPreviewPoints = [];
let lookupTimer = null;
let lastLookupSignature = "";
let lookupRequestId = 0;
let titleSource = "empty";
let suggestedPlace = null;
let mapAddMode = false;
let pendingMapPoints = [];
let osmBoundaryOriginal = [];
let osmBoundaryPolygons = [];
let osmBoundaryLayer = null;
let osmBoundaryHandleLayer = null;
let osmBoundaryEditMode = false;
let osmBoundaryEdited = false;
let osmBoundaryMetadata = null;
let optimizationProgressTimer = null;
let toleranceTimer = null;
let routeBuildGeneration = 0;
let routeController = null;
let missedTargets = new Set();
let successfulOptions = "";
let pendingLookup = null;
let boundaryRevision = 0;
let activeOptimization = null;
let routeBuildInFlight = false;
let successfulBuildSignature = "";
let successfulBuildPointsSignature = "";
let successfulBuildTolerance = null;
const containingParkCache = new Map();

function routePointsSignature(points) {
  return points.map((point) => `${Number(point.lat).toFixed(6)},${Number(point.lon).toFixed(6)}`).join("|");
}

function routeBuildSignature(points, tolerance) {
  return `${routePointsSignature(points)}|${Number(tolerance).toFixed(3)}|${JSON.stringify(routeOptions())}`;
}

function readRouteTolerance() {
  const raw = String(elements.routeTolerance?.value || "").trim();
  if (!raw) return NaN;
  const value = Number(raw);
  return Number.isFinite(value) ? value : NaN;
}

function currentRoutePointsSignature() {
  try {
    return routePointsSignature(parseCoordinates(elements.coordinates.value).points);
  } catch (_) {
    return "";
  }
}

function routeIsExportable() {
  if (routeBuildInFlight || (osmBoundaryEditMode && routeOptions().inside) || !currentRoute.length || !successfulBuildSignature) return false;
  try {
    const parsed = parseCoordinates(elements.coordinates.value);
    return successfulBuildSignature === routeBuildSignature(parsed.points, readRouteTolerance());
  } catch (_) {
    return false;
  }
}

function notifyRouteLabState(state) {
  if (state === "built") window.routeLabUI?.built?.();
  else window.routeLabUI?.editing?.();
}

function setExportControls(enabled) {
  for (const control of [elements.gpxButton, elements.txtButton, elements.imageButton, elements.pngOpen]) {
    if (control) control.disabled = !enabled;
  }
}

function setDistanceRecoveryVisible(visible) {
  if (elements.revertDistanceButton) elements.revertDistanceButton.hidden = !visible;
}

function setBuildCancellationVisible(visible) {
  if (!elements.cancelBuildButton) return;
  elements.cancelBuildButton.hidden = !visible;
  elements.cancelBuildButton.disabled = !visible;
}

function setToleranceNote(message, error = false) {
  if (!elements.routeToleranceNote) return;
  elements.routeToleranceNote.textContent = message;
  elements.routeToleranceNote.classList.toggle("error", error);
}

function setPngRetryVisible(visible) {
  if (elements.retryPngButton) elements.retryPngButton.hidden = !visible;
}

function canRevertTolerance() {
  return Number.isFinite(successfulBuildTolerance)
    && currentRoute.length > 0
    && successfulOptions === JSON.stringify(routeOptions())
    && successfulBuildPointsSignature
    && currentRoutePointsSignature() === successfulBuildPointsSignature;
}

function revertRouteTolerance() {
  if (routeBuildInFlight || !canRevertTolerance()) return;
  clearTimeout(toleranceTimer);
  toleranceTimer = null;
  elements.routeTolerance.value = String(successfulBuildTolerance);
  let parsed;
  try {
    parsed = parseCoordinates(elements.coordinates.value);
  } catch (_) {
    return;
  }
  successfulBuildSignature = routeBuildSignature(parsed.points, successfulBuildTolerance);
  elements.actions.hidden = false;
  elements.mapAddButton.hidden = false;
  elements.footerLabel.textContent = "ROUTE READY";
  updateFooter();
  setExportControls(true);
  setDistanceRecoveryVisible(false);
  setToleranceNote("Pass distance restored. Downloads are ready.");
  showStatus(`Pass distance restored to ${successfulBuildTolerance} m. The last successful route is ready.`);
  notifyRouteLabState("built");
}

function cancelRouteBuild() {
  routeController?.abort();
  routeController = null;
  const wasInFlight = routeBuildInFlight || Boolean(activeOptimization);
  clearTimeout(toleranceTimer);
  toleranceTimer = null;
  routeBuildGeneration += 1;
  routeBuildInFlight = false;
  if (activeOptimization) {
    activeOptimization.cancel?.();
    activeOptimization = null;
  }
  if (wasInFlight) {
    const canRestore = canRevertTolerance();
    hideOptimizationProgress();
    showStatus("Route build cancelled. Your coordinates are still editable.");
    elements.buildButton.disabled = false;
    setBuildCancellationVisible(false);
    setPngRetryVisible(false);
    elements.footerLabel.textContent = "Build cancelled";
    setToleranceNote(canRestore ? "Revert to the previous distance or build again." : "Build again when ready.");
    setDistanceRecoveryVisible(canRestore);
  }
}

function nameLookupEnabled() {
  return !elements.autoLookup || elements.autoLookup.checked !== false;
}

function clearSuggestedPlace() {
  suggestedPlace = null;
  if (elements.nameSuggestion) {
    elements.nameSuggestion.textContent = "";
    elements.nameSuggestion.hidden = true;
  }
  if (elements.useSuggestion) {
    elements.useSuggestion.hidden = true;
    elements.useSuggestion.disabled = true;
  }
  if (elements.nameChoices) {
    elements.nameChoices.replaceChildren();
    elements.nameChoices.hidden = true;
  }
}

function setSuggestedPlace(name, details = {}) {
  const cleanName = String(name || "").trim();
  const choices = Array.isArray(details.choices) && details.choices.length
    ? details.choices : (cleanName ? [{ name: cleanName, ...details }] : []);
  suggestedPlace = cleanName ? { name: cleanName, ...details, choices } : null;
  if (elements.nameSuggestion) {
    const coverage = Number.isFinite(details.coverageCount) && details.coverageTotal
      ? ` · ${details.coverageCount}/${details.coverageTotal} route points` : "";
    elements.nameSuggestion.textContent = choices.length > 1
      ? `${choices.length} mapped venues · choose by coverage`
      : cleanName ? `Suggested: ${cleanName}${coverage}` : "";
    elements.nameSuggestion.hidden = !cleanName;
  }
  if (elements.useSuggestion) {
    elements.useSuggestion.hidden = !cleanName;
    elements.useSuggestion.disabled = !cleanName;
  }
  if (elements.nameChoices) {
    elements.nameChoices.replaceChildren();
    choices.forEach((choice, index) => {
      const option = document.createElement("option");
      option.value = String(index);
      const coverage = Number.isFinite(choice.coverageCount) && Number.isFinite(choice.coverageTotal)
        ? ` (${choice.coverageCount}/${choice.coverageTotal} route points)` : "";
      option.textContent = `${choice.name}${coverage}`;
      elements.nameChoices.append(option);
    });
    elements.nameChoices.hidden = choices.length < 2;
    elements.nameChoices.value = "0";
  }
}

function useSuggestedPlace() {
  if (!suggestedPlace) return;
  const name = suggestedPlace.name;
  lookupRequestId += 1;
  elements.lookupButton.disabled = false;
  elements.lookupButton.textContent = "↻";
  setExplicitTitle(name, "adopted");
  updateFooter();
  if (elements.lookupNote) {
    elements.lookupNote.classList.remove("error");
    elements.lookupNote.textContent = `Using suggested place: ${name}.`;
  }
}

function setExplicitTitle(value, source = "manual") {
  const title = String(value || "").trim();
  elements.parkName.value = title;
  titleSource = title ? source : "empty";
  clearSuggestedPlace();
  updateFooter();
  return title;
}

function chooseSuggestedPlace(index) {
  const choice = suggestedPlace?.choices?.[Number(index)];
  if (!choice) return;
  const selectedIndex = Number(index);
  lookupRequestId += 1;
  elements.lookupButton.disabled = false;
  elements.lookupButton.textContent = "↻";
  setSuggestedPlace(choice.name, { ...choice, choices: suggestedPlace.choices });
  if (elements.nameChoices) elements.nameChoices.value = String(selectedIndex);
  elements.lookupNote.textContent = "Previewing this place. Use the suggestion to change your route name.";
  if (choice.boundary?.length && !manualPark() && !savedOutline()) {
    setOsmBoundary(choice.boundary, parkMetadata(choice, suggestedPlace.choices));
    rebuildAreaRoute();
  }
}

const map = L.map("map", { zoomControl: false, attributionControl: true, preferCanvas: true }).setView([20, 0], 2);
L.control.zoom({ position: "bottomleft" }).addTo(map);
L.tileLayer(TILE_URL, {
  maxZoom: 19,
  attribution: "&copy; OpenStreetMap contributors",
  crossOrigin: true,
}).addTo(map);
const pendingMarkerLayer = L.layerGroup().addTo(map);

function pointInsidePolygon(point, vertices) {
  let inside = false;
  for (let index = 0, previous = vertices.length - 1; index < vertices.length; previous = index, index += 1) {
    const a = vertices[index];
    const b = vertices[previous];
    const crosses = ((a.lat > point.lat) !== (b.lat > point.lat))
      && point.lon < (b.lon - a.lon) * (point.lat - a.lat) / (b.lat - a.lat) + a.lon;
    if (crosses) inside = !inside;
  }
  return inside;
}

function geoJsonToBoundaryPolygons(geometry) {
  if (!geometry || !["Polygon", "MultiPolygon"].includes(geometry.type)) return [];
  const source = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  return source.map((polygon) => polygon.map((ring) => ring
    .map((coordinate) => ({ lon: Number(coordinate[0]), lat: Number(coordinate[1]) }))
    .filter((point) => Number.isFinite(point.lat) && Number.isFinite(point.lon)))
    .filter((ring) => ring.length >= 4)).filter((polygon) => polygon.length);
}

function cloneBoundaryPolygons(polygons) {
  return polygons.map((polygon) => polygon.map((ring) => ring.map((point) => ({ ...point }))));
}

function flattenBoundaryPoints(polygons = osmBoundaryPolygons) {
  return polygons.flatMap((polygon) => polygon.flatMap((ring) => ring));
}

function pointInsideBoundary(point, polygons = osmBoundaryPolygons) {
  return polygons.some((polygon) => {
    if (!polygon.length || !pointInsidePolygon(point, polygon[0])) return false;
    return !polygon.slice(1).some((hole) => pointInsidePolygon(point, hole));
  });
}

function boundaryBounds(polygons) {
  const points = flattenBoundaryPoints(polygons);
  if (!points.length) return null;
  return {
    minLat: Math.min(...points.map((point) => point.lat)),
    maxLat: Math.max(...points.map((point) => point.lat)),
    minLon: Math.min(...points.map((point) => point.lon)),
    maxLon: Math.max(...points.map((point) => point.lon)),
  };
}

function boundaryToGeoJson(polygons = osmBoundaryPolygons) {
  const coordinates = polygons.map((polygon) => polygon.map((ring) => ring.map((point) => [point.lon, point.lat])));
  return polygons.length === 1
    ? { type: "Polygon", coordinates: coordinates[0] }
    : { type: "MultiPolygon", coordinates };
}

function removeOsmBoundaryHandles() {
  if (osmBoundaryHandleLayer) osmBoundaryHandleLayer.remove();
  osmBoundaryHandleLayer = null;
}

function savedOutline() {
  return osmBoundaryMetadata?.source === "gpx";
}

function parkMetadata(place, choices = place.choices || [place], manualIndex = -1) {
  return { name: place.name, osmType: place.osmType, osmId: place.osmId,
    choices, manualIndex, fullPark: place.priority <= 2 && place.coverage === 1 };
}

function manualPark() {
  return osmBoundaryMetadata?.choices?.[osmBoundaryMetadata.manualIndex];
}

function selectAreaBoundary() {
  const choices = osmBoundaryMetadata?.choices;
  const index = Number(elements.gpxBoundary.value);
  const park = choices?.[index === -1 ? 0 : index];
  if (!park) return;
  setOsmBoundary(park.boundary, parkMetadata(park, choices, index));
  rebuildAreaRoute();
}

function rebuildAreaRoute() {
  if (routeOptions().inside && (currentRoute.length || routeBuildInFlight || elements.patternNote.classList.contains("error"))) {
    void buildRoute();
  }
}

function useParkOutline() {
  return Boolean(savedOutline() || manualPark() || osmBoundaryEdited || osmBoundaryMetadata?.fullPark);
}

function routeBoundaryGeometry(points) {
  if (useParkOutline()) return boundaryToGeoJson();
  // Keep estimated coverage separate from park suggestions, map selection and PNG outlines.
  const {minLat, maxLat, minLon, maxLon} = boundaryBounds([[points]]);
  if (maxLon - minLon > 180) throw new Error("Split the GPX at the date line before using area patterns.");
  // Leave room for turns even on straight tracks.
  const dy = 25 / 111320;
  const dx = dy / Math.max(0.01, Math.cos((minLat + maxLat) * Math.PI / 360));
  const west = Math.max(-180, minLon - dx), east = Math.min(180, maxLon + dx);
  const south = Math.max(-90, minLat - dy), north = Math.min(90, maxLat + dy);
  return { type: "Polygon", coordinates: [[[west,south],[east,south],[east,north],[west,north],[west,south]]] };
}
function usesWalkingPaths(pattern) {
  return pattern === "trails" || pattern === "hybrid";
}
function routeOptions() {
  const pattern = elements.routePattern.value || "optimized";
  const trails = usesWalkingPaths(pattern);
  const sweep = pattern === "sweep" || pattern === "auto-sweep";
  const inside = elements.stayInside.checked && (sweep || trails || elements.coverArea.checked);
  const spacing = !inside || trails ? 0 : pattern === "auto-sweep" ? "auto" : Number(elements.sweepSpacing.value);
  return { pattern, spacing, inside, service: trails && elements.serviceLinks.checked,
    coverTrails: inside && pattern === "hybrid" && elements.coverArea.checked,
    water: inside && elements.avoidWater.checked,
    boundaryRevision: inside && useParkOutline() ? boundaryRevision : 0 };
}

let displayedParks = null;
function updateAreaControls() {
  const { pattern, spacing, inside } = routeOptions();
  elements.buildButton.textContent = pattern === "optimized" && !inside ? "Build optimized route" : "Build route";
  const choices = osmBoundaryMetadata?.choices;
  const select = elements.gpxBoundary;
  if (displayedParks !== choices) {
    displayedParks = choices;
    select.replaceChildren();
    const add = (value, text) => {
      const option = document.createElement("option");
      option.value = String(value);
      option.textContent = text;
      select.append(option);
    };
    add(-1, "Automatic");
    choices?.forEach((place, i) => {
      if (place.priority <= 2) add(i, `${place.coverageCount}/${place.coverageTotal} inside · ${place.name}`);
    });
  }
  select.value = String(osmBoundaryMetadata?.manualIndex ?? -1);
  select.hidden = elements.gpxBoundaryLabel.hidden = !choices?.some(place => place.priority <= 2);
  const checking = pendingLookup?.id === lookupRequestId;
  select.disabled = checking || osmBoundaryEditMode;
  const park = manualPark();
  const note = elements.gpxAreaNote;
  note.hidden = !elements.coordinates.value.trim() && !inside;
  if (osmBoundaryEdited) note.textContent = "Area patterns use your edited outline. Points outside it are skipped.";
  else if (savedOutline()) note.textContent = "Area patterns use the outline saved in the GPX.";
  else if (checking) note.textContent = "Checking OpenStreetMap for a park covering all points…";
  else if (park) {
    const outside = park.coverageTotal - park.coverageCount;
    note.textContent = `Area patterns use ${park.name}.` + (outside
      ? ` ${outside} outside point${outside === 1 ? "" : "s"} will stay in your list but be skipped on the route.` : "");
  } else if (osmBoundaryMetadata?.fullPark) note.textContent = `Area patterns use the OSM boundary of ${osmBoundaryMetadata.name}.`;
  else if (!select.hidden) note.textContent = "Choose a park above or keep Automatic to use the rectangle around your points.";
  else note.textContent = "Area patterns use a rectangle around your points with a 25 m margin." +
    (nameLookupEnabled() ? "" : " Enable name lookup to find parks.");
  for (const option of [elements.trailsOption, elements.hybridOption, elements.autoSweepOption, elements.sweepOption]) option.disabled = false;
  elements.routeLimits.hidden = !inside;
  elements.serviceControl.hidden = !usesWalkingPaths(pattern);
  elements.coverageControl.hidden = ["trails", "sweep", "auto-sweep"].includes(pattern);
  elements.coverageHint.textContent = pattern === "hybrid"
    ? "Include mapped paths with no target points. Dead ends may require backtracking."
    : "Include areas with no target points.";
  elements.sweepOptions.hidden = !spacing || spacing === "auto";
}

function updateOsmBoundaryControls() {
  updateAreaControls();
  const available = osmBoundaryPolygons.length > 0;
  elements.boundaryTools.hidden = !available;
  elements.editOsmBoundary.textContent = osmBoundaryEditMode ? "✓ Finish editing" : "Edit OSM boundary";
  elements.resetOsmBoundary.hidden = !available || !osmBoundaryEdited || osmBoundaryEditMode;
}

function drawOsmBoundary() {
  if (osmBoundaryLayer) osmBoundaryLayer.remove();
  osmBoundaryLayer = null;
  if (!osmBoundaryPolygons.length) return;
  osmBoundaryLayer = L.geoJSON(boundaryToGeoJson(), {
    interactive: false,
    style: { color: "#5b52ff", weight: 4, opacity: 0.95, fillColor: "#6c63ff", fillOpacity: 0.09 },
  }).addTo(map);
  if (routeLayer) routeLayer.bringToFront();
  if (markerLayer) markerLayer.eachLayer((layer) => layer.bringToFront?.());
}

function finishOsmBoundaryEditing() {
  if (!osmBoundaryEditMode) return;
  osmBoundaryEditMode = false;
  removeOsmBoundaryHandles();
  map.getContainer().classList.remove("osm-boundary-edit-active");
  elements.mapAddHint.hidden = true;
  updateOsmBoundaryControls();
  showStatus("Boundary editing finished. Area patterns and PNG exports use the adjusted outline.");
}

function setOsmBoundary(polygons, metadata = null) {
  finishOsmBoundaryEditing();
  osmBoundaryOriginal = cloneBoundaryPolygons(polygons);
  osmBoundaryPolygons = cloneBoundaryPolygons(polygons);
  osmBoundaryEdited = false;
  boundaryRevision += 1;
  osmBoundaryMetadata = metadata;
  drawOsmBoundary();
  updateOsmBoundaryControls();
}

function clearOsmBoundary() {
  finishOsmBoundaryEditing();
  osmBoundaryOriginal = [];
  osmBoundaryPolygons = [];
  osmBoundaryEdited = false;
  boundaryRevision += 1;
  osmBoundaryMetadata = null;
  if (osmBoundaryLayer) osmBoundaryLayer.remove();
  osmBoundaryLayer = null;
  updateOsmBoundaryControls();
}

function drawOsmBoundaryHandles() {
  removeOsmBoundaryHandles();
  osmBoundaryHandleLayer = L.layerGroup().addTo(map);
  osmBoundaryPolygons.forEach((polygon) => polygon.forEach((ring) => {
    const lastIsClosure = ring.length > 1
      && ring[0].lat === ring[ring.length - 1].lat && ring[0].lon === ring[ring.length - 1].lon;
    const editableLength = lastIsClosure ? ring.length - 1 : ring.length;
    for (let vertexIndex = 0; vertexIndex < editableLength; vertexIndex += 1) {
      const point = ring[vertexIndex];
      const marker = L.marker([point.lat, point.lon], {
        icon: L.divIcon({ className: "osm-boundary-handle", html: "<span></span>", iconSize: [11, 11], iconAnchor: [5.5, 5.5] }),
        draggable: true, autoPan: true, bubblingMouseEvents: false, zIndexOffset: 2000,
      });
      const updateVertex = (event) => {
        const latLng = event.target.getLatLng();
        ring[vertexIndex] = { lat: latLng.lat, lon: latLng.lng };
        if (lastIsClosure && vertexIndex === 0) ring[ring.length - 1] = { ...ring[0] };
        osmBoundaryEdited = true;
        boundaryRevision += 1;
        drawOsmBoundary();
      };
      marker.on("drag", updateVertex);
      marker.on("dragend", updateVertex);
      marker.addTo(osmBoundaryHandleLayer);
    }
  }));
}

function startOsmBoundaryEditing() {
  if (!osmBoundaryPolygons.length) return;
  if (routeBuildInFlight) cancelRouteBuild();
  setMapAddMode(false);
  osmBoundaryEditMode = true;
  map.getContainer().classList.add("osm-boundary-edit-active");
  elements.mapAddHint.hidden = false;
  elements.mapAddHint.textContent = "Drag the purple boundary handles · then Finish editing";
  drawOsmBoundaryHandles();
  updateOsmBoundaryControls();
  showStatus("Drag any purple vertex to adjust the OSM boundary.");
}

function resetOsmBoundary() {
  if (!osmBoundaryOriginal.length) return;
  finishOsmBoundaryEditing();
  osmBoundaryPolygons = cloneBoundaryPolygons(osmBoundaryOriginal);
  osmBoundaryEdited = false;
  drawOsmBoundary();
  updateOsmBoundaryControls();
  boundaryRevision += 1;
  showStatus("The original OSM boundary was restored.");
  rebuildAreaRoute();
}

function parseCoordinates(text) {
  const trimmedText = text.trim();
  if (looksLikeXmlCoordinates(trimmedText)) {
    return parseGpxXml(trimmedText);
  }

  const points = [];
  const seen = new Map();
  const issues = [];
  let duplicates = 0;

  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line) return;
    const unwrapped = line.replace(/^[\[(]\s*/, "").replace(/\s*[\])]$/, "");
    const parts = unwrapped.split(/\s*(?:,|;|\t)\s*|\s+/).filter(Boolean);
    const [lat, lon] = parts.map(Number);
    let message;
    if (parts.length !== 2) message = "Enter one latitude, longitude pair.";
    else if (!Number.isFinite(lat)) message = "Latitude must be a number.";
    else if (!Number.isFinite(lon)) message = "Longitude must be a number.";
    else if (Math.abs(lat) > 90) message = "Latitude must be between −90 and 90.";
    else if (Math.abs(lon) > 180) message = "Longitude must be between −180 and 180.";
    if (message) {
      issues.push({ line: index + 1, kind: "error", message });
      return;
    }
    const key = `${lat},${lon}`;
    if (seen.has(key)) {
      issues.push({ line: index + 1, kind: "duplicate", message: `Duplicate of line ${seen.get(key)}. Counted once.` });
      duplicates += 1;
      return;
    }
    seen.set(key, index + 1);
    points.push({ lat, lon });
  });

  const first = issues.find((item) => item.kind === "error");
  if (first) {
    const error = new Error(`Line ${first.line} · ${first.message}`);
    error.issues = issues;
    error.validCount = points.length;
    throw error;
  }
  if (!points.length) throw new Error("Enter at least one coordinate.");
  return { points, duplicates, issues };
}

function looksLikeXmlCoordinates(text) {
  return /^\s*</.test(text) || /<(?:\w+:)?(?:gpx|wpt|rtept|trkpt)\b/i.test(text);
}

function parseGpxXml(text) {
  const documentNode = new DOMParser().parseFromString(text, "application/xml");
  if (documentNode.querySelector("parsererror")) throw new Error("The file contains invalid GPX/XML.");

  const allElements = Array.from(documentNode.getElementsByTagName("*"));
  const boundaryTracks = allElements.filter((element) => element.localName === "trk"
    && element.getElementsByTagNameNS("urn:gpx-route-creator:boundary:1", "boundary").length);
  const boundaryTrackSet = new Set(boundaryTracks);
  const usablePointElements = allElements.filter((element) => {
    if (!["wpt", "rtept", "trkpt"].includes((element.localName || element.nodeName).toLowerCase())) return false;
    for (let parent = element.parentNode; parent; parent = parent.parentNode) {
      if (boundaryTrackSet.has(parent)) return false;
    }
    return true;
  });
  const elementsByPointType = (type) => usablePointElements.filter((element) =>
    (element.localName || element.nodeName).toLowerCase() === type
  );
  const waypointElements = elementsByPointType("wpt");
  const routePointElements = elementsByPointType("rtept");
  const trackPointElements = elementsByPointType("trkpt");
  const pointElements = waypointElements.length
    ? waypointElements
    : routePointElements.length ? routePointElements : trackPointElements;
  if (!pointElements.length) throw new Error("No GPX waypoints, route points, or track points were found.");

  const coordinateText = pointElements.map((element) => {
    const lat = element.getAttribute("lat");
    const lon = element.getAttribute("lon");
    if (lat === null || lon === null) throw new Error("A GPX point is missing its lat or lon attribute.");
    return `${lat},${lon}`;
  }).join("\n");
  const parsed = parseCoordinates(coordinateText);

  const namedContainer = allElements.find((element) =>
    ["metadata", "trk", "rte"].includes((element.localName || element.nodeName).toLowerCase())
    && Array.from(element.children).some((child) => (child.localName || child.nodeName).toLowerCase() === "name")
  );
  const metadataName = namedContainer
    ? Array.from(namedContainer.children).find((element) => (element.localName || element.nodeName).toLowerCase() === "name")?.textContent?.trim() || ""
    : "";
  const importedBoundaries = new Map();
  for (const track of boundaryTracks) {
    const marker = track.getElementsByTagNameNS("urn:gpx-route-creator:boundary:1", "boundary")[0];
    const ringIndex = Number(marker.getAttribute("ring"));
    const polygonId = marker.getAttribute("polygon");
    if (!Number.isInteger(ringIndex) || ringIndex < 0 || ringIndex > 1000) throw new Error("Invalid GPX boundary ring.");
    const points = Array.from(track.getElementsByTagName("*")).filter((element) => element.localName === "trkpt");
    const ring = parseCoordinates(points.map((point) => `${point.getAttribute("lat")},${point.getAttribute("lon")}`).join("\n")).points;
    if (ring.length < 3) throw new Error("A GPX boundary needs at least three different points.");
    ring.push({ ...ring[0] });
    if (!importedBoundaries.has(polygonId)) importedBoundaries.set(polygonId, []);
    importedBoundaries.get(polygonId)[ringIndex] = ring;
  }
  const boundaryPolygons = [...importedBoundaries.values()];
  if (boundaryPolygons.some((polygon) => !polygon[0])) throw new Error("A GPX boundary is missing its outer ring.");
  return {
    ...parsed,
    metadataName,
    kind: "GPX",
    boundaryPolygons: boundaryPolygons.map((polygon) => polygon.filter(Boolean)),
    ignoredTrackpoints: pointElements === trackPointElements ? 0 : trackPointElements.length,
  };
}

function parseImportedFile(text) {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("This file is empty. Choose a GPX or TXT file with points.");

  if (looksLikeXmlCoordinates(trimmed)) return parseGpxXml(trimmed);

  return { ...parseCoordinates(trimmed), metadataName: "", kind: "TXT" };
}

function haversineMeters(a, b) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const lat1 = radians(a.lat);
  const lat2 = radians(b.lat);
  const dLat = lat2 - lat1;
  const dLon = radians(b.lon - a.lon);
  const value = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(value)));
}

function routeDistance(route) {
  let total = 0;
  for (let index = 1; index < route.length; index += 1) {
    total += haversineMeters(route[index - 1], route[index]);
  }
  if (route.length > 1) total += haversineMeters(route[route.length - 1], route[0]);
  return total;
}

function wrappedLongitudeDelta(degrees) {
  return ((degrees + 540) % 360) - 180;
}

function pointToSegmentMeters(point, start, end) {
  if (start.lat === end.lat && start.lon === end.lon) return haversineMeters(point, start);
  const referenceLat = (start.lat + end.lat + point.lat) / 3 * Math.PI / 180;
  const latitudeScale = EARTH_RADIUS_METERS * Math.PI / 180;
  const longitudeScale = latitudeScale * Math.max(1e-9, Math.cos(referenceLat));
  const segmentX = wrappedLongitudeDelta(end.lon - start.lon) * longitudeScale;
  const segmentY = (end.lat - start.lat) * latitudeScale;
  const pointX = wrappedLongitudeDelta(point.lon - start.lon) * longitudeScale;
  const pointY = (point.lat - start.lat) * latitudeScale;
  const lengthSquared = segmentX ** 2 + segmentY ** 2;
  const position = Math.max(0, Math.min(1, (pointX * segmentX + pointY * segmentY) / lengthSquared));
  return Math.hypot(pointX - position * segmentX, pointY - position * segmentY);
}

function routeCoversTargets(route, targets, toleranceMeters) {
  if (!route.length) return false;
  if (route.length === 1) {
    return targets.every((point) => haversineMeters(point, route[0]) <= toleranceMeters + 0.05);
  }
  return targets.every((point) => route.some((start, index) =>
    pointToSegmentMeters(point, start, route[(index + 1) % route.length]) <= toleranceMeters + 0.05));
}

function simplifyRouteForTolerance(orderedRoute, targets, toleranceMeters) {
  const tolerance = Number(toleranceMeters);
  if (!(tolerance > 0) || orderedRoute.length < 2) return [...orderedRoute];
  const route = orderedRoute.map((point, id) => ({ point, id }));
  const coverageCounts = new Int32Array(targets.length);
  const segmentCoverage = new Map();
  const segmentKey = (start, end) => `${start.id}:${end.id}`;
  const measureSegment = (start, end) => {
    const covered = new Uint8Array(targets.length);
    targets.forEach((target, index) => {
      if (pointToSegmentMeters(target, start.point, end.point) <= tolerance + 0.05) covered[index] = 1;
    });
    return covered;
  };
  const addSegment = (start, end, covered = measureSegment(start, end)) => {
    segmentCoverage.set(segmentKey(start, end), covered);
    for (let index = 0; index < covered.length; index += 1) coverageCounts[index] += covered[index];
  };
  for (let index = 0; index < route.length; index += 1) addSegment(route[index], route[(index + 1) % route.length]);

  let changed = true;
  while (changed && route.length > 1) {
    changed = false;
    const candidates = route.map((node, index) => {
      const previous = route[(index - 1 + route.length) % route.length];
      const next = route[(index + 1) % route.length];
      return { node, saving: haversineMeters(previous.point, node.point)
        + haversineMeters(node.point, next.point) - haversineMeters(previous.point, next.point) };
    }).sort((first, second) => second.saving - first.saving);

    for (const { node } of candidates) {
      if (route.length <= 1) break;
      const index = route.indexOf(node);
      if (index < 0) continue;
      const previous = route[(index - 1 + route.length) % route.length];
      const next = route[(index + 1) % route.length];
      const beforeCoverage = segmentCoverage.get(segmentKey(previous, node));
      const afterCoverage = segmentCoverage.get(segmentKey(node, next));
      const replacementCoverage = measureSegment(previous, next);
      let safe = true;
      for (let targetIndex = 0; targetIndex < targets.length; targetIndex += 1) {
        if (coverageCounts[targetIndex] - beforeCoverage[targetIndex] - afterCoverage[targetIndex]
          + replacementCoverage[targetIndex] <= 0) {
          safe = false;
          break;
        }
      }
      if (!safe) continue;

      segmentCoverage.delete(segmentKey(previous, node));
      segmentCoverage.delete(segmentKey(node, next));
      for (let targetIndex = 0; targetIndex < targets.length; targetIndex += 1) {
        coverageCounts[targetIndex] += replacementCoverage[targetIndex]
          - beforeCoverage[targetIndex] - afterCoverage[targetIndex];
      }
      segmentCoverage.set(segmentKey(previous, next), replacementCoverage);
      route.splice(index, 1);
      changed = true;
    }
  }
  const simplified = route.map(({ point }) => point);
  return routeCoversTargets(simplified, targets, tolerance) ? simplified : [...orderedRoute];
}

function distanceMatrix(points) {
  const distances = Array.from({ length: points.length }, () => new Float64Array(points.length));
  for (let first = 0; first < points.length; first += 1) {
    for (let second = first + 1; second < points.length; second += 1) {
      const distance = haversineMeters(points[first], points[second]);
      distances[first][second] = distance;
      distances[second][first] = distance;
    }
  }
  return distances;
}

function heuristicStartIndexes(distances) {
  const count = distances.length;
  if (count <= FULL_HEURISTIC_START_LIMIT) return Array.from({ length: count }, (_, index) => index);
  const starts = [];
  const orderedSeedCount = Math.floor(LARGE_ROUTE_SEED_LIMIT / 2);
  for (let seed = 0; seed < orderedSeedCount; seed += 1) {
    const index = Math.floor(seed * count / orderedSeedCount);
    if (!starts.includes(index)) starts.push(index);
  }
  const nearestStartDistance = new Float64Array(count);
  nearestStartDistance.fill(Infinity);
  starts.forEach((start) => {
    for (let index = 0; index < count; index += 1) {
      if (distances[start][index] < nearestStartDistance[index]) nearestStartDistance[index] = distances[start][index];
    }
  });
  while (starts.length < Math.min(count, LARGE_ROUTE_SEED_LIMIT)) {
    let farthest = -1;
    for (let index = 0; index < count; index += 1) {
      if (!starts.includes(index) && (farthest < 0 || nearestStartDistance[index] > nearestStartDistance[farthest])) farthest = index;
    }
    if (farthest < 0) break;
    starts.push(farthest);
    for (let index = 0; index < count; index += 1) {
      if (distances[farthest][index] < nearestStartDistance[index]) nearestStartDistance[index] = distances[farthest][index];
    }
  }
  return starts;
}

function perturbClosedRoute(route, variant) {
  const shift = Math.floor((variant + 1) * route.length / 17) % route.length;
  const rotated = route.slice(shift).concat(route.slice(0, shift));
  const quarter = Math.max(1, Math.floor(rotated.length / 4));
  return rotated.slice(0, quarter)
    .concat(rotated.slice(quarter * 2, quarter * 3))
    .concat(rotated.slice(quarter, quarter * 2))
    .concat(rotated.slice(quarter * 3));
}

function routeDistanceIndexes(route, distances) {
  let total = 0;
  for (let index = 1; index < route.length; index += 1) {
    total += distances[route[index - 1]][route[index]];
  }
  if (route.length > 1) total += distances[route[route.length - 1]][route[0]];
  return total;
}

function openRouteDistanceIndexes(route, distances) {
  let total = 0;
  for (let index = 1; index < route.length; index += 1) {
    total += distances[route[index - 1]][route[index]];
  }
  return total;
}

function exactOpenRoute(distances) {
  const count = distances.length;
  const stateCount = 1 << count;
  const costs = new Float64Array(stateCount * count);
  costs.fill(Infinity);
  const parents = new Int16Array(stateCount * count);
  parents.fill(-2);

  for (let point = 0; point < count; point += 1) {
    const offset = (1 << point) * count + point;
    costs[offset] = 0;
    parents[offset] = -1;
  }
  for (let mask = 1; mask < stateCount; mask += 1) {
    for (let last = 0; last < count; last += 1) {
      const currentCost = costs[mask * count + last];
      if (!Number.isFinite(currentCost)) continue;
      for (let next = 0; next < count; next += 1) {
        const bit = 1 << next;
        if (mask & bit) continue;
        const nextMask = mask | bit;
        const newCost = currentCost + distances[last][next];
        const offset = nextMask * count + next;
        if (newCost < costs[offset]) {
          costs[offset] = newCost;
          parents[offset] = last;
        }
      }
    }
  }
  const fullMask = stateCount - 1;
  let last = 0;
  for (let point = 1; point < count; point += 1) {
    if (costs[fullMask * count + point] < costs[fullMask * count + last]) last = point;
  }
  const reversed = [];
  let mask = fullMask;
  while (last !== -1) {
    reversed.push(last);
    const previous = parents[mask * count + last];
    mask ^= 1 << last;
    last = previous;
  }
  return reversed.reverse();
}

function exactClosedRoute(distances) {
  const count = distances.length;
  const stateCount = 1 << count;
  const costs = new Float64Array(stateCount * count);
  costs.fill(Infinity);
  const parents = new Int16Array(stateCount * count);
  parents.fill(-2);

  costs[count] = 0;
  parents[count] = -1;

  for (let mask = 1; mask < stateCount; mask += 1) {
    for (let last = 0; last < count; last += 1) {
      const currentCost = costs[mask * count + last];
      if (!Number.isFinite(currentCost)) continue;
      for (let next = 0; next < count; next += 1) {
        const bit = 1 << next;
        if (mask & bit) continue;
        const nextMask = mask | bit;
        const newCost = currentCost + distances[last][next];
        const offset = nextMask * count + next;
        if (newCost < costs[offset]) {
          costs[offset] = newCost;
          parents[offset] = last;
        }
      }
    }
  }

  const fullMask = stateCount - 1;
  let last = 1;
  let bestClosedCost = costs[fullMask * count + last] + distances[last][0];
  for (let point = 2; point < count; point += 1) {
    const closedCost = costs[fullMask * count + point] + distances[point][0];
    if (closedCost < bestClosedCost) {
      last = point;
      bestClosedCost = closedCost;
    }
  }
  const reversed = [];
  let mask = fullMask;
  while (last !== -1) {
    reversed.push(last);
    const previous = parents[mask * count + last];
    mask ^= 1 << last;
    last = previous;
  }
  return reversed.reverse();
}

function nearestNeighbor(distances, startIndex) {
  const remaining = new Set(distances.map((_, index) => index));
  remaining.delete(startIndex);
  const route = [startIndex];
  while (remaining.size) {
    const last = route[route.length - 1];
    let next = null;
    let best = Infinity;
    remaining.forEach((candidate) => {
      const distance = distances[last][candidate];
      if (distance < best) {
        best = distance;
        next = candidate;
      }
    });
    route.push(next);
    remaining.delete(next);
  }
  return route;
}

function cheapestInsertion(distances, startIndex, farthestFirst) {
  const remaining = new Set(distances.map((_, index) => index));
  remaining.delete(startIndex);
  let first = null;
  remaining.forEach((candidate) => {
    if (first === null || (farthestFirst
      ? distances[startIndex][candidate] > distances[startIndex][first]
      : distances[startIndex][candidate] < distances[startIndex][first])) first = candidate;
  });
  const route = [startIndex, first];
  remaining.delete(first);
  while (remaining.size) {
    let best = null;
    remaining.forEach((point) => {
      for (let after = 0; after < route.length; after += 1) {
        const next = route[(after + 1) % route.length];
        const delta = distances[route[after]][point] + distances[point][next]
          - distances[route[after]][next];
        if (!best || delta < best.delta) best = { delta, point, after };
      }
    });
    route.splice(best.after + 1, 0, best.point);
    remaining.delete(best.point);
  }
  return route;
}

function improveTwoOpt(route, distances) {
  let anyChange = false;
  let improved = true;
  let passes = 0;
  const maxPasses = route.length > FULL_HEURISTIC_START_LIMIT ? LARGE_ROUTE_TWO_OPT_PASSES : Infinity;
  while (improved && passes < maxPasses) {
    passes += 1;
    improved = false;
    for (let first = 1; first < route.length - 1; first += 1) {
      for (let last = first; last < route.length; last += 1) {
        const previous = route[first - 1];
        const next = route[(last + 1) % route.length];
        const oldDistance = distances[previous][route[first]] + distances[route[last]][next];
        const newDistance = distances[previous][route[last]] + distances[route[first]][next];
        if (newDistance + 0.000001 < oldDistance) {
          for (let left = first, right = last; left < right; left += 1, right -= 1) {
            [route[left], route[right]] = [route[right], route[left]];
          }
          improved = true;
          anyChange = true;
        }
      }
    }
  }
  return anyChange;
}

function relocatePoints(route, distances) {
  let anyChange = false;
  let moves = 0;
  const maxMoves = route.length > FULL_HEURISTIC_START_LIMIT ? LARGE_ROUTE_RELOCATION_LIMIT : Infinity;
  while (moves < maxMoves) {
    let bestDelta = 0;
    let bestMove = null;
    for (let index = 1; index < route.length; index += 1) {
      const point = route[index];
      const reduced = route.slice(0, index).concat(route.slice(index + 1));
      const previous = route[index - 1];
      const next = route[(index + 1) % route.length];
      const removalDelta = distances[previous][next]
        - distances[previous][point] - distances[point][next];
      for (let slot = 1; slot <= reduced.length; slot += 1) {
        const before = reduced[slot - 1];
        const after = reduced[slot % reduced.length];
        const insertionDelta = distances[before][point] + distances[point][after]
          - distances[before][after];
        const delta = removalDelta + insertionDelta;
        if (delta + 1e-9 < bestDelta) {
          bestDelta = delta;
          bestMove = { index, slot };
        }
      }
    }
    if (!bestMove) return anyChange;
    const [point] = route.splice(bestMove.index, 1);
    route.splice(bestMove.slot, 0, point);
    anyChange = true;
    moves += 1;
  }
  return anyChange;
}

function improveRoute(candidate, distances) {
  const route = [...candidate];
  const maxRounds = route.length > FULL_HEURISTIC_START_LIMIT ? 2 : Infinity;
  for (let round = 0; round < maxRounds; round += 1) {
    improveTwoOpt(route, distances);
    if (!relocatePoints(route, distances)) return route;
  }
  return route;
}

function bestHeuristicClosedRoute(distances, reportProgress = null) {
  const startIndexes = heuristicStartIndexes(distances);
  const nearest = [];
  startIndexes.forEach((start, index) => {
    nearest.push(nearestNeighbor(distances, start));
    if (reportProgress) reportProgress(18 + Math.round((index + 1) / startIndexes.length * 22), "Comparing starting points…");
  });
  nearest.sort((a, b) => routeDistanceIndexes(a, distances) - routeDistanceIndexes(b, distances));
  const largeRoute = distances.length > FULL_HEURISTIC_START_LIMIT;
  const candidates = nearest.slice(0, Math.min(largeRoute ? LARGE_ROUTE_CANDIDATE_LIMIT : 24, nearest.length));
  const starts = [];
  candidates.slice(0, 8).forEach((route) => {
    [route[0], route[route.length - 1]].forEach((point) => {
      if (!starts.includes(point)) starts.push(point);
    });
  });
  if (!largeRoute) starts.forEach((start) => {
      candidates.push(cheapestInsertion(distances, start, false));
      candidates.push(cheapestInsertion(distances, start, true));
    });
  else candidates.slice(0, 4).forEach((route, routeIndex) => {
    candidates.push(perturbClosedRoute(route, routeIndex * 2));
    candidates.push(perturbClosedRoute(route, routeIndex * 2 + 1));
  });
  const improved = candidates.map((route, index) => {
    const result = improveRoute(route, distances);
    if (reportProgress) reportProgress(42 + Math.round((index + 1) / candidates.length * 48), "Shortening the route…");
    return result;
  });
  return improved.reduce((best, route) => routeDistanceIndexes(route, distances) < routeDistanceIndexes(best, distances) ? route : best);
}

function preferredOpenRoute(distances) {
  if (distances.length <= EXACT_OPTIMIZATION_LIMIT) return exactOpenRoute(distances);
  return heuristicStartIndexes(distances).map((start) => nearestNeighbor(distances, start))
    .reduce((best, route) => openRouteDistanceIndexes(route, distances) < openRouteDistanceIndexes(best, distances) ? route : best);
}

function optimizeRoute(points) {
  if (points.length < 3) return [...points];
  const distances = distanceMatrix(points);
  const indexes = points.length <= EXACT_OPTIMIZATION_LIMIT
    ? exactClosedRoute(distances)
    : bestHeuristicClosedRoute(distances);
  const openGuide = preferredOpenRoute(distances);
  const anchor = indexes.indexOf(openGuide[0]);
  const forward = indexes.slice(anchor).concat(indexes.slice(0, anchor));
  const reverse = [forward[0], ...forward.slice(1).reverse()];
  const selected = distances[forward[1]][openGuide[1]] <= distances[reverse[1]][openGuide[1]]
    ? forward : reverse;
  return selected.map((index) => points[index]);
}

function optimizeRouteAsync(points, reportProgress = null) {
  if (points.length <= FULL_HEURISTIC_START_LIMIT) {
    return Promise.resolve(optimizeRoute(points));
  }
  if (typeof Worker === "undefined") {
    return Promise.reject(new Error("This route is too large for this browser to optimize without a Web Worker. Try a smaller route or enable worker support."));
  }
  const workerSource = `
    "use strict";
    const EARTH_RADIUS_METERS = ${EARTH_RADIUS_METERS};
    const FULL_HEURISTIC_START_LIMIT = ${FULL_HEURISTIC_START_LIMIT};
    const LARGE_ROUTE_SEED_LIMIT = ${LARGE_ROUTE_SEED_LIMIT};
    const LARGE_ROUTE_CANDIDATE_LIMIT = ${LARGE_ROUTE_CANDIDATE_LIMIT};
    const LARGE_ROUTE_TWO_OPT_PASSES = ${LARGE_ROUTE_TWO_OPT_PASSES};
    const LARGE_ROUTE_RELOCATION_LIMIT = ${LARGE_ROUTE_RELOCATION_LIMIT};
    ${haversineMeters.toString()}
    ${distanceMatrix.toString()}
    ${heuristicStartIndexes.toString()}
    ${perturbClosedRoute.toString()}
    ${routeDistanceIndexes.toString()}
    ${openRouteDistanceIndexes.toString()}
    ${nearestNeighbor.toString()}
    ${improveTwoOpt.toString()}
    ${relocatePoints.toString()}
    ${improveRoute.toString()}
    ${bestHeuristicClosedRoute.toString()}
    self.onmessage = ({ data: points }) => {
      try {
        self.postMessage({ type: "progress", percent: 8, stage: "Measuring distances…" });
        const distances = distanceMatrix(points);
        self.postMessage({ type: "progress", percent: 18, stage: "Comparing starting points…" });
        const indexes = bestHeuristicClosedRoute(distances, (percent, stage) => self.postMessage({ type: "progress", percent, stage }));
        self.postMessage({ type: "progress", percent: 93, stage: "Choosing the best route…" });
        const openGuide = heuristicStartIndexes(distances).map((start) => nearestNeighbor(distances, start))
          .reduce((best, route) => openRouteDistanceIndexes(route, distances) < openRouteDistanceIndexes(best, distances) ? route : best);
        self.postMessage({ type: "progress", percent: 98, stage: "Finalizing the route…" });
        const anchor = indexes.indexOf(openGuide[0]);
        const forward = indexes.slice(anchor).concat(indexes.slice(0, anchor));
        const reverse = [forward[0], ...forward.slice(1).reverse()];
        self.postMessage({ type: "result", indexes: distances[forward[1]][openGuide[1]] <= distances[reverse[1]][openGuide[1]] ? forward : reverse });
      } catch (error) {
        self.postMessage({ error: error.message || String(error) });
      }
    };
  `;
  const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(workerUrl);
    } catch (error) {
      URL.revokeObjectURL(workerUrl);
      reject(new Error(error.message || "Route optimization worker could not start."));
      return;
    }
    const job = { worker, cancelled: false, settled: false };
    activeOptimization = job;
    const cleanup = () => {
      worker.terminate();
      URL.revokeObjectURL(workerUrl);
      if (activeOptimization === job) activeOptimization = null;
    };
    job.cleanup = cleanup;
    job.cancel = () => {
      if (job.cancelled || job.settled) return;
      job.cancelled = true;
      cleanup();
      job.settled = true;
      reject(new Error("Route optimization cancelled."));
    };
    worker.onmessage = ({ data }) => {
      if (job.cancelled) return;
      if (data?.type === "progress") {
        if (reportProgress) reportProgress(data.percent, data.stage);
        return;
      }
      cleanup();
      job.settled = true;
      if (data?.error) reject(new Error(data.error));
      else if (!Array.isArray(data?.indexes)) reject(new Error("Route optimization returned an invalid result."));
      else resolve(data.indexes.map((index) => points[index]));
    };
    worker.onerror = (event) => {
      if (job.cancelled) return;
      cleanup();
      job.settled = true;
      reject(new Error(event.message || "Route optimization worker failed."));
    };
    worker.postMessage(points);
  });
}

function showOptimizationProgress(percent, stage) {
  clearTimeout(optimizationProgressTimer);
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  elements.optimizationProgress.hidden = false;
  elements.optimizationStage.textContent = stage;
  elements.optimizationPercent.textContent = `${value}%`;
  elements.optimizationFill.style.width = `${value}%`;
  elements.optimizationTrack.setAttribute("aria-valuenow", String(value));
}

function hideOptimizationProgress() {
  clearTimeout(optimizationProgressTimer);
  optimizationProgressTimer = null;
  elements.optimizationProgress.hidden = true;
}

function finishOptimizationProgress(stage = "Route ready") {
  showOptimizationProgress(100, stage);
  optimizationProgressTimer = setTimeout(() => { elements.optimizationProgress.hidden = true; }, 1400);
}

let statusSource = "";
function showStatus(message, error = false, source = "") {
  statusSource = source;
  elements.statusText.textContent = message;
  elements.status.classList.toggle("error", error);
}

function getInputPoints() {
  try {
    const parsed = parseCoordinates(elements.coordinates.value);
    if (parsed.kind === "GPX") {
      elements.coordinates.value = parsed.points.map((point) => `${formatNumber(point.lat)},${formatNumber(point.lon)}`).join("\n");
      if (parsed.boundaryPolygons?.length && !savedOutline()) setOsmBoundary(parsed.boundaryPolygons, { source: "gpx" });
      if (!elements.parkName.value.trim() && parsed.metadataName) setExplicitTitle(parsed.metadataName, "imported");
      const duplicateText = parsed.duplicates ? ` ${parsed.duplicates} duplicate(s) removed.` : "";
      const ignoredTrackText = parsed.ignoredTrackpoints ? ` ${parsed.ignoredTrackpoints} trackpoint(s) ignored.` : "";
      elements.importNote.textContent = `GPX extracted: ${parsed.points.length} coordinates.${duplicateText}${ignoredTrackText}`;
      elements.importNote.classList.remove("error");
    }
    return parsed;
  } catch (error) {
    showStatus(error.message, true);
    throw error;
  }
}

function updateFooter() {
  elements.footerName.textContent = elements.parkName.value.trim() || "Unnamed route";
  const sourceCount = routeTargets.length || currentRoute.length || inputPreviewPoints.length;
  const passDistance = readRouteTolerance();
  elements.footerPoints.textContent = String(sourceCount);
  elements.footerPassDistance.textContent = Number.isFinite(passDistance) ? String(passDistance) : "—";
  elements.footerWaypoints.textContent = String(gpxWaypointCount(currentRoute));
  elements.footerDistance.textContent = currentRoute.length
    ? (routeDistance(currentRoute) / 1000).toFixed(2)
    : inputPreviewPoints.length ? "—" : "0.00";
}

function routePointRole(point, route = currentRoute) {
  if (missedTargets.has(point)) return "missed";
  if (point === route[0]) return "start";
  if (route.length > 1 && point === route[route.length - 1]) return "finish";
  return "route";
}

function showPointEditingHint() {
  elements.mapAddHint.textContent = phoneLayout?.matches
    ? "Tap the map to add a point. Tap a pin to remove it."
    : "Click map to add · click a marker to remove";
  showStatus(phoneLayout?.matches ? elements.mapAddHint.textContent
    : "Click anywhere on the map to add one or more points.", false, "point-edit");
}

function setMapAddMode(active) {
  if (active && osmBoundaryEditMode) finishOsmBoundaryEditing();
  mapAddMode = active && !elements.mapAddButton.hidden;
  elements.mapAddButton.classList.toggle("is-active", mapAddMode);
  elements.mapAddButton.textContent = mapAddMode ? "✓ Finish editing" : "✎ Edit points";
  map.getContainer().classList.toggle("map-add-active", mapAddMode);
  elements.mapAddHint.hidden = !mapAddMode;
  if (mapAddMode) showPointEditingHint();
}

function drawPendingMapPoints() {
  pendingMarkerLayer.clearLayers();
  pendingMapPoints.forEach((point, index) => {
    const formatted = `${point.lat.toFixed(6)},${point.lon.toFixed(6)}`;
    const marker = L.circleMarker([point.lat, point.lon], {
      radius: 8,
      color: "#20202a",
      weight: 2,
      fillColor: "#c9f75d",
      fillOpacity: 1,
      bubblingMouseEvents: false,
    }).bindTooltip(`New point ${index + 1}<br>${formatted}<br>Click to remove`);
    marker.on("click", () => {
      if (mapAddMode) showRemovePointPopup(point);
    });
    marker.addTo(pendingMarkerLayer);
  });
}

function clearPendingMapPoints() {
  pendingMapPoints = [];
  pendingMarkerLayer.clearLayers();
}

function showRemovePointPopup(point) {
  if (!mapAddMode) return;
  const content = document.createElement("div");
  content.className = "remove-point-popup";
  const label = document.createElement("span");
  label.textContent = `${point.lat.toFixed(6)}, ${point.lon.toFixed(6)}`;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "× Remove point";
  button.addEventListener("click", () => removeCoordinatePoint(point));
  content.append(label, button);
  L.popup({ closeButton: true, offset: [0, -8] })
    .setLatLng([point.lat, point.lon])
    .setContent(content)
    .openOn(map);
}

async function copyCoordinateText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const input = document.createElement("textarea");
  input.value = text;
  input.setAttribute("readonly", "");
  input.style.position = "fixed";
  input.style.opacity = "0";
  document.body.append(input);
  input.select();
  const copied = document.execCommand("copy");
  input.remove();
  if (!copied) throw new Error("Clipboard access was unavailable.");
}

function showCopyPointPopup(point, labelText = "Point") {
  if (mapAddMode) return;
  const coordinateText = `${formatNumber(point.lat)},${formatNumber(point.lon)}`;
  const content = document.createElement("div");
  content.className = "coordinate-copy-popup";
  const label = document.createElement("strong");
  label.textContent = labelText;
  const coordinates = document.createElement("code");
  coordinates.textContent = coordinateText;
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Copy coordinates";
  button.addEventListener("click", async () => {
    try {
      await copyCoordinateText(coordinateText);
      button.textContent = "✓ Copied";
      showStatus(`Copied ${coordinateText}.`);
    } catch (error) {
      button.textContent = "Copy failed";
      showStatus(error.message || "Could not copy the coordinates.", true);
    }
  });
  content.append(label, coordinates, button);
  L.popup({ closeButton: true, offset: [0, -8] })
    .setLatLng([point.lat, point.lon])
    .setContent(content)
    .openOn(map);
}

function removeCoordinatePoint(point) {
  let parsed;
  try {
    parsed = parseCoordinates(elements.coordinates.value);
  } catch (_) {
    return;
  }
  const removeIndex = parsed.points.findIndex((existing) => haversineMeters(existing, point) < 1);
  if (removeIndex < 0) return;
  if (parsed.points.length === 1) {
    showStatus("Keep at least one point in the route.", true);
    return;
  }
  window.routeLabUI?.remember();
  parsed.points.splice(removeIndex, 1);
  routeTargets = [...parsed.points];
  elements.coordinates.value = parsed.points.map((item) => `${formatNumber(item.lat)},${formatNumber(item.lon)}`).join("\n");
  refreshRouteSuggestion();
  pendingMapPoints = pendingMapPoints.filter((item) => haversineMeters(item, point) >= 1);
  currentRoute = currentRoute.filter((item) => haversineMeters(item, point) >= 1);
  drawPendingMapPoints();
  if (currentRoute.length) drawRoute();
  map.closePopup();
  elements.actions.hidden = true;
  setExportControls(false);
  setPngRetryVisible(false);
  elements.footerLabel.textContent = "REBUILD NEEDED";
  elements.footerPoints.textContent = String(parsed.points.length);
  elements.footerDistance.textContent = "—";
  showStatus("Point removed. Finish editing to rebuild the optimized route.");
}

function addPointFromMap(event) {
  if (!mapAddMode || !currentRoute.length) return;
  const point = { lat: event.latlng.lat, lon: event.latlng.wrap().lng };
  let parsed;
  try {
    parsed = parseCoordinates(elements.coordinates.value);
  } catch (_) {
    return;
  }
  if (parsed.points.some((existing) => haversineMeters(existing, point) < 1)) {
    showStatus("That point is already in the coordinate list.");
    return;
  }

  const formatted = `${point.lat.toFixed(6)},${point.lon.toFixed(6)}`;
  window.routeLabUI?.remember();
  elements.coordinates.value = `${elements.coordinates.value.trim()}\n${formatted}`.trim();
  refreshRouteSuggestion();
  pendingMapPoints.push(point);
  drawPendingMapPoints();

  elements.actions.hidden = true;
  setExportControls(false);
  setPngRetryVisible(false);
  elements.footerLabel.textContent = "REBUILD NEEDED";
  elements.footerPoints.textContent = String(parsed.points.length + 1);
  elements.footerDistance.textContent = "—";
  showStatus(`${pendingMapPoints.length} map point${pendingMapPoints.length === 1 ? "" : "s"} added. Rebuild to optimize the full route.`);
}

function invalidateRoute(message = "") {
  elements.patternNote.textContent = "";
  missedTargets.clear();
  cancelRouteBuild();
  hideOptimizationProgress();
  routeBuildGeneration += 1;
  elements.buildButton.disabled = false;
  const hadBuiltRoute = currentRoute.length > 0 || !elements.actions.hidden;
  currentRoute = [];
  routeTargets = [];
  elements.actions.hidden = true;
  successfulBuildSignature = "";
  successfulBuildPointsSignature = "";
  successfulBuildTolerance = null;
  setExportControls(false);
  setDistanceRecoveryVisible(false);
  setBuildCancellationVisible(false);
  setPngRetryVisible(false);
  notifyRouteLabState("editing");
  setMapAddMode(false);
  elements.mapAddButton.hidden = true;
  clearPendingMapPoints();
  clearOsmBoundary();
  if (routeLayer) routeLayer.remove();
  if (markerLayer) markerLayer.remove();
  if (inputMarkerLayer) inputMarkerLayer.remove();
  routeLayer = null;
  markerLayer = null;
  inputMarkerLayer = null;
  inputPreviewPoints = [];
  elements.emptyMap.hidden = false;
  elements.footerLabel.textContent = "Waiting for points";
  updateFooter();
  if (message && hadBuiltRoute) showStatus(message);
}

function drawInputPoints(points) {
  if (inputMarkerLayer) inputMarkerLayer.remove();
  inputPreviewPoints = [...points];
  inputMarkerLayer = L.layerGroup().addTo(map);
  const latLngs = points.map((point) => [point.lat, point.lon]);
  const lightweightMarkers = points.length > DOM_MARKER_LIMIT;
  points.forEach((point, index) => {
    if (lightweightMarkers) {
      const icon = L.divIcon({ className: "input-marker", html: '<div class="compact-map-pin input"></div>', iconSize: [10, 14], iconAnchor: [5, 13] });
      const marker = L.marker([point.lat, point.lon], { icon, bubblingMouseEvents: false })
        .bindTooltip(`Input point ${index + 1}<br>${formatNumber(point.lat)}, ${formatNumber(point.lon)}`);
      marker.on("click", () => showCopyPointPopup(point, `Input point ${index + 1}`));
      marker.addTo(inputMarkerLayer);
      return;
    }
    const icon = L.divIcon({
      className: "input-marker",
      html: '<div class="input-pin"></div>',
      iconSize: [20, 27],
      iconAnchor: [10, 25],
    });
    const marker = L.marker([point.lat, point.lon], { icon, bubblingMouseEvents: false })
      .bindTooltip(`Input point ${index + 1}<br>${formatNumber(point.lat)}, ${formatNumber(point.lon)}`);
    marker.on("click", () => showCopyPointPopup(point, `Input point ${index + 1}`));
    marker.addTo(inputMarkerLayer);
  });
  if (points.length === 1) map.setView(latLngs[0], 17);
  else map.fitBounds(L.latLngBounds(latLngs), { padding: [45, 45], maxZoom: 17 });
  elements.emptyMap.hidden = true;
  elements.footerLabel.textContent = "POINTS LOADED";
  elements.footerPoints.textContent = String(points.length);
  elements.footerDistance.textContent = "—";
  setTimeout(() => map.invalidateSize(), 0);
}

function drawRoute() {
  if (routeLayer) routeLayer.remove();
  if (markerLayer) markerLayer.remove();
  if (inputMarkerLayer) inputMarkerLayer.remove();
  inputMarkerLayer = null;
  inputPreviewPoints = [];

  const latLngs = currentRoute.map((point) => [point.lat, point.lon]);
  const loopLatLngs = currentRoute.length > 1 ? [...latLngs, latLngs[0]] : latLngs;
  routeLayer = L.polyline(loopLatLngs, { color: "#f24a2e", weight: ROUTE_LINE_WIDTH, opacity: 0.95, smoothFactor: 0 }).addTo(map);
  const offTrail = currentRoute.flatMap((p,i) => p.offTrail ? [[loopLatLngs[i],loopLatLngs[i+1]]] : []);
  if (offTrail.length) {
    const links = L.polyline(offTrail, {color:"#7538c9", weight:ROUTE_LINE_WIDTH, smoothFactor:0, interactive:false});
    routeLayer = L.featureGroup([routeLayer,links]).addTo(map);
  }
  markerLayer = L.layerGroup().addTo(map);
  const displayedTargets = routeTargets.length ? routeTargets : currentRoute;
  displayedTargets.forEach((point, index) => {
    const role = routePointRole(point);
    const roleClass = role === "route" ? "" : ` ${role}`;
    const icon = L.divIcon({ className: "route-marker", html: `<div class="compact-map-pin${roleClass}"></div>`, iconSize: [12, 16], iconAnchor: [6, 15] });
    const marker = L.marker([point.lat, point.lon], { icon, bubblingMouseEvents: false })
      .bindTooltip(`Target point ${index + 1}<br>${formatNumber(point.lat)}, ${formatNumber(point.lon)}${mapAddMode ? "<br>Click to remove" : ""}`);
    marker.on("click", () => {
      if (mapAddMode) showRemovePointPopup(point);
      else showCopyPointPopup(point, `Target point ${index + 1}`);
    });
    marker.addTo(markerLayer);
  });
  drawOsmBoundary();
  if (osmBoundaryPolygons.length) {
    const displayBounds = routeLayer.getBounds();
    displayedTargets.forEach((point) => displayBounds.extend([point.lat, point.lon]));
    flattenBoundaryPoints().forEach((point) => displayBounds.extend([point.lat, point.lon]));
    map.fitBounds(displayBounds, { padding: [45, 45], maxZoom: 17 });
  } else if (displayedTargets.length === 1 && currentRoute.length === 1) map.setView([displayedTargets[0].lat, displayedTargets[0].lon], 17);
  else map.fitBounds(L.latLngBounds([...latLngs, ...displayedTargets.map((point) => [point.lat, point.lon])]), { padding: [45, 45], maxZoom: 17 });
  elements.emptyMap.hidden = true;
  setTimeout(() => map.invalidateSize(), 0);
}

async function buildRoute() {
  cancelRouteBuild();
  const generation = ++routeBuildGeneration;
  let parsed;
  let tolerance;
  try {
    parsed = getInputPoints();
    tolerance = readRouteTolerance();
    if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > MAX_ROUTE_TOLERANCE_METERS) {
      elements.footerLabel.textContent = "Fix pass distance";
      setToleranceNote(`Enter a pass distance from 0 to ${MAX_ROUTE_TOLERANCE_METERS} metres.`, true);
      throw new Error(`Pass distance must be between 0 and ${MAX_ROUTE_TOLERANCE_METERS} metres.`);
    }
  } catch (_) {
    if (generation === routeBuildGeneration) {
      elements.buildButton.disabled = false;
      setBuildCancellationVisible(false);
      hideOptimizationProgress();
    }
    return;
  }
  if (parsed.points.length > MAX_ROUTE_POINTS) {
    const approximateMb = Math.round(parsed.points.length * parsed.points.length * 8 / 1024 / 1024);
    showStatus(`This route has ${parsed.points.length.toLocaleString()} points and needs about ${approximateMb} MB for distance comparisons. Reduce the selection to ${MAX_ROUTE_POINTS.toLocaleString()} points or split it into smaller routes.`, true);
    elements.buildButton.disabled = false;
    successfulBuildSignature = "";
    successfulBuildPointsSignature = "";
    setExportControls(false);
    elements.actions.hidden = true;
    elements.footerLabel.textContent = "Too many points";
    updateFooter();
    setBuildCancellationVisible(false);
    setPngRetryVisible(false);
    return;
  }
  if (osmBoundaryEditMode) finishOsmBoundaryEditing();
  const controller = routeController = new AbortController();
  let options = routeOptions();
  elements.patternNote.classList.remove("error");
  elements.patternNote.textContent = "";
  elements.buildButton.disabled = true;
  routeBuildInFlight = true;
  successfulBuildSignature = "";
  setExportControls(false);
  setDistanceRecoveryVisible(false);
  setBuildCancellationVisible(true);
  setPngRetryVisible(false);
  elements.actions.hidden = true;
  elements.footerLabel.textContent = "Updating";
  updateFooter();
  setToleranceNote("Updating the route… downloads are disabled until the new build succeeds.");
  notifyRouteLabState("editing");
  showStatus(`Optimizing ${parsed.points.length} points…`);
  showOptimizationProgress(2, "Preparing the points…");
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  if (generation !== routeBuildGeneration) return;
  let plan;
  const requestedTolerance = tolerance;
  try {
    if (options.inside && nameLookupEnabled() && !savedOutline() && !manualPark() && !osmBoundaryEdited) {
      showOptimizationProgress(3, "Checking the park boundary…");
      await lookupParkName(false, parsed.points);
      controller.signal.throwIfAborted();
      options = routeOptions();
    }
    // Keep excluded points in the editable draft and show them as grey pins.
    const outside = new Set();
    if (options.inside && (manualPark() || osmBoundaryEdited)) {
      for (const point of parsed.points) if (!pointInsideBoundary(point)) outside.add(point);
    }
    const targets = outside.size ? parsed.points.filter(point => !outside.has(point)) : parsed.points;
    if (!targets.length) throw new Error("No points are inside this outline. Choose another park or reset the boundary.");
    plan = await GpxRoutePlanner.planLoop(targets, tolerance, options, controller.signal);
    controller.signal.throwIfAborted();
    if (options.boundaryRevision !== routeOptions().boundaryRevision) {
      throw new Error("The boundary changed during the build. Please rebuild the route.");
    }
    if (outside.size) {
      plan.note += ` ${outside.size} outside the selected park skipped (grey).`;
      plan.missed = [...(plan.missed || []), ...outside];
    }
  } catch (error) {
    if (generation !== routeBuildGeneration || activeOptimization?.cancelled) return;
    controller.abort();
    activeOptimization?.cancel?.();
    elements.patternNote.textContent = error.message;
    elements.patternNote.classList.add("error");
    setToleranceNote("Adjust the route options and retry.", true);
    hideOptimizationProgress();
    showStatus(error.message || "Route optimization failed. Try fewer points.", true);
    elements.footerLabel.textContent = "BUILD FAILED";
    updateFooter();
    routeBuildInFlight = false;
    elements.buildButton.disabled = false;
    setBuildCancellationVisible(false);
    setPngRetryVisible(false);
    setDistanceRecoveryVisible(canRevertTolerance());
    return;
  }
  if (generation !== routeBuildGeneration) return;
  showOptimizationProgress(98, tolerance > 0 ? "Applying pass distance…" : "Finalizing the route…");
  currentRoute = plan.route;
  missedTargets = new Set(plan.missed);
  tolerance = plan.tolerance ?? tolerance;
  if (tolerance !== requestedTolerance) elements.routeTolerance.value = String(tolerance);
  elements.patternNote.textContent = plan.note;
  routeTargets = [...parsed.points];
  clearPendingMapPoints();
  drawRoute();
  updateFooter();
  elements.footerLabel.textContent = "ROUTE READY";
  elements.actions.hidden = false;
  elements.mapAddButton.hidden = false;
  setMapAddMode(false);
  const duplicateText = parsed.duplicates ? ` ${parsed.duplicates} duplicate(s) removed.` : "";
  const waypointText = missedTargets.size
    ? `${routeTargets.length - missedTargets.size} of ${routeTargets.length} targets covered`
    : tolerance > 0
    ? `${routeTargets.length} targets covered by ${currentRoute.length} route waypoint${currentRoute.length === 1 ? "" : "s"} within ${tolerance} m`
    : `${currentRoute.length} points`;
  showStatus(`Route ready: ${waypointText}, ${(routeDistance(currentRoute) / 1000).toFixed(2)} km.${duplicateText}`);
  finishOptimizationProgress();
  elements.buildButton.disabled = false;
  routeBuildInFlight = false;
  successfulBuildTolerance = tolerance;
  successfulOptions = JSON.stringify(options);
  successfulBuildPointsSignature = routePointsSignature(parsed.points);
  successfulBuildSignature = routeBuildSignature(parsed.points, tolerance);
  setExportControls(true);
  setDistanceRecoveryVisible(false);
  setBuildCancellationVisible(false);
  setPngRetryVisible(false);
  setToleranceNote(tolerance !== requestedTolerance
    ? `Pass distance raised from ${requestedTolerance} to ${tolerance} m to fit the route.`
    : "Pass distance applied. Downloads are ready.");
  notifyRouteLabState("built");
}

const PLACE_TAG_GROUPS = [
  { key: "leisure", values: ["park"], priority: 0 },
  { key: "leisure", values: ["garden"], priority: 1 },
  { key: "leisure", values: ["recreation_ground", "nature_reserve", "common"], priority: 2 },
  { key: "boundary", values: ["protected_area", "national_park"], priority: 2 },
  { key: "landuse", values: ["recreation_ground", "village_green"], priority: 2 },
  { key: "shop", values: ["mall", "shopping_centre", "department_store"], priority: 3 },
  { key: "building", values: ["mall"], priority: 3 },
  { key: "place", values: ["square"], priority: 3 },
  { key: "highway", values: ["pedestrian"], priority: 3 },
  { key: "amenity", values: ["marketplace", "community_centre", "events_venue", "arts_centre", "theatre", "conference_centre", "exhibition_centre", "place_of_worship"], priority: 3 },
  { key: "tourism", values: ["attraction", "theme_park", "zoo", "museum", "aquarium", "gallery", "picnic_site"], priority: 3 },
  { key: "leisure", values: ["stadium", "sports_centre", "playground", "water_park", "resort"], priority: 3 },
  { key: "natural", values: ["beach"], priority: 3 },
];

function placePriority(result) {
  const category = result.category || result.class;
  return PLACE_TAG_GROUPS.reduce((priority, group) => {
    const matches = (category === group.key && group.values.includes(result.type))
      || group.values.includes(result.extratags?.[group.key]);
    return matches ? Math.min(priority, group.priority) : priority;
  }, 99);
}

function placeBaseName(result) {
  const address = result.address || {};
  // A parent address can name a park outside the route.
  if (placePriority(result) >= 99) return "";
  return result.name || result.namedetails?.name || result.namedetails?.["name:en"]
    || address[result.type] || "";
}

function comparePlaceCandidates(a, b) {
  return b.coverage - a.coverage || Number(b.contains) - Number(a.contains)
    || a.priority - b.priority || b.importance - a.importance
    || (a.distance || 0) - (b.distance || 0);
}

function parkNameFromResult(result) {
  const address = result.address || {};
  const parkName = placeBaseName(result);
  if (!parkName) return "";

  const state = address.state || address.province || address.region || "";
  const city = address.city || address.town || address.municipality || address.village || "";
  const isTokyo = /(^|[\s,])tokyo([\s,]|$)/i.test(`${state},${result.display_name || ""}`);
  const parts = [parkName];
  if (isTokyo) parts.push(/tokyo/i.test(state) ? state : "Tokyo");
  else {
    if (city) parts.push(city);
    if (state) parts.push(state);
  }
  if (address.country) parts.push(address.country);
  return parts.filter((part, index) => parts.findIndex((value) => value.toLowerCase() === part.toLowerCase()) === index).join(", ");
}

function localityNameFromResult(result) {
  const address = result.address || {};
  const locality = address.city || address.town || address.municipality || address.village
    || address.suburb || address.county || address.state || "";
  const state = address.state || address.province || address.region || "";
  return [locality, state, address.country]
    .filter((part, index, parts) => part && parts.findIndex((value) => value.toLowerCase() === part.toLowerCase()) === index)
    .join(", ");
}

function sampledContainmentPoints(points) {
  if (points.length <= 6) return points;
  const center = points.reduce((sum, point) => ({ lat: sum.lat + point.lat, lon: sum.lon + point.lon }), { lat: 0, lon: 0 });
  center.lat /= points.length;
  center.lon /= points.length;
  const nearest = points.reduce((best, point) => haversineMeters(point, center) < haversineMeters(best, center) ? point : best);
  return [points[0], nearest, points[Math.floor(points.length / 4)], points[Math.floor(points.length / 2)],
    points[Math.floor(points.length * 3 / 4)], points[points.length - 1]]
    .filter((point, index, values) => values.findIndex((item) => item.lat === point.lat && item.lon === point.lon) === index);
}

function overpassParkQuery(points) {
  const samples = sampledContainmentPoints(points);
  // Union the sample areas once so the venue filters are sent only once per route.
  const samplesQuery = samples.map(({lat, lon}) => `is_in(${lat},${lon});`).join("\n");
  const selectors = PLACE_TAG_GROUPS.map(({ key, values }) =>
    `area.inside[name][${key}~"^(${values.join("|")})$"];`
  ).join("\n");
  return `[out:json][timeout:4];\n(\n${samplesQuery}\n)->.inside;\n(\n${selectors}\n);\nout ids;`;
}

async function overpassContainingParkIds(points, requestId = lookupRequestId, signal) {
  const query = overpassParkQuery(points);
  for (const endpoint of OVERPASS_ENDPOINTS) {
    if (signal?.aborted || requestId !== lookupRequestId || !nameLookupEnabled()) return null;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 5000);
    try {
      const response = await fetch(`${endpoint}?${new URLSearchParams({ data: query })}`, {
        signal: controller.signal,
      });
      if (!response.ok) continue;
      const payload = await response.json();
      if (!Array.isArray(payload.elements) || payload.remark) continue;
      const ids = payload.elements.map((area) => {
        const id = Number(area.id);
        if (area.type === "way") return `W${id}`;
        if (area.type === "relation") return `R${id}`;
        if (id >= 3600000000) return `R${id - 3600000000}`;
        if (id >= 2400000000) return `W${id - 2400000000}`;
        return "";
      }).filter((value, index, values) => value && values.indexOf(value) === index);
      return ids.slice(0, 25);
    } catch (_) {
      // Try the next public Overpass endpoint.
    } finally {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timeout);
    }
  }
  return null;
}

let nextNominatimStart = 0;
async function requestNominatim(resource, requestId, timeoutMs = 8000) {
  // Check again after waiting. A coordinate edit or opt-out invalidates queued requests.
  if (requestId !== lookupRequestId || !nameLookupEnabled()) return null;
  const start = Math.max(nextNominatimStart, Date.now());
  nextNominatimStart = start + 1050;
  const wait = start - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  if (requestId !== lookupRequestId || !nameLookupEnabled()) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(resource, { signal: controller.signal });
    if (!response.ok) return null;
    const data = await response.json();
    return requestId === lookupRequestId && nameLookupEnabled() ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function nearbyParkIds(point, requestId) {
  // One 2 km search around the representative route point. Only actual polygon
  // coverage below can turn a nearby result into a route suggestion.
  const dy = 2000 / 111320;
  const dx = dy / Math.max(0.1, Math.cos(point.lat * Math.PI / 180));
  const box = [Math.max(-180, point.lon - dx), Math.min(90, point.lat + dy),
    Math.min(180, point.lon + dx), Math.max(-90, point.lat - dy)];
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.search = new URLSearchParams({ format: "jsonv2", q: "[park]", bounded: "1",
    viewbox: box.join(","), limit: "10" });
  const results = await requestNominatim(url, requestId);
  if (!Array.isArray(results)) return null;
  return results.slice(0, 10)
    .filter(item => ["way", "relation"].includes(item?.osm_type) && Number.isSafeInteger(item.osm_id))
    .map(item => (item.osm_type === "way" ? "W" : "R") + item.osm_id);
}

async function containingOsmParkResult(point, routePoints = [point], preview = null) {
  const cacheKey = `${point.lat},${point.lon}|` + routePoints
    .map((sample) => `${sample.lat},${sample.lon}`).join(";");
  if (containingParkCache.has(cacheKey)) return containingParkCache.get(cacheKey);
  const requestId = lookupRequestId;
  const current = () => requestId === lookupRequestId && nameLookupEnabled();
  // Give fast Overpass responses a head start. A slow server must not block
  // a verified park outline, and an unrelated nearby park must not win.
  const stop = new AbortController();
  const primary = overpassContainingParkIds(routePoints, requestId, stop.signal);
  const full = primary.then(ids => ({ids}));
  let first = await Promise.race([full, new Promise(resolve => setTimeout(resolve, 350))]);
  if (current() && !first?.ids) {
    const parks = nearbyParkIds(point, requestId);
    first ??= await Promise.race([full, parks.then(nearby => ({nearby}))]);
    if (!first.ids?.length) first.nearby ??= await parks;
  }
  if (!current()) { stop.abort(); return null; }
  let primaryIds = first.ids;
  const initialIds = primaryIds?.length ? primaryIds : first.nearby || [];
  let choices = initialIds.length ? await lookupVenueOutlines(initialIds, point, routePoints, requestId) : [];
  if (!current()) { stop.abort(); return null; }
  if (primaryIds === undefined && choices?.[0]?.coverage !== 1) {
    // Partial coverage can still be improved by a larger venue or another type.
    if (choices?.length) preview?.(choices[0]);
    primaryIds = await primary;
    if (!current()) return null;
    const extra = primaryIds?.filter(id => !choices || !initialIds.includes(id));
    if (extra?.length) {
      const more = await lookupVenueOutlines(extra, point, routePoints, requestId);
      choices = [...(choices || []), ...(more || [])].sort(comparePlaceCandidates);
    }
  }
  stop.abort();
  if (!current() || !choices) return null;
  choices = choices.slice(0, 5);
  const selected = choices[0] ? { ...choices[0], choices } : null;
  if (selected || primaryIds?.length === 0) containingParkCache.set(cacheKey, selected);
  return selected;
}

async function lookupVenueOutlines(osmIds, point, routePoints, requestId) {
  const url = new URL("https://nominatim.openstreetmap.org/lookup");
  url.search = new URLSearchParams({
    format: "jsonv2", osm_ids: osmIds.join(","), addressdetails: "1", namedetails: "1", extratags: "1",
    polygon_geojson: "1", polygon_threshold: "0", "accept-language": "en",
  });
  try {
    const results = await requestNominatim(url, requestId);
    if (!Array.isArray(results)) return null;
    const candidates = results.map((result) => {
      const boundary = geoJsonToBoundaryPolygons(result.geojson);
      const coveredPoints = boundary.length
        ? routePoints.filter((routePoint) => pointInsideBoundary(routePoint, boundary)).length : 0;
      return {
        priority: placePriority(result), name: parkNameFromResult(result), boundary,
        contains: boundary.length ? pointInsideBoundary(point, boundary) : false,
        coverage: routePoints.length ? coveredPoints / routePoints.length : 0,
        coverageCount: coveredPoints, coverageTotal: routePoints.length,
        importance: Number(result.importance) || 0,
        osmType: result.osm_type || "", osmId: result.osm_id || "",
      };
    }).filter((candidate) => candidate.priority < 99 && candidate.name && candidate.boundary.length
      && candidate.coverageCount > 0);
    candidates.sort(comparePlaceCandidates);
    return candidates;
  } catch (_) {
    return null;
  }
}

async function ensureOsmParkBoundary(points = currentRoute) {
  if (!nameLookupEnabled()) return false;
  if (osmBoundaryPolygons.length) return true;
  if (!points.length) return false;
  const center = points.reduce((sum, point) => ({ lat: sum.lat + point.lat, lon: sum.lon + point.lon }), { lat: 0, lon: 0 });
  center.lat /= points.length;
  center.lon /= points.length;
  const nearest = points.reduce((best, point) => haversineMeters(point, center) < haversineMeters(best, center) ? point : best);
  const requestId = lookupRequestId;
  const candidate = await containingOsmParkResult(nearest, points);
  if (requestId !== lookupRequestId || !nameLookupEnabled() || osmBoundaryPolygons.length) return false;
  if (!candidate?.boundary?.length) {
    clearOsmBoundary();
    return false;
  }
  setOsmBoundary(candidate.boundary, {
    name: candidate.name, osmType: candidate.osmType, osmId: candidate.osmId,
  });
  setSuggestedPlace(candidate.name, candidate);
  return true;
}

// Programmatic map edits bypass the coordinate input event.
function refreshRouteSuggestion() {
  clearTimeout(lookupTimer);
  lookupRequestId += 1;
  lastLookupSignature = "";
  elements.lookupButton.disabled = false;
  elements.lookupButton.textContent = "↻";
  clearSuggestedPlace();
  if (savedOutline() || osmBoundaryEdited || osmBoundaryEditMode || !elements.coordinates.value.trim()) return;
  if (osmBoundaryMetadata?.choices) {
    const points = parseCoordinates(elements.coordinates.value).points;
    const { manualIndex, choices } = osmBoundaryMetadata;
    const updated = choices.map(place => {
      const coverageCount = points.filter(point => pointInsideBoundary(point, place.boundary)).length;
      return { ...place, coverageCount, coverageTotal: points.length, coverage: coverageCount / points.length };
    });
    osmBoundaryMetadata = parkMetadata(updated[manualIndex < 0 ? 0 : manualIndex], updated, manualIndex);
    updateAreaControls();
  }
  if (!nameLookupEnabled() || manualPark()) return;
  elements.lookupNote.textContent = "Checking the updated route…";
  lookupTimer = setTimeout(() => {
    if (!mapAddMode) void lookupParkName(false);
  }, 650);
}

async function lookupParkName(force = false, suppliedPoints = null) {
  if (!nameLookupEnabled() || savedOutline() || (manualPark() && !force)) return;
  let points;
  if (suppliedPoints) points = suppliedPoints;
  else {
    try {
      ({ points } = getInputPoints());
    } catch (_) {
      return;
    }
  }
  const signature = points.map((point) => `${point.lat},${point.lon}`).join("|");
  if (!force && signature === lastLookupSignature && (!pendingLookup || pendingLookup.id === lookupRequestId)) {
    return pendingLookup?.promise;
  }
  if (points.length > MAX_ROUTE_POINTS) {
    elements.lookupNote.textContent = "Reduce the point count before looking up a venue.";
    return;
  }
  lastLookupSignature = signature;
  const requestId = ++lookupRequestId;
  const pending = pendingLookup = { id: requestId, promise: findParkForRoute(points, requestId) };
  updateAreaControls();
  try {
    await pending.promise;
  } finally {
    if (pendingLookup === pending) {
      pendingLookup = null;
      updateAreaControls();
      if (requestId === lookupRequestId && !routeBuildInFlight && successfulBuildSignature &&
          successfulOptions !== JSON.stringify(routeOptions())) rebuildAreaRoute();
    }
  }
}

async function findParkForRoute(points, requestId) {
  const center = points.reduce((sum, point) => ({ lat: sum.lat + point.lat, lon: sum.lon + point.lon }), { lat: 0, lon: 0 });
  center.lat /= points.length;
  center.lon /= points.length;
  const nearest = points.reduce((best, point) => haversineMeters(point, center) < haversineMeters(best, center) ? point : best);

  elements.lookupButton.disabled = true;
  elements.lookupButton.textContent = "…";
  elements.lookupNote.classList.remove("error");
  elements.lookupNote.textContent = "Checking mapped places along the route…";
  try {
    const url = new URL("https://nominatim.openstreetmap.org/reverse");
    url.search = new URLSearchParams({
      format: "jsonv2",
      lat: String(nearest.lat),
      lon: String(nearest.lon),
      zoom: "17",
      addressdetails: "1",
      namedetails: "1",
      "accept-language": "en",
    });
    // A reverse-address miss should not suppress a valid polygon match.
    const pendingReverse = requestNominatim(url, requestId, 6000);
    let previewed = false;
    const pendingBoundary = containingOsmParkResult(nearest, points, candidate => {
      if (osmBoundaryEdited || osmBoundaryEditMode) return;
      previewed = true;
      setOsmBoundary(candidate.boundary, {
        name: candidate.name, osmType: candidate.osmType, osmId: candidate.osmId,
      });
      setSuggestedPlace(candidate.name, candidate);
      elements.lookupNote.textContent = "Partial park match. Checking for other mapped places…";
    });
    const reverse = await pendingReverse;
    const result = reverse && typeof reverse === "object" ? reverse : {};
    if (requestId !== lookupRequestId || !nameLookupEnabled()) return;
    const reversePlaceName = placePriority(result) < 99 ? parkNameFromResult(result) : "";
    const approximate = reversePlaceName || localityNameFromResult(result);
    if (approximate && !previewed) {
      setSuggestedPlace(approximate);
      elements.lookupNote.textContent = "Approximate name · checking OSM boundaries…";
    }
    const nearbyPark = await pendingBoundary;
    if (requestId !== lookupRequestId || !nameLookupEnabled()) return;
    const suggestedName = nearbyPark?.name || approximate;
    if (!suggestedName) throw new Error(reverse
      ? "No named place was found near these coordinates." : "Place lookup is unavailable. Retry with ↻.");
    if (nearbyPark?.boundary?.length && !osmBoundaryEdited && !osmBoundaryEditMode) {
      setOsmBoundary(nearbyPark.boundary, parkMetadata(nearbyPark));
    } else if (!osmBoundaryEdited && !osmBoundaryEditMode) {
      clearOsmBoundary();
    }
    setSuggestedPlace(suggestedName, nearbyPark || {});
    elements.lookupNote.textContent = nearbyPark
      ? "The suggestion leaves your route name unchanged until you accept it."
      : "Approximate name from the nearest address. No venue outline confirmed.";
    elements.lookupNote.classList.remove("error");
  } catch (error) {
    if (requestId === lookupRequestId) {
      lastLookupSignature = "";
      elements.lookupNote.textContent = `${error.message} You can enter the place name manually.`;
      elements.lookupNote.classList.add("error");
    }
  } finally {
    if (requestId === lookupRequestId) {
      elements.lookupButton.disabled = false;
      elements.lookupButton.textContent = "↻";
    }
  }
}

async function importCoordinateFile(file) {
  clearTimeout(lookupTimer);
  const importId = ++lookupRequestId;
  elements.lookupButton.disabled = false;
  elements.lookupButton.textContent = "↻";
  elements.importNote.classList.remove("error");
  elements.importNote.textContent = `Reading ${file.name}…`;
  try {
    const text = await readFileText(file);
    if (importId !== lookupRequestId) return;
    const imported = parseImportedFile(text);
    const importedPoints = imported.points.map((point) => ({
      lat: Number(formatNumber(point.lat)),
      lon: Number(formatNumber(point.lon)),
    }));
    const filenameName = parkNameFromFilename(file.name);
    const importedName = imported.metadataName || filenameName;
    window.routeLabUI?.remember?.();
    elements.coordinates.value = importedPoints.map((point) => `${formatNumber(point.lat)},${formatNumber(point.lon)}`).join("\n");
    elements.parkName.value = importedName;
    titleSource = importedName ? "imported" : "empty";
    clearSuggestedPlace();
    lastLookupSignature = "";
    invalidateRoute();
    if (imported.boundaryPolygons?.length) setOsmBoundary(imported.boundaryPolygons, { source: "gpx" });
    if (importedPoints.length <= MAX_ROUTE_POINTS) drawInputPoints(importedPoints);
    updateFooter();
    const duplicateText = imported.duplicates ? ` ${imported.duplicates} duplicate(s) removed.` : "";
    const ignoredTrackText = imported.ignoredTrackpoints ? ` ${imported.ignoredTrackpoints} trackpoint(s) ignored.` : "";
    elements.importNote.textContent = `${imported.kind} imported: ${importedPoints.length} coordinates.${duplicateText}${ignoredTrackText}`;
    if (importedPoints.length > MAX_ROUTE_POINTS) {
      showStatus(`Imported ${importedPoints.length.toLocaleString()} points. Reduce the list to ${MAX_ROUTE_POINTS.toLocaleString()} before building.`, true);
    } else showStatus(`${file.name} is ready. Build the route.`);
    window.routeLabUI?.imported?.({ points: importedPoints, name: importedName, kind: imported.kind });
    if (importedName) {
      elements.lookupNote.classList.remove("error");
      elements.lookupNote.textContent = imported.metadataName
        ? `Name imported from GPX metadata: ${importedName}.`
        : `Name inferred from the file: ${importedName}.`;
    } else {
      elements.lookupNote.textContent = nameLookupEnabled()
        ? "Finding a name near the imported coordinates…"
        : "Name lookup is off. The imported route remains unnamed until you enter a title.";
    }
    lookupParkName(false, importedPoints);
  } catch (error) {
    if (importId !== lookupRequestId) return;
    const message = error.name === "Error" && error.message
      ? error.message : "Could not read the file. Choose another GPX or TXT file.";
    elements.importNote.textContent = message;
    elements.importNote.classList.add("error");
    showStatus(message, true);
  } finally {
    elements.fileInput.value = "";
  }
}

function readFileText(file) {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("The selected file could not be read."));
    reader.readAsText(file);
  });
}

function parkNameFromFilename(filename) {
  const base = filename.replace(/\.(?:gpx|txt)$/i, "").trim();
  const parts = base.split(/__+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length < 3) return "";
  const park = parts[0];
  const country = parts[parts.length - 1];
  const locationParts = parts.slice(1, -1).join(", ").split(",").map((part) => part.trim()).filter(Boolean);
  let region = locationParts[locationParts.length - 1] || "";
  if (/^canada$/i.test(country)) {
    region = ({
      AB: "Alberta", BC: "British Columbia", MB: "Manitoba", NB: "New Brunswick",
      NL: "Newfoundland and Labrador", NS: "Nova Scotia", NT: "Northwest Territories",
      NU: "Nunavut", ON: "Ontario", PE: "Prince Edward Island", QC: "Quebec",
      SK: "Saskatchewan", YT: "Yukon",
    })[region.toUpperCase()] || region;
  }
  return [park, region, country].filter(Boolean).join(", ");
}

function escapeXml(value) {
  return value.replace(/[<>&'\"]/g, (character) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;",
  })[character]);
}

function safeFilename(value, extension) {
  const cleaned = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim().replace(/[. ]+$/, "");
  return `${cleaned || "route"}.${extension}`;
}

function formatNumber(value) {
  return Number(value).toFixed(6);
}

function sameCoordinate(first, second) {
  return Boolean(first && second)
    && Number(first.lat) === Number(second.lat)
    && Number(first.lon) === Number(second.lon);
}

function gpxWaypointCount(route) {
  if (!Array.isArray(route)) return 0;
  if (route.length > 1 && sameCoordinate(route[0], route[route.length - 1])) return route.length - 1;
  return route.length;
}

function createGpx(name, route) {
  const safeName = escapeXml(name);
  const loopRoute = route.length > 1 ? [...route, route[0]] : route;
  const waypoints = loopRoute.map((point) => `<wpt lat="${formatNumber(point.lat)}" lon="${formatNumber(point.lon)}"></wpt>`).join("\n");
  return `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<gpx version="1.1" creator="https://discord.gg/GdAaWg4" xmlns="http://www.topografix.com/GPX/1/1">
<metadata>
    <name>${safeName}</name>
    <author>
        <name>Pokehub</name>
        <link href="https://discord.gg/GdAaWg4"></link>
    </author>
</metadata>
${waypoints}
</gpx>
`;
}

function downloadBlob(blob, filename) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function pngCrc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngPhysicalResolutionChunk(dpi) {
  const type = Uint8Array.from([112, 72, 89, 115]);
  const data = new Uint8Array(9);
  const pixelsPerMeter = Math.round(dpi / 0.0254);
  const dataView = new DataView(data.buffer);
  dataView.setUint32(0, pixelsPerMeter);
  dataView.setUint32(4, pixelsPerMeter);
  data[8] = 1;
  const chunk = new Uint8Array(21);
  const chunkView = new DataView(chunk.buffer);
  chunkView.setUint32(0, data.length);
  chunk.set(type, 4);
  chunk.set(data, 8);
  chunkView.setUint32(17, pngCrc32(chunk.subarray(4, 17)));
  return chunk;
}

async function setPngDpi(blob, dpi) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts = [bytes.subarray(0, 8)];
  const resolutionChunk = pngPhysicalResolutionChunk(dpi);
  let inserted = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    const end = offset + length + 12;
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (!inserted && (type === "IDAT" || type === "IEND")) {
      parts.push(resolutionChunk);
      inserted = true;
    }
    if (type !== "pHYs") parts.push(bytes.subarray(offset, end));
    offset = end;
  }
  return new Blob(parts, { type: "image/png" });
}

function downloadGpx() {
  if (!routeIsExportable()) {
    showStatus("Build the latest route before downloading GPX.", true);
    return;
  }
  const name = elements.parkName.value.trim() || "Unnamed route";
  downloadBlob(new Blob([createGpx(name, currentRoute)], { type: "application/gpx+xml" }), safeFilename(name, "gpx"));
  showStatus("GPX downloaded.");
}

function downloadTxt() {
  if (!routeIsExportable()) {
    showStatus("Build the latest route before downloading TXT.", true);
    return;
  }
  const name = elements.parkName.value.trim() || "Unnamed route";
  downloadBlob(new Blob([createGpx(name, currentRoute)], { type: "text/plain;charset=utf-8" }), safeFilename(name, "txt"));
  showStatus("GPX content downloaded as TXT.");
}

function worldPoint(point, zoom) {
  const scale = 256 * 2 ** zoom;
  const sinLat = Math.sin(Math.max(-85.05112878, Math.min(85.05112878, point.lat)) * Math.PI / 180);
  return {
    x: (point.lon + 180) / 360 * scale,
    y: (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale,
  };
}

function exportView(route, width, height, additionalPoints = []) {
  const footerHeight = 154;
  const mapHeight = height - footerHeight;
  const padding = 42;
  const base = [...route, ...additionalPoints].map((point) => worldPoint(point, 0));
  const minX = Math.min(...base.map((point) => point.x));
  const maxX = Math.max(...base.map((point) => point.x));
  const minY = Math.min(...base.map((point) => point.y));
  const maxY = Math.max(...base.map((point) => point.y));
  const routeWidth = maxX - minX;
  const routeHeight = maxY - minY;
  const scale = routeWidth < 0.000001 && routeHeight < 0.000001
    ? 2 ** 17
    : Math.min((width - padding * 2) / Math.max(routeWidth, 0.000001), (mapHeight - padding * 2) / Math.max(routeHeight, 0.000001));
  const zoom = Math.max(1, Math.min(18, Math.log2(scale)));
  const zoomScale = 2 ** zoom;
  return {
    zoom,
    centerX: (minX + maxX) / 2 * zoomScale,
    centerY: (minY + maxY) / 2 * zoomScale,
    mapHeight,
  };
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = url;
  });
}

function loadImageWithRetry(url, attempts = 2) {
  const timed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("request timed out")), 12000);
    loadImage(url).then((image) => { clearTimeout(timer); resolve(image); }, (error) => {
      clearTimeout(timer); reject(error);
    });
  });
  return timed.catch((error) => {
    if (attempts <= 1) throw new Error(`Map tile failed to load. Check the connection and retry the PNG export. (${error.message || "network error"})`);
    return new Promise((resolve) => setTimeout(resolve, 350)).then(() => loadImageWithRetry(url, attempts - 1));
  });
}

async function drawTiles(context, view, width, reportProgress = null) {
  const left = view.centerX - width / 2;
  const top = view.centerY - view.mapHeight / 2;
  const tileZoom = Math.floor(view.zoom);
  const tileScale = 2 ** (view.zoom - tileZoom);
  const tileSize = 256 * tileScale;
  const firstX = Math.floor(left / tileSize);
  const lastX = Math.floor((left + width) / tileSize);
  const firstY = Math.floor(top / tileSize);
  const lastY = Math.floor((top + view.mapHeight) / tileSize);
  const tileCount = 2 ** tileZoom;
  const jobs = [];
  let completed = 0;
  for (let tileY = firstY; tileY <= lastY; tileY += 1) {
    for (let tileX = firstX; tileX <= lastX; tileX += 1) {
      if (tileY < 0 || tileY >= tileCount) continue;
      const wrappedX = ((tileX % tileCount) + tileCount) % tileCount;
      const url = TILE_URL.replace("{z}", tileZoom).replace("{x}", wrappedX).replace("{y}", tileY);
      jobs.push(loadImageWithRetry(url).then((image) => {
        context.drawImage(image, tileX * tileSize - left, tileY * tileSize - top, tileSize, tileSize);
        completed += 1;
        if (reportProgress) reportProgress(completed / jobs.length);
      }));
    }
  }
  await Promise.all(jobs);
}

function routePinColor(role) {
  const variables = {
    missed: ["--route-missed-pin", "#647080"],
    route: ["--route-pin", "#22bce7"],
    start: ["--route-start-pin", "#25c46b"],
    finish: ["--route-finish-pin", "#ff4f91"],
  };
  const [property, fallback] = variables[role] || variables.route;
  return getComputedStyle(document.documentElement).getPropertyValue(property).trim() || fallback;
}

function drawPin(context, x, y, color = routePinColor("route"), compact = false) {
  const size = compact ? 12 : 22;
  const borderWidth = compact ? 1.5 : 3;
  const inset = compact ? 4 : 5;
  const centerOffsetX = 0;
  const centerOffsetY = compact ? -9 : -16;
  const cornerRadius = (size - borderWidth) / 2;
  context.save();
  context.translate(x + centerOffsetX, y + centerOffsetY);
  context.rotate(-Math.PI / 4);
  context.shadowColor = compact ? "rgb(0 0 0 / 38%)" : "rgb(0 0 0 / 45%)";
  context.shadowBlur = compact ? 2 : 7;
  context.shadowOffsetY = compact ? 1 : 2;
  context.beginPath();
  context.roundRect(-size / 2 + borderWidth / 2, -size / 2 + borderWidth / 2,
    size - borderWidth, size - borderWidth,
    [cornerRadius, cornerRadius, cornerRadius, 0]);
  context.fillStyle = color;
  context.fill();
  context.shadowColor = "transparent";
  context.lineWidth = borderWidth;
  context.strokeStyle = "#ffffff";
  context.stroke();
  context.beginPath();
  context.arc(0, 0, (size - inset * 2) / 2, 0, Math.PI * 2);
  context.fillStyle = "#ffffff";
  context.fill();
  context.restore();
}

function exportPinScale(pointCount) {
  return 0.5;
}

async function drawCanvasRoutePins(context, points, reportProgress = null) {
  const compact = true;
  const batchSize = 100;
  for (let start = 0; start < points.length; start += batchSize) {
    const end = Math.min(points.length, start + batchSize);
    for (let index = start; index < end; index += 1) {
      drawPin(context, points[index].x, points[index].y, routePinColor(points[index].role || "route"), compact);
    }
    if (reportProgress) reportProgress(end / points.length);
    if (end < points.length) await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function drawBoundaryOnCanvas(context, view, left, top) {
  if (!osmBoundaryPolygons.length) return;
  context.save();
  context.beginPath();
  osmBoundaryPolygons.forEach((polygon) => polygon.forEach((ring) => {
    ring.forEach((point, index) => {
      const projected = worldPoint(point, view.zoom);
      const x = projected.x - left;
      const y = projected.y - top;
      if (index) context.lineTo(x, y);
      else context.moveTo(x, y);
    });
    context.closePath();
  }));
  context.fillStyle = "rgba(108,99,255,.09)";
  context.fill("evenodd");
  context.strokeStyle = "#5b52ff";
  context.lineWidth = 4;
  context.lineJoin = "round";
  context.lineCap = "round";
  context.stroke();
  context.restore();
}

function drawDoubleChevron(context, x, y, angle) {
  context.save();
  context.translate(x, y);
  context.rotate(angle);
  context.beginPath();
  [-4, 4].forEach((offset) => {
    context.moveTo(offset - 3.5, -4);
    context.lineTo(offset + 0.5, 0);
    context.lineTo(offset - 3.5, 4);
  });
  context.strokeStyle = "rgba(255,255,255,.98)";
  context.lineWidth = 2.2;
  context.lineJoin = "round";
  context.lineCap = "round";
  context.stroke();
  context.restore();
}

function drawRouteChevrons(context, points, spacing = 72) {
  if (points.length < 2) return;
  const loop = [...points, points[0]];
  const segments = [];
  let totalLength = 0;
  for (let index = 1; index < loop.length; index += 1) {
    const start = loop[index - 1];
    const end = loop[index];
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    if (length < 1) continue;
    segments.push({ start, end, length, offset: totalLength });
    totalLength += length;
  }
  for (let distance = Math.min(46, totalLength / 2); distance < totalLength - 18; distance += spacing) {
    const segment = segments.find((item) => distance <= item.offset + item.length);
    if (!segment) break;
    const ratio = (distance - segment.offset) / segment.length;
    drawDoubleChevron(context,
      segment.start.x + (segment.end.x - segment.start.x) * ratio,
      segment.start.y + (segment.end.y - segment.start.y) * ratio,
      Math.atan2(segment.end.y - segment.start.y, segment.end.x - segment.start.x));
  }
}

function fitCanvasText(context, text, maxWidth, maxSize = 25) {
  const setSize = (size) => { context.font = `700 ${size}px system-ui, sans-serif`; };
  const measuredWidth = () => {
    const metrics = context.measureText(text);
    return Math.max(metrics.width, (metrics.actualBoundingBoxLeft || 0) + (metrics.actualBoundingBoxRight || 0));
  };
  setSize(maxSize);
  if (measuredWidth() <= maxWidth) return maxSize;
  let low = 0, high = maxSize;
  for (let step = 0; step < 18; step += 1) {
    const middle = (low + high) / 2;
    setSize(middle);
    if (measuredWidth() <= maxWidth) low = middle; else high = middle;
  }
  const size = Math.max(0.01, Math.floor(low * 100) / 100);
  setSize(size);
  return size;
}

function drawFooterTitle(context, name, x, top, maxWidth) {
  let lines = [name];
  context.font = "700 23px system-ui, sans-serif";
  if (context.measureText(name).width > maxWidth) {
    const middle = Math.floor(name.length / 2);
    let split = -1;
    for (const match of name.matchAll(/\s+/gu)) {
      if (Math.abs(match.index - middle) < Math.abs(split - middle)) split = match.index;
    }
    // Prefer whole words, then graphemes for names without a break near the middle.
    if (Math.abs(split - middle) > name.length / 4) {
      if (typeof Intl.Segmenter === "function") {
        split = new Intl.Segmenter().segment(name).containing(middle).index;
      } else {
        const chars = Array.from(name);
        split = chars.slice(0, Math.floor(chars.length / 2)).join("").length;
      }
    }
    if (split > 0) lines = [name.slice(0, split).trimEnd(), name.slice(split).trimStart()];
  }
  const maxSize = lines.length === 1 ? 32 : 21;
  const size = lines.reduce((limit, line) => fitCanvasText(context, line, maxWidth, limit), maxSize);
  const baseline = top + 32 + size * 0.34;
  lines.forEach((line, index) => {
    const offset = (index - (lines.length - 1) / 2) * size * 1.2;
    context.fillText(line, x, baseline + offset, maxWidth);
  });
  return size;
}

function drawFooterBrand(context, x, top) {
  context.save();
  context.translate(x, top + 14);
  context.rotate(-0.07);
  context.fillStyle = "#ff8cc8";
  context.beginPath();
  context.roundRect(0, 0, 39, 39, [11, 11, 4, 11]);
  context.fill();
  context.translate(7.5, 7.5);
  context.lineWidth = 2.3;
  context.strokeStyle = "#20202c";
  context.stroke(new Path2D("M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15M6 16a3 3 0 1 0 0 6 3 3 0 1 0 0-6M18 2a3 3 0 1 0 0 6 3 3 0 1 0 0-6"));
  context.restore();
  context.fillStyle = "#ffffff";
  context.font = "700 19px system-ui, sans-serif";
  context.fillText("Route Lab", x + 53, top + 30);
  context.font = "500 14px system-ui, sans-serif";
  context.fillStyle = "#d4d0e8";
  context.fillText("by chiefmza", x + 53, top + 49);
}

function drawMapFooter(context, {
  name, pointCount, passDistanceMeters = 0, waypointCount = 0,
  distanceKm, width, height, mapHeight,
}) {
  const ink = "#20202c";
  const margin = 32;
  const dividerY = mapHeight + 64;
  const brandX = width - margin - 146;
  const nameX = margin + 43;
  const nameMaxWidth = brandX - nameX - 30;
  const stats = [
    { label: "Source points", value: String(pointCount),
      icon: "M4.5 14a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM12 3a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM19.5 13a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5ZM6 14.4l4.5-6.8m3.1-.1 4.4 6" },
    { label: "Pass distance", value: String(passDistanceMeters), unit: "m",
      icon: "M12 2v2m0 16v2M2 12h2m16 0h2M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18ZM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z" },
    { label: "GPX waypoints", value: String(waypointCount),
      icon: "M5 22V4c5-5 9 4 15-1v11c-6 5-10-4-15 1" },
    { label: "Route length", value: distanceKm.toFixed(2), unit: "km",
      icon: "M2 16 16 2l6 6-14 14ZM6 12l2 2m1.5-5.5 3 3M13 5l2 2" },
  ];
  context.save();
  context.lineJoin = "round";
  context.lineCap = "round";
  context.textAlign = "left";
  context.fillStyle = ink;
  context.fillRect(0, mapHeight, width, height - mapHeight);
  context.fillStyle = "#fbf9f1";
  context.fillRect(0, dividerY, width, height - dividerY);

  context.save();
  context.translate(brandX - 280, mapHeight);
  context.strokeStyle = "#3b3852";
  context.lineWidth = 1.2;
  const contour = new Path2D("M0 63C42 8 112 85 128 1");
  for (let i = 0; i < 15; i++) {
    context.stroke(contour);
    context.translate(15, 0);
  }
  context.restore();

  context.save();
  context.translate(margin, mapHeight + 14);
  context.fillStyle = "#cef971";
  context.fill(new Path2D("M14 34C9 28 0 21 0 14a14 14 0 1 1 28 0c0 7-9 14-14 20ZM14 8a6 6 0 1 0 0 12 6 6 0 1 0 0-12Z"), "evenodd");
  context.restore();
  context.fillStyle = "#ffffff";
  const nameFontSize = drawFooterTitle(context, name, nameX, mapHeight, nameMaxWidth);
  drawFooterBrand(context, brandX, mapHeight);

  const columnWidth = (width - 2 * margin) / stats.length;
  const statValueY = dividerY + 36;
  const statHeadingY = dividerY + 57;
  const labelFont = "600 16px system-ui, sans-serif";
  const unitFont = "650 19px system-ui, sans-serif";
  stats.forEach(({label, value, unit, icon}, index) => {
    const left = margin + index * columnWidth;
    if (index) {
      context.fillStyle = "#d7d4ce";
      context.fillRect(left, dividerY + 15, 1.5, 42);
    }
    context.font = labelFont;
    const labelWidth = context.measureText(label).width;
    context.font = unitFont;
    const unitWidth = unit ? 6 + context.measureText(unit).width : 0;
    context.font = "750 31px system-ui, sans-serif";
    const iconSpace = 49;
    const valueWidth = Math.min(context.measureText(value).width, columnWidth - iconSpace - unitWidth - 28);
    const textWidth = Math.max(labelWidth, valueWidth + unitWidth);
    const x = left + (columnWidth + iconSpace - textWidth) / 2;
    context.save();
    context.translate(x - iconSpace, dividerY + 20);
    context.scale(1.32, 1.32);
    context.lineWidth = 1.85;
    context.strokeStyle = "#5946cf";
    context.stroke(new Path2D(icon));
    context.restore();
    context.fillStyle = ink;
    context.fillText(value, x, statValueY, valueWidth);
    if (unit) {
      context.font = unitFont;
      context.fillText(unit, x + valueWidth + 6, statValueY);
    }
    context.fillStyle = "#575469";
    context.font = labelFont;
    context.fillText(label, x, statHeadingY);
  });

  const osmCreditY = height - 8;
  context.textAlign = "center";
  context.fillStyle = "#626072";
  context.font = "500 13px system-ui, sans-serif";
  const attribution = "Map © OpenStreetMap contributors";
  context.fillText(attribution, width / 2, osmCreditY);
  const ruleLength = (width - context.measureText(attribution).width) / 2 - margin - 18;
  context.fillStyle = "#d7d4ce";
  context.fillRect(margin, osmCreditY - 5, ruleLength, 1);
  context.fillRect(width - margin - ruleLength, osmCreditY - 5, ruleLength, 1);
  context.restore();
  return {
    nameFontSize, nameMaxWidth, stats: stats.map(({label, value}) => [label, value]),
    dividerY, statHeadingY, statValueY, osmCreditY,
  };
}

async function downloadMapImage() {
  if (!routeIsExportable()) {
    setPngRetryVisible(false);
    showStatus("Build the latest route before downloading a PNG.", true);
    return;
  }
  const exportSignature = successfulBuildSignature;
  const name = elements.parkName.value.trim() || "Unnamed route";
  setPngRetryVisible(false);
  const includeBoundary = elements.pngShowBoundary.checked;
  const includePins = elements.pngShowPins.checked;
  elements.imageButton.disabled = true;
  elements.pngShowBoundary.disabled = true;
  elements.pngShowPins.disabled = true;
  elements.imageButton.textContent = "Rendering…";
  showOptimizationProgress(3, "Preparing the map image…");
  if (includeBoundary && !osmBoundaryPolygons.length) {
    try {
      showStatus("Checking for a containing OSM place boundary…");
      showOptimizationProgress(8, "Checking the map area…");
      await ensureOsmParkBoundary(routeTargets.length ? routeTargets : currentRoute);
    } catch (_) {
      // A missing boundary should not block PNG export.
    }
  }
  const width = 1200;
  const height = 850;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * PNG_EXPORT_SCALE);
  canvas.height = Math.round(height * PNG_EXPORT_SCALE);
  const context = canvas.getContext("2d");
  context.scale(PNG_EXPORT_SCALE, PNG_EXPORT_SCALE);
  const targetPoints = routeTargets.length ? routeTargets : currentRoute;
  const view = exportView([...currentRoute, ...targetPoints], width, height, includeBoundary ? flattenBoundaryPoints() : []);
  showStatus("Rendering map image…");
  try {
    showOptimizationProgress(18, "Preparing the map canvas…");
    context.fillStyle = "#e6ece8";
    context.fillRect(0, 0, width, view.mapHeight);
    showOptimizationProgress(25, "Loading map tiles…");
    await drawTiles(context, view, width, (ratio) => showOptimizationProgress(25 + ratio * 35, "Loading map tiles…"));
    if (!routeIsExportable() || successfulBuildSignature !== exportSignature) {
      throw new Error("The route changed while the PNG was rendering. Build the latest route and try again.");
    }
    const left = view.centerX - width / 2;
    const top = view.centerY - view.mapHeight / 2;
    const canvasPoints = currentRoute.map((point) => {
      const projected = worldPoint(point, view.zoom);
      return { x: projected.x - left, y: projected.y - top };
    });
    const canvasTargets = targetPoints.map((point) => {
      const projected = worldPoint(point, view.zoom);
      const role = routePointRole(point);
      return { x: projected.x - left, y: projected.y - top, role };
    });

    showOptimizationProgress(63, "Drawing the route…");
    if (includeBoundary) drawBoundaryOnCanvas(context, view, left, top);

    if (canvasPoints.length > 1) {
      context.beginPath();
      [...canvasPoints, canvasPoints[0]].forEach((point, index) => index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y));
      context.lineJoin = "round";
      context.lineCap = "round";
      context.strokeStyle = "#f24a2e";
      context.lineWidth = ROUTE_LINE_WIDTH;
      context.globalAlpha = 0.95;
      context.stroke();
      if (currentRoute.some(p => p.offTrail)) {
        context.beginPath();
        currentRoute.forEach((p,i) => {
          if (!p.offTrail) return;
          const a = canvasPoints[i], b = canvasPoints[(i+1)%canvasPoints.length];
          context.moveTo(a.x,a.y);
          context.lineTo(b.x,b.y);
        });
        context.strokeStyle = "#7538c9";
        context.stroke();
      }
      context.globalAlpha = 1;
      drawRouteChevrons(context, canvasPoints);
    }
    if (includePins) {
      await drawCanvasRoutePins(context, canvasTargets,
        (ratio) => showOptimizationProgress(68 + ratio * 20, "Adding route pins…"));
    } else {
      showOptimizationProgress(88, "Drawing the route without pins…");
    }

    showOptimizationProgress(91, "Adding map details…");
    const passDistanceMeters = readRouteTolerance();
    drawMapFooter(context, {
      name,
      pointCount: targetPoints.length,
      passDistanceMeters: Number.isFinite(passDistanceMeters) ? passDistanceMeters : 0,
      waypointCount: gpxWaypointCount(currentRoute),
      distanceKm: routeDistance(currentRoute) / 1000,
      width, height, mapHeight: view.mapHeight,
    });

    showOptimizationProgress(96, "Saving the PNG…");
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("The browser could not create the PNG.");
    const highResolutionBlob = await setPngDpi(blob, PNG_DPI);
    if (!routeIsExportable() || successfulBuildSignature !== exportSignature
      || (elements.parkName.value.trim() || "Unnamed route") !== name) {
      throw new Error("The route or title changed while the PNG was rendering. Build the latest route and try again.");
    }
    downloadBlob(highResolutionBlob, safeFilename(name, "png"));
    showStatus(`${PNG_DPI} DPI map PNG downloaded.`);
    setPngRetryVisible(false);
    finishOptimizationProgress("PNG downloaded");
  } catch (error) {
    showStatus(`${error.message} Try again, or check the internet connection.`, true);
    setPngRetryVisible(routeIsExportable());
    elements.optimizationProgress.hidden = true;
  } finally {
    setExportControls(routeIsExportable());
    elements.pngShowBoundary.disabled = false;
    elements.pngShowPins.disabled = false;
    elements.imageButton.textContent = "Download map PNG";
  }
}

elements.buildButton.addEventListener("click", buildRoute);
elements.gpxBoundary.addEventListener("change", selectAreaBoundary);
for (const control of [elements.routePattern, elements.sweepSpacing, elements.stayInside, elements.avoidWater, elements.serviceLinks, elements.coverArea]) {
  control.addEventListener("change", () => {
    if (control === elements.stayInside && !control.checked) {
      elements.coverArea.checked = false;
      if (["trails", "hybrid", "sweep", "auto-sweep"].includes(elements.routePattern.value)) elements.routePattern.value = "optimized";
    } else if (control === elements.routePattern || control === elements.coverArea) {
      elements.stayInside.checked = true;
    }
    updateAreaControls();
    if (currentRoute.length || routeBuildInFlight || elements.patternNote.classList.contains("error")) void buildRoute();
  });
}
updateAreaControls();
elements.routeTolerance.addEventListener("input", () => {
  hideOptimizationProgress();
  clearTimeout(toleranceTimer);
  setPngRetryVisible(false);
  const wasBuilding = routeBuildInFlight;
  if (wasBuilding) cancelRouteBuild();
  const tolerance = readRouteTolerance();
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > MAX_ROUTE_TOLERANCE_METERS) {
    successfulBuildSignature = "";
    setExportControls(false);
    elements.footerLabel.textContent = "Fix pass distance";
    setToleranceNote(`Enter a pass distance from 0 to ${MAX_ROUTE_TOLERANCE_METERS} metres.`, true);
    updateFooter();
    setDistanceRecoveryVisible(canRevertTolerance());
    showStatus(`Pass distance must be between 0 and ${MAX_ROUTE_TOLERANCE_METERS} metres.`, true);
    return;
  }
  if ((!currentRoute.length || (!wasBuilding && elements.actions.hidden)) && !elements.patternNote.classList.contains("error")) {
    setToleranceNote(`0 m visits every point. Larger values allow nearby passes.`);
    setDistanceRecoveryVisible(false);
    return;
  }
  successfulBuildSignature = "";
  setExportControls(false);
  elements.footerLabel.textContent = "Updating";
  setToleranceNote("Updating the route… downloads are disabled until the new build succeeds.");
  updateFooter();
  setDistanceRecoveryVisible(canRevertTolerance());
  showStatus(`Pass distance changed to ${tolerance} m. Re-optimizing…`);
  toleranceTimer = setTimeout(() => { void buildRoute(); }, 450);
});
elements.cancelBuildButton?.addEventListener("click", cancelRouteBuild);
elements.revertDistanceButton?.addEventListener("click", revertRouteTolerance);
elements.editOsmBoundary.addEventListener("click", () => {
  if (osmBoundaryEditMode) { finishOsmBoundaryEditing(); rebuildAreaRoute(); }
  else startOsmBoundaryEditing();
});
elements.resetOsmBoundary.addEventListener("click", resetOsmBoundary);
elements.mapAddButton.addEventListener("click", () => {
  if (mapAddMode) {
    setMapAddMode(false);
    if (elements.actions.hidden) refreshRouteSuggestion();
    buildRoute();
  } else {
    setMapAddMode(true);
  }
});
map.on("click", addPointFromMap);
elements.lookupButton.addEventListener("click", () => {
  if (!nameLookupEnabled()) {
    elements.lookupNote.textContent = "Name lookup is off. Turn on automatic lookup to query mapped places.";
    return;
  }
  lookupParkName(true);
});
elements.importButton.addEventListener("click", () => elements.fileInput.click());
elements.fileInput.addEventListener("change", () => {
  const [file] = elements.fileInput.files;
  if (file) importCoordinateFile(file);
});
elements.gpxButton.addEventListener("click", downloadGpx);
elements.txtButton.addEventListener("click", downloadTxt);
elements.imageButton.addEventListener("click", downloadMapImage);
elements.parkName.addEventListener("input", () => {
  lookupRequestId += 1;
  elements.lookupButton.disabled = false;
  elements.lookupButton.textContent = "↻";
  elements.lookupNote.textContent = "Your title will be kept when coordinates change.";
  titleSource = elements.parkName.value.trim() ? "manual" : "empty";
  clearSuggestedPlace();
  updateAreaControls();
  updateFooter();
});
elements.useSuggestion?.addEventListener("click", useSuggestedPlace);
elements.nameChoices?.addEventListener("change", () => chooseSuggestedPlace(elements.nameChoices.value));
elements.autoLookup?.addEventListener("change", () => {
  if (!elements.autoLookup.checked) {
    lastLookupSignature = "";
    clearSuggestedPlace();
    lookupRequestId += 1;
    elements.lookupButton.disabled = false;
    elements.lookupButton.textContent = "↻";
    elements.lookupNote.textContent = "Automatic name lookup is off. Turn it on to query mapped places.";
    updateAreaControls();
  } else if (elements.coordinates.value.trim()) {
    lookupParkName(false);
  }
});
elements.coordinates.addEventListener("input", () => {
  invalidateRoute("Coordinates changed. Build the route again.");
  lookupRequestId += 1;
  elements.lookupButton.disabled = false;
  elements.lookupButton.textContent = "↻";
  clearSuggestedPlace();
  updateFooter();
  lastLookupSignature = "";
  elements.importNote.classList.remove("error");
  elements.importNote.innerHTML = "Paste <code>lat,lon</code> lines or import a GPX/TXT file.";
  elements.lookupNote.classList.remove("error");
  elements.lookupNote.textContent = nameLookupEnabled() ? "Waiting for a valid coordinate list…" : "Automatic name lookup is off.";
  clearTimeout(lookupTimer);
  lookupTimer = setTimeout(() => {
    try {
      const { points, boundaryPolygons } = parseCoordinates(elements.coordinates.value);
      if (boundaryPolygons?.length && !savedOutline()) setOsmBoundary(boundaryPolygons, { source: "gpx" });
      // A build or a point lookup may have finished during the input debounce.
      if (!currentRoute.length && !routeBuildInFlight && points.length <= MAX_ROUTE_POINTS) drawInputPoints(points);
      if (nameLookupEnabled()) lookupParkName(false, points);
    } catch (_) {}
  }, 650);
});
elements.clearButton.addEventListener("click", () => {
  clearTimeout(lookupTimer);
  lookupRequestId += 1;
  elements.lookupButton.disabled = false;
  elements.lookupButton.textContent = "↻";
  elements.coordinates.value = "";
  elements.parkName.value = "";
  titleSource = "empty";
  clearSuggestedPlace();
  lastLookupSignature = "";
  invalidateRoute("Coordinates cleared. Add new points to continue.");
  elements.importNote.innerHTML = "Paste <code>lat,lon</code> lines or import a GPX/TXT file.";
  elements.lookupNote.textContent = "The suggested name stays editable.";
  elements.coordinates.focus();
  showStatus("Coordinates cleared.");
});

window.GpxRouteCreator = {
  parseCoordinates, parseImportedFile, haversineMeters, pointToSegmentMeters, routeDistance,
  routeCoversTargets, simplifyRouteForTolerance, optimizeRoute,
  parkNameFromResult, setExplicitTitle, safeFilename, createGpx, exportView, fitCanvasText, drawMapFooter, gpxWaypointCount,
};
