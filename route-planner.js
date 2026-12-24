/* Public route-pattern planner shared by the V2 editor.
 * It contains only public route planning behavior. OSM requests are
 * bounded to the two public Overpass endpoints and are cancelled with builds.
 */
(function (root) {
  "use strict";
  let osmBusy = false;
  const osmQueue = [];
  async function queueOsmQuery(query, center, signal) {
    if (!query || query.length > 350000 || !Number.isFinite(center?.lat) || !Number.isFinite(center?.lon)) {
      throw new Error("The OSM request was outside the allowed bounds.");
    }
    if (signal?.aborted) throw new Error("OSM lookup cancelled.");
    return new Promise((resolve, reject) => {
      const job = {query, center, signal, resolve, reject};
      const cancel = () => { const index = osmQueue.indexOf(job); if (index >= 0) osmQueue.splice(index, 1); reject(new Error("OSM lookup cancelled.")); };
      job.cancel = cancel;
      signal?.addEventListener("abort", cancel, {once: true});
      osmQueue.push(job);
      void drainOsmQueue();
    });
  }
  async function drainOsmQueue() {
    if (osmBusy || !osmQueue.length) return;
    osmBusy = true;
    const job = osmQueue.shift();
    job.signal?.removeEventListener("abort", job.cancel);
    try {
      let lastError = null;
      for (const endpoint of OVERPASS_ENDPOINTS) {
        if (job.signal?.aborted) throw new Error("OSM lookup cancelled.");
        const controller = new AbortController();
        const abort = () => controller.abort();
        const timeout = setTimeout(abort, 25000);
        job.signal?.addEventListener("abort", abort, {once: true});
        try {
          const response = await fetch(`${endpoint}?${new URLSearchParams({data: job.query})}`, {signal: controller.signal});
          if (!response.ok) throw new Error(`OSM returned HTTP ${response.status}.`);
          const payload = await response.json();
          if (!payload || !Array.isArray(payload.elements)) throw new Error("OSM returned an invalid response.");
          job.resolve({payload, warning: ""});
          lastError = null;
          break;
        } catch (error) {
          if (job.signal?.aborted) { job.reject(new Error("OSM lookup cancelled.")); lastError = null; break; }
          lastError = error;
        } finally {
          job.signal?.removeEventListener("abort", abort);
          clearTimeout(timeout);
        }
      }
      if (lastError) job.reject(new Error(`OSM lookup failed. ${lastError.message}`));
    } finally {
      osmBusy = false;
      void drainOsmQueue();
    }
  }

  const usesWalkingPaths = pattern => pattern === "trails" || pattern === "hybrid";
  function walkingWay({type, tags = {}}, service = false) {
    if (type !== "way" || tags.area === "yes" || tags.indoor === "yes" || tags.construction
      || tags["access:conditional"] || tags["foot:conditional"]
      || tags["oneway:foot"] && tags["oneway:foot"] !== "no") return false;
    const allowed = ["yes", "designated", "permissive", "official"];
    if (tags.foot && !allowed.includes(tags.foot)) return false;
    if (!tags.foot && tags.access && !allowed.includes(tags.access)) return false;
    return (service && tags.highway === "service" && tags.access === "yes")
      || ["footway", "pedestrian", "path", "steps", "living_street"].includes(tags.highway)
      || (["cycleway", "track", "bridleway", "service"].includes(tags.highway) && allowed.includes(tags.foot));
  }
  function constrained(points, boundary, water, signal, options, tolerance, ways = null, keepTargets = false) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      let worker;
      try { worker = new Worker("route-worker.js?v=1"); } catch (error) { reject(error); return; }
      const finish = (value, error) => { signal?.removeEventListener("abort", cancel); worker.terminate(); error ? reject(new Error(error)) : resolve(value); };
      const cancel = () => finish(null, "Route build cancelled.");
      signal?.addEventListener("abort", cancel, {once: true});
      worker.onerror = () => finish(null, "Could not start boundary routing. Reload V2 and retry.");
      worker.onmessage = ({data}) => {
        if (ways) return finish(data, data.error);
        const route = data.route?.map(point => point.detour ? point : points[point.index]);
        finish(options.pattern === "auto-sweep" ? {...data, route} : route, data.error);
      };
      worker.postMessage({points: points.map(({lat, lon, approach}, index) => ({lat, lon, index, approach})),
        boundary, water, spacing: options.spacing, pattern: options.pattern, coverTrails: options.coverTrails,
        tolerance, ways, keepTargets, autoLimit: MAX_ROUTE_TOLERANCE_METERS});
    });
  }
  let lastTrails = null;
  async function loadTrails(boundary, signal) {
    const box = root.GpxRouteWater.finiteBox(boundary);
    const bbox = [box.minLat, box.minLon, box.maxLat, box.maxLon].join(",");
    if (lastTrails?.bbox === bbox) return lastTrails;
    const query = `[out:json][timeout:20];way["highway"~"^(footway|pedestrian|path|steps|living_street|cycleway|track|bridleway|service)$"](${bbox});out geom;`;
    const result = await queueOsmQuery(query, {lat: (box.minLat + box.maxLat) / 2, lon: (box.minLon + box.maxLon) / 2}, signal);
    signal?.throwIfAborted();
    if (result.payload.remark) throw new Error("Incomplete walking paths from OSM. Retry the lookup.");
    const ways = result.payload.elements.filter(way => walkingWay(way, true));
    if (!ways.length) throw new Error("No eligible OSM walking paths found. Choose another pattern or boundary.");
    if (ways.reduce((total, way) => total + (way.nodes?.length || 0), 0) > 100000) throw new Error("Too many walking paths. Choose a smaller boundary.");
    return (lastTrails = {bbox, ways, warning: result.warning || ""});
  }
  let lastWater = null;
  async function routeWater(boundary, options, signal) {
    if (!options.water) return [];
    const key = JSON.stringify(boundary);
    if (lastWater?.key === key) return lastWater.water;
    try {
      const water = await root.GpxRouteWater.load(boundary, signal);
      return (lastWater = {key, water}).water;
    } catch (error) { throw new Error(`Water check failed. ${error.message} Retry or turn off “Avoid mapped water”.`); }
  }
  async function orderPoints(points, options, signal) {
    if (options.spacing || options.pattern === "trails") return points;
    if (!["optimized", "hybrid"].includes(options.pattern)) return GpxRoutePatterns.order(points, options.pattern);
    const ordered = await optimizeRouteAsync(points, showOptimizationProgress);
    signal?.throwIfAborted();
    return ordered;
  }
  async function planLoop(points, tolerance, options, signal) {
    const trails = usesWalkingPaths(options.pattern);
    const hybrid = options.pattern === "hybrid";
    const boundary = options.inside ? routeBoundaryGeometry(points) : null;
    const [water, ordered] = await Promise.all([routeWater(boundary, options, signal), orderPoints(points, options, signal)]);
    signal?.throwIfAborted();
    if (!options.inside) return {route: simplifyRouteForTolerance(ordered, points, tolerance), note: "Direct connections · no boundary or water checks."};
    const fit = options.pattern === "trails" ? null : GpxRouteGeometry.fitPass(points, boundary, water, tolerance, MAX_ROUTE_TOLERANCE_METERS);
    if (fit) tolerance = fit.tolerance;
    const routeBoundary = fit?.connected || boundary;
    const routeObstacles = fit?.connected ? [] : water;
    if (trails) {
      const {ways, warning} = await loadTrails(boundary, signal);
      const eligible = options.service ? ways : ways.filter(way => walkingWay(way));
      const anchors = hybrid && fit.approaches.size ? ordered.map(point => fit.approaches.has(point) ? {...point, approach: fit.approaches.get(point)} : point) : ordered;
      const result = await constrained(anchors, routeBoundary, routeObstacles, signal, options, tolerance, eligible);
      tolerance = result.tolerance ?? tolerance;
      if (hybrid && !routeCoversTargets(result.route, points, tolerance)) throw new Error("The hybrid loop missed a target. Reduce the pass distance and retry.");
      const covered = new Set(result.covered);
      const missed = points.filter((_, index) => !covered.has(index));
      const notes = [`${covered.size} of ${points.length} targets within ${tolerance} m · ${Math.round(result.repeatedMeters)} m retraced.`];
      if (options.coverTrails) notes.push(`${(result.uniqueMeters / 1000).toFixed(2)} of ${(result.availableMeters / 1000).toFixed(2)} km of mapped paths covered.`);
      if (hybrid) notes.push(`${Math.round(result.offTrailMeters || 0)} m off trail (purple). Check access before walking.`);
      if (missed.length) notes.push(`${missed.length} missed (grey).`);
      return {route: result.route, missed, tolerance, note: [...notes, warning, water.warning].filter(Boolean).join(" ")};
    }
    const waterNote = !options.water ? "Water unchecked" : !water.length ? "No mapped water areas found" : `${water.length} mapped water area${water.length === 1 ? "" : "s"} checked`;
    if (options.pattern === "auto-sweep") {
      const result = await constrained(points, boundary, water, signal, options, tolerance);
      if (!routeCoversTargets(result.route, points, tolerance)) throw new Error("Auto sweep missed a target. Try a larger pass distance.");
      const direction = result.bearing === 90 ? "East–west" : result.bearing === 0 ? "North–south" : `Diagonal · ${result.bearing}° from north`;
      const estimate = tolerance > 0 ? `≈${(result.coverage * 100).toFixed(1)}% area covered` : "Set a positive pass distance to estimate coverage";
      return {route: result.route, tolerance, note: `${direction} · ${result.spacing.toFixed(1)} m spacing · ${estimate}. ${waterNote}. ${water.warning || ""}`.trim()};
    }
    const simplified = options.spacing ? ordered : simplifyRouteForTolerance(ordered, points, tolerance);
    let route = await constrained(simplified, routeBoundary, routeObstacles, signal, options, tolerance);
    if ((simplified.length < ordered.length || (options.spacing && tolerance > 0)) && !routeCoversTargets(route, points, tolerance)) {
      route = await constrained(ordered, routeBoundary, routeObstacles, signal, options, tolerance, null, true);
      if (!routeCoversTargets(route, points, tolerance)) throw new Error("The route missed a target after boundary checks. Try a smaller coverage spacing.");
    }
    const bends = route.filter(point => point.detour).length;
    return {route, tolerance, note: `Inside outline · ${bends} added turn${bends === 1 ? "" : "s"} · ${waterNote}. ${water.warning || ""}`.trim()};
  }
  root.queueOsmQuery = queueOsmQuery;
  root.GpxRoutePlanner = { planLoop };
})(typeof globalThis !== "undefined" ? globalThis : window);
