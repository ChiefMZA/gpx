/* Fetch and normalise mapped water polygons for route-constrained previews. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./vendor/osmtogeojson.js"), require("./place-boundaries.js"), globalThis);
  } else {
    root.GpxRouteWater = factory(root.osmtogeojson, root.GpxPlaceBoundaries, root);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (osmtogeojson, placeBoundaries, runtime) {
  "use strict";

  const MAX_ELEMENTS = 5000;
  const MAX_EXTENT_METERS = 25000;
  const WATER_SELECTORS = [
    '["natural"="water"]',
    '["waterway"~"^(riverbank|dock|canal|basin)$"]',
    '["landuse"~"^(reservoir|basin)$"]',
  ];

  function extentMeters(box) {
    const latMeters = (box.maxLat - box.minLat) * 111195.08;
    const centerLat = (box.maxLat + box.minLat) / 2 * Math.PI / 180;
    const lonMeters = (box.maxLon - box.minLon) * 111195.08 * Math.max(1e-9, Math.cos(centerLat));
    return { latMeters, lonMeters };
  }

  function finiteBox(shape) {
    const polygons = placeBoundaries.toMulti(shape);
    if (!polygons.length) throw new Error("A route boundary is required before loading water areas.");
    const box = placeBoundaries.bounds(polygons);
    if (![box.minLat, box.maxLat, box.minLon, box.maxLon].every(Number.isFinite)
      || box.minLat >= box.maxLat || box.minLon >= box.maxLon) {
      throw new Error("The route boundary has no usable map extent.");
    }
    const extent = extentMeters(box);
    if (extent.latMeters > MAX_EXTENT_METERS || extent.lonMeters > MAX_EXTENT_METERS) {
      throw new Error("OSM lookup is limited to a 25 km by 25 km boundary. Choose a smaller area.");
    }
    return box;
  }

  function queryFor(shape) {
    const box = finiteBox(shape);
    const bbox = `${box.minLat},${box.minLon},${box.maxLat},${box.maxLon}`;
    // Keep the query bounded to the selected outline's extent. The final geometry
    // intersection below removes water that is only inside the bounding box.
    const selectors = WATER_SELECTORS.map((tag) => `  nwr${tag}(${bbox});`).join("\n");
    return `[out:json][timeout:20];\n(\n${selectors}\n);\nout geom;`;
  }

  function polygonFeatures(payload) {
    if (!payload || !Array.isArray(payload.elements)) {
      throw new Error("The OSM water response was invalid.");
    }
    if (payload.remark) throw new Error("The OSM water response was incomplete. Retry the lookup.");
    if (payload.elements.length > MAX_ELEMENTS) throw new Error("The water lookup returned too many map areas.");
    if (payload.elements.some((element) => element?.tainted)) {
      throw new Error("The OSM water response contained an incomplete polygon. Retry the lookup.");
    }
    const converted = osmtogeojson(payload, { flatProperties: false });
    return (converted.features || []).flatMap((feature) => {
      const geometry = feature.geometry;
      if (feature.properties?.tainted) {
        throw new Error("The OSM water response contained an incomplete polygon. Retry the lookup.");
      }
      if (!geometry || !placeBoundaries.toMulti(geometry).length) return [];
      const polygons = placeBoundaries.toMulti(geometry);
      if (polygons.some((polygon) => polygon.some((ring) => ring.length < 4
        || ring.some(([lon, lat]) => !Number.isFinite(lon) || !Number.isFinite(lat))))) {
        throw new Error("The OSM water response contained an invalid polygon. Retry the lookup.");
      }
      return [geometry];
    });
  }

  async function load(boundary, signal) {
    if (signal?.aborted) throw new Error("Water lookup cancelled.");
    const query = queryFor(boundary);
    const polygons = placeBoundaries.toMulti(boundary);
    const box = placeBoundaries.bounds(polygons);
    const center = { lat: (box.minLat + box.maxLat) / 2, lon: (box.minLon + box.maxLon) / 2 };
    const request = runtime.queueOsmQuery;
    if (typeof request !== "function") throw new Error("The OSM query service is not available.");
    const result = await request(query, center, signal);
    if (signal?.aborted) throw new Error("Water lookup cancelled.");
    if (!result || !result.payload) throw new Error("The OSM water response was invalid.");
    const water = polygonFeatures(result.payload)
      .filter((geometry) => placeBoundaries.intersects(boundary, geometry));
    if (typeof result.warning === "string" && result.warning.trim()) water.warning = result.warning.trim();
    return water;
  }

  return { load, queryFor, polygonFeatures, finiteBox, maxElements: MAX_ELEMENTS, maxExtentMeters: MAX_EXTENT_METERS };
});
