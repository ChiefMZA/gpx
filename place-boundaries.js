/* Coordinate order is [longitude, latitude]. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./vendor/polygon-clipping.js"));
  else root.GpxPlaceBoundaries = factory(root.polygonClipping);
})(typeof globalThis !== "undefined" ? globalThis : this, function (clip) {
  "use strict";
  const toMulti = (geometry) => geometry?.type === "Polygon" ? [geometry.coordinates]
    : geometry?.type === "MultiPolygon" ? geometry.coordinates : [];
  function bounds(coordinates) {
    const box = { minLat: Infinity, minLon: Infinity, maxLat: -Infinity, maxLon: -Infinity };
    coordinates.forEach((polygon) => polygon.forEach((ring) => ring.forEach(([lon, lat]) => {
      box.minLat = Math.min(box.minLat, lat); box.maxLat = Math.max(box.maxLat, lat);
      box.minLon = Math.min(box.minLon, lon); box.maxLon = Math.max(box.maxLon, lon);
    })));
    return box;
  }
  function intersects(a, b) { return clip.intersection(toMulti(a), toMulti(b)).length > 0; }
  return { toMulti, bounds, intersects };
});
