"use strict";
importScripts("vendor/polygon-clipping.js", "route-patterns.js?v=1", "route-geometry.js?v=11");

self.onmessage = ({data}) => {
  try {
    if (!data || !Array.isArray(data.points) || !data.points.length) throw new Error("A route needs at least one point.");
    const {points, boundary, water, spacing, tolerance, ways, pattern, coverTrails, keepTargets, autoLimit} = data;
    if (pattern === "auto-sweep") {
      self.postMessage(GpxRouteGeometry.autoSweep(points,boundary,water,tolerance));
      return;
    }
    if (ways) {
      importScripts("route-trails.js?v=4");
      const allowed = GpxRouteGeometry.makeSegmentCheck(boundary, water);
      const backup = pattern === "hybrid" ? loop => GpxRouteGeometry.constrain(loop, boundary, water) : null;
      self.postMessage(GpxRouteTrails.plan(ways, points, tolerance, allowed, backup, coverTrails, autoLimit));
      return;
    }
    // Check the closing leg too. The app closes its own polyline and GPX.
    const loop = GpxRouteGeometry.constrain([...points, points[0]], boundary, water, spacing, tolerance, pattern, keepTargets);
    self.postMessage({route: loop.slice(0, -1)});
  } catch (error) {
    self.postMessage({error: error.message});
  }
};
