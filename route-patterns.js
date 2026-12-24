/* Deterministic point ordering strategies for displaying alternative coverage routes. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GpxRoutePatterns = factory();
})(typeof globalThis === "undefined" ? this : globalThis, function () {
  "use strict";

  const EARTH_METERS_PER_DEGREE = 111195.08;

  function records(points) {
    if (!Array.isArray(points)) throw new TypeError("Route points must be an array.");
    const source = points.map((point, index) => {
      if (!point || !Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lon))) {
        throw new TypeError("Route points need finite lat and lon values.");
      }
      return { point, index, lat: Number(point.lat), lon: Number(point.lon) };
    });
    if (!source.length) return source;
    const meanLat = source.reduce((sum, item) => sum + item.lat, 0) / source.length;
    const meanLon = source.reduce((sum, item) => sum + item.lon, 0) / source.length;
    const longitudeScale = Math.max(1e-9, Math.cos(meanLat * Math.PI / 180));
    return source.map(item => ({ ...item,
      x: (item.lon - meanLon) * longitudeScale * EARTH_METERS_PER_DEGREE,
      y: (item.lat - meanLat) * EARTH_METERS_PER_DEGREE,
    }));
  }

  function by(axis, direction = 1) {
    return (a, b) => (a[axis] - b[axis]) * direction || a.index - b.index;
  }

  function chunks(sorted, count) {
    const result = [];
    for (let row = 0; row < count; row += 1) {
      const start = Math.floor(row * sorted.length / count);
      const end = Math.floor((row + 1) * sorted.length / count);
      if (end > start) result.push(sorted.slice(start, end));
    }
    return result;
  }

  function strips(items, transverse, along) {
    if (items.length < 2) return items;
    const count = Math.max(1, Math.min(items.length, Math.round(Math.sqrt(items.length))));
    const rows = chunks(items.slice().sort(by(transverse)), count);
    return rows.flatMap((row, index) => row.sort(by(along, index % 2 ? -1 : 1)));
  }

  function angular(items, centerX, centerY) {
    return items.slice().sort((a, b) => {
      const aa = Math.atan2(a.y - centerY, a.x - centerX);
      const ab = Math.atan2(b.y - centerY, b.x - centerX);
      return aa - ab || (b.x - centerX) ** 2 + (b.y - centerY) ** 2
        - ((a.x - centerX) ** 2 + (a.y - centerY) ** 2) || a.index - b.index;
    });
  }

  function order(points, style = "zigzag-ew") {
    const items = records(points);
    if (items.length < 2) return items.map(item => item.point);
    const minX = Math.min(...items.map(item => item.x));
    const maxX = Math.max(...items.map(item => item.x));
    const minY = Math.min(...items.map(item => item.y));
    const maxY = Math.max(...items.map(item => item.y));
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    let result;
    switch (style) {
      case "zigzag":
      case "zigzag-ew":
      case "strips":
        result = strips(items, "y", "x");
        break;
      case "zigzag-ns":
        result = strips(items, "x", "y");
        break;
      case "perimeter":
        result = angular(items, centerX, centerY);
        break;
      case "spiral": {
        const sorted = items.slice().sort((a, b) => {
          const ra = (a.x - centerX) ** 2 + (a.y - centerY) ** 2;
          const rb = (b.x - centerX) ** 2 + (b.y - centerY) ** 2;
          return rb - ra || a.index - b.index;
        });
        const rings = chunks(sorted, Math.max(1, Math.min(sorted.length, Math.round(Math.sqrt(sorted.length)))));
        result = rings.flatMap((ring, index) => angular(ring, centerX, centerY)
          .sort((a, b) => {
            const aa = Math.atan2(a.y - centerY, a.x - centerX);
            const ab = Math.atan2(b.y - centerY, b.x - centerX);
            return (aa - ab) * (index % 2 ? -1 : 1) || a.index - b.index;
          }));
        break;
      }
      default:
        throw new RangeError("Unknown route pattern. Use zigzag-ew, zigzag-ns, spiral, or perimeter.");
    }
    return result.map(item => item.point);
  }

  return { order, styles: ["zigzag-ew", "zigzag-ns", "spiral", "perimeter"] };
});
