/* Boundary-aware route geometry for small local walks. Coordinates are lon/lat. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(
    require("./vendor/polygon-clipping.js"), require("./route-patterns.js"));
  else root.GpxRouteGeometry = factory(root.polygonClipping, root.GpxRoutePatterns);
})(typeof globalThis !== "undefined" ? globalThis : this, function (clip, routePatterns) {
  "use strict";
  const EPS = 1e-10;
  const MAX_EDGES = 260000;
  const finite = (v) => typeof v === "number" && Number.isFinite(v);
  const point = (lon, lat, extra) => ({ lon, lat, ...(extra || {}) });
  const asRing = (ring) => (Array.isArray(ring) ? ring : []).map((value) => {
    if (Array.isArray(value)) return { lon: value[0], lat: value[1] };
    return { lon: value?.lon, lat: value?.lat };
  }).filter((p) => finite(p.lon) && finite(p.lat));
  const asPolygons = (geometry) => {
    if (!geometry) return [];
    if (geometry.type === "Polygon") return [geometry.coordinates || []];
    if (geometry.type === "MultiPolygon") return geometry.coordinates || [];
    return [];
  };
  const closeRing = (ring) => {
    const clean = asRing(ring);
    if (clean.length > 1 && Math.abs(clean[0].lon - clean[clean.length - 1].lon) <= EPS
      && Math.abs(clean[0].lat - clean[clean.length - 1].lat) <= EPS) clean.pop();
    return clean;
  };
  const rawMulti = (geometry) => asPolygons(geometry).map((poly) => poly.map((ring) => asRing(ring)
    .map((p) => [p.lon, p.lat])));
  function navigablePolygons(boundaryGeometry, waterGeometries) {
    const boundary = rawMulti(boundaryGeometry);
    const waters = (Array.isArray(waterGeometries) ? waterGeometries : [waterGeometries]).filter(Boolean)
      .flatMap(rawMulti);
    if (!waters.length) return boundary.map((poly) => poly.map(closeRing));
    if (!clip?.difference) throw new Error("Polygon clipping is unavailable for water-aware routing.");
    return clip.difference(boundary, ...waters).map((poly) => poly.map(closeRing));
  }
  const ringEdges = (ring) => {
    const result = [];
    for (let i = 0; i < ring.length; i += 1) result.push([ring[i], ring[(i + 1) % ring.length]]);
    return result;
  };
  function reflexVertices(navigable) {
    const result = [];
    const seen = new Set();
    for (const poly of navigable) for (let ringIndex = 0; ringIndex < poly.length; ringIndex += 1) {
      const ring = poly[ringIndex];
      let area = 0;
      for (let i = 0; i < ring.length; i += 1) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        area += a.lon * b.lat - b.lon * a.lat;
      }
      const freeSide = (ringIndex === 0 ? 1 : -1) * Math.sign(area || 1);
      for (let i = 0; i < ring.length; i += 1) {
        const prev = ring[(i + ring.length - 1) % ring.length];
        const current = ring[i];
        const next = ring[(i + 1) % ring.length];
        if (Math.sign(orient(prev, current, next)) === -freeSide) {
          const key = current.lon + "," + current.lat;
          if (!seen.has(key)) { seen.add(key); result.push(current); }
        }
      }
    }
    return result;
  }
  const orient = (a, b, c) => (b.lon - a.lon) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lon - a.lon);
  const between = (v, a, b) => v >= Math.min(a, b) - EPS && v <= Math.max(a, b) + EPS;
  function onSegment(p, a, b) {
    return Math.abs(orient(a, b, p)) <= EPS * (Math.abs(b.lon - a.lon) + Math.abs(b.lat - a.lat))
      && between(p.lon, a.lon, b.lon) && between(p.lat, a.lat, b.lat);
  }
  function pointInRing(p, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if (onSegment(p, a, b)) return 2;
      if ((a.lat > p.lat) !== (b.lat > p.lat)
        && p.lon < (b.lon - a.lon) * (p.lat - a.lat) / (b.lat - a.lat) + a.lon) inside = !inside;
    }
    return inside ? 1 : 0;
  }
  function polygonContains(p, polygon) {
    const outer = polygon[0];
    if (outer.length < 3 || !pointInRing(p, outer)) return false;
    for (let i = 1; i < polygon.length; i += 1) if (pointInRing(p, polygon[i]) === 1) return false;
    return true;
  }
  function allowed(p, navigable) {
    return navigable.some((poly) => polygonContains(p, poly));
  }
  function intersectParameters(a, b, c, d) {
    const r = { lon: b.lon - a.lon, lat: b.lat - a.lat };
    const s = { lon: d.lon - c.lon, lat: d.lat - c.lat };
    const denom = r.lon * s.lat - r.lat * s.lon;
    const q = { lon: c.lon - a.lon, lat: c.lat - a.lat };
    const cross = q.lon * r.lat - q.lat * r.lon;
    // Cross products have squared units. Scale the linear tolerance so that
    // metre-scale edges do not disappear when represented in degrees.
    const scale = Math.abs(r.lon) + Math.abs(r.lat);
    if (Math.abs(denom) <= EPS * scale) {
      if (Math.abs(cross) > EPS * scale) return [];
      const rr = r.lon * r.lon + r.lat * r.lat;
      if (rr <= EPS * EPS) return [0];
      return [((c.lon - a.lon) * r.lon + (c.lat - a.lat) * r.lat) / rr,
        ((d.lon - a.lon) * r.lon + (d.lat - a.lat) * r.lat) / rr]
        .filter((t) => t >= -EPS && t <= 1 + EPS);
    }
    const t = (q.lon * s.lat - q.lat * s.lon) / denom;
    const u = (q.lon * r.lat - q.lat * r.lon) / denom;
    return t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS ? [t] : [];
  }
  function segmentAllowed(a, b, navigable, edges) {
    const cuts = [0, 1];
    const west = Math.min(a.lon, b.lon) - EPS, east = Math.max(a.lon, b.lon) + EPS;
    const south = Math.min(a.lat, b.lat) - EPS, north = Math.max(a.lat, b.lat) + EPS;
    for (const [c, d] of edges) {
      if (Math.max(c.lon,d.lon) < west || Math.min(c.lon,d.lon) > east ||
          Math.max(c.lat,d.lat) < south || Math.min(c.lat,d.lat) > north) continue;
      cuts.push(...intersectParameters(a, b, c, d));
    }
    cuts.sort((x, y) => x - y);
    const unique = [];
    for (const t of cuts) if (!unique.length || Math.abs(t - unique[unique.length - 1]) > EPS) unique.push(Math.max(0, Math.min(1, t)));
    for (let i = 0; i < unique.length - 1; i += 1) {
      const t = (unique[i] + unique[i + 1]) / 2;
      if (!allowed(point(a.lon + (b.lon - a.lon) * t, a.lat + (b.lat - a.lat) * t), navigable)) return false;
    }
    return true;
  }
  const distance = (a, b) => Math.hypot((a.lon - b.lon) * Math.cos((a.lat + b.lat) * Math.PI / 360), a.lat - b.lat);
  function graphFor(navigable, edges) {
    const vertices = reflexVertices(navigable);
    if (vertices.length * (vertices.length - 1) / 2 > MAX_EDGES) {
      throw new Error("The boundary is too detailed for constrained routing. Choose a smaller area.");
    }
    // Cache only tested visibility pairs. Short detours rarely need to
    // inspect the far side of the park. 0 unknown, 1 blocked, 2 clear.
    const visibility = new Uint8Array(vertices.length ** 2);
    const maxLat = edges.reduce((v,[p])=>Math.max(v,Math.abs(p.lat)),0);
    return { vertices, edges, visibility, minScale:Math.cos(maxLat * Math.PI / 180) };
  }
  function shortestPath(start, end, navigable, graph) {
    const {vertices,edges,visibility,minScale} = graph;
    const n = vertices.length;
    // A* lower bound uses the smallest longitude scale anywhere in the
    // outline, so no candidate that might improve the path is pruned.
    const estimate = vertices.map(v=>Math.hypot((v.lon-end.lon)*minScale,v.lat-end.lat));
    const direct = vertices.map(v=>distance(start,v));
    const dist = direct.slice();
    const prev = new Int32Array(n).fill(-1);
    const done = new Uint8Array(n);
    const expanded = [];
    let goal = -1, best = Infinity;
    for (;;) {
      let current = -1, score = best;
      for (let j=0;j<n;j++) {
        if (!done[j] && dist[j]+estimate[j] < score) {
          current = j;
          score = dist[j]+estimate[j];
        }
      }
      if (current < 0) break;
      // Test only the best pending arrival. If blocked, consider the next
      // cheapest predecessor before settling this corner.
      const p = vertices[current], parent = prev[current];
      let state = parent < 0 ? 0 : visibility[parent*n+current];
      if (!state) {
        state = segmentAllowed(parent < 0 ? start : vertices[parent],p,navigable,edges) ? 2 : 1;
        if (parent >= 0) visibility[parent*n+current] = visibility[current*n+parent] = state;
      }
      if (state === 1) {
        if (parent < 0) direct[current] = Infinity;
        dist[current] = direct[current];
        prev[current] = -1;
        for (const j of expanded) {
          if (visibility[j*n+current] === 1) continue;
          const via = dist[j]+distance(vertices[j],p);
          if (via < dist[current]) { dist[current] = via; prev[current] = j; }
        }
        continue;
      }
      done[current] = 1;
      expanded.push(current);
      const finish = dist[current]+distance(p,end);
      if (finish < best && segmentAllowed(p,end,navigable,edges)) {
        goal = current;
        best = finish;
      }
      for (let j=0;j<n;j++) {
        if (done[j] || visibility[current*n+j] === 1) continue;
        const via = dist[current]+distance(p,vertices[j]);
        if (via < dist[j]) { dist[j] = via; prev[j] = current; }
      }
    }
    if (goal < 0) throw new Error("No navigable path exists between these points within the selected OSM boundary.");
    const path = [end];
    for (let cursor=goal;cursor>=0;cursor=prev[cursor]) path.push(vertices[cursor]);
    path.push(start);
    return path.reverse();
  }
  const pointToSegment = (p, a, b) => {
    const dx = b.lon - a.lon;
    const dy = b.lat - a.lat;
    const scale2 = Math.cos(p.lat * Math.PI / 180) ** 2;
    const length = dx * dx * scale2 + dy * dy;
    if (length <= EPS * EPS) return distance(p, a);
    const t = Math.max(0, Math.min(1, ((p.lon - a.lon) * dx * scale2 + (p.lat - a.lat) * dy) / length));
    return distance(p, point(a.lon + dx * t, a.lat + dy * t));
  };
  // If a group of visits is across water from both neighboring turns, try
  // serving it from a visible pass instead of walking around the obstacle twice.
  function reassignBlockedVisits(ordered, turns, navigable, edges) {
    const clear = (a,b) => segmentAllowed(a,b,navigable,edges);
    for (let i = 1; i < ordered.length - 1; i++) {
      const a = ordered[i-1], first = ordered[i];
      if (turns.has(first) || clear(a,first)) continue;
      let end = i;
      while (end + 1 < ordered.length && !turns.has(ordered[end+1]) && clear(ordered[end],ordered[end+1])) end++;
      const last = ordered[end], b = ordered[end+1];
      if (!b || clear(last,b) || !clear(a,b)) continue;
      // The straight-line saving is a lower bound, so we can reject expensive
      // insertions without computing the paths around the obstacle.
      let best = distance(a,first) + distance(last,b) - distance(a,b);
      let insert = -1, reverse = false;
      for (let j = 1; j < ordered.length; j++) {
        if (j >= i && j <= end+1) continue;
        const u = ordered[j-1], v = ordered[j];
        for (const flip of [false,true]) {
          const p = flip ? last : first, q = flip ? first : last;
          const cost = distance(u,p) + distance(q,v) - distance(u,v);
          if (cost >= best || !clear(u,v) || !clear(u,p) || !clear(q,v)) continue;
          best = cost;
          insert = j;
          reverse = flip;
        }
      }
      if (insert < 0) continue;
      const group = ordered.splice(i,end-i+1);
      ordered.splice(insert > i ? insert-group.length : insert,0,...(reverse ? group.reverse() : group));
    }
  }
  // Each pair of scanline intersections bounds a dry interval. Join intervals
  // through the same visibility graph used for ordinary point-to-point legs.
  function sweepLoop(points, edges, spacing, tolerance, pattern, navigable, joins, rowCount) {
    const bounds = {lon:[Infinity,-Infinity], lat:[Infinity,-Infinity]};
    for (const [p] of edges) for (const axis of ["lon","lat"]) {
      bounds[axis][0] = Math.min(bounds[axis][0], p[axis]);
      bounds[axis][1] = Math.max(bounds[axis][1], p[axis]);
    }
    const metres = {lat:111195, lon:111195 * Math.cos((bounds.lat[0]+bounds.lat[1])*Math.PI/360)};
    const span = axis => (bounds[axis][1]-bounds[axis][0])*metres[axis];
    let [along, across] = span("lon") >= span("lat") ? ["lon","lat"] : ["lat","lon"];
    if (pattern === "zigzag-ew") [along, across] = ["lon", "lat"];
    if (pattern === "zigzag-ns") [along, across] = ["lat", "lon"];
    const radial = pattern === "spiral" || pattern === "perimeter";
    // One straight pass reaches a band of ground on both sides, even without pins.
    const width = radial ? spacing : Math.max(spacing, 2 * tolerance);
    const count = rowCount ?? Math.max(1, Math.ceil(span(across) / width));
    if (!Number.isFinite(count) || count > 300) throw new Error("Choose wider sweep spacing or a smaller boundary.");
    const step = (bounds[across][1]-bounds[across][0]) / count;
    const rows = Array.from({length:count}, () => []);
    for (const p of points) {
      const index = Math.floor((p[across]-bounds[across][0])/step);
      rows[Math.max(0,Math.min(index,count-1))].push(p);
    }
    let turns = 0;
    rows.forEach((row,i) => {
      const level = bounds[across][0] + (i + 0.5)*step;
      const cuts = [];
      for (const [a,b] of edges) {
        if ((a[across] > level) === (b[across] > level)) continue;
        cuts.push(a[along] + (level-a[across])*(b[along]-a[along])/(b[across]-a[across]));
      }
      cuts.sort((a,b) => a-b);
      for (let j=1; j<cuts.length; j+=2) {
        if (cuts[j]-cuts[j-1] <= EPS) continue;
        if ((turns += 2) > 1200) throw new Error("Too many sweep turns. Increase spacing or use a smaller area.");
        const inset = Math.min(1 / metres[along], (cuts[j]-cuts[j-1])/4);
        for (const value of [cuts[j-1]+inset, cuts[j]-inset]) {
          row.push({[across]:level, [along]:value, detour:true});
        }
      }
      row.sort((a,b) => a[along] - b[along]);
    });
    const passes = [];
    const samples = [];
    for (const row of rows) {
      const ends = row.filter(p => p.detour);
      for (let i = 0; i + 1 < ends.length; i += 2) {
        const a = ends[i], b = ends[i+1];
        passes.push([a,b]);
        if (!radial) continue;
        // Radial patterns need samples throughout each strip, not just its ends.
        const steps = Math.max(1, Math.ceil(distance(a,b) * 111195.08 / spacing));
        if (samples.length + steps > 4000) throw new Error("Increase coverage spacing or choose a smaller area.");
        for (let j = 0; j <= steps; j++) {
          samples.push(point(a.lon + (b.lon-a.lon)*j/steps, a.lat + (b.lat-a.lat)*j/steps, {detour:true}));
        }
      }
    }
    const needed = p => p.detour || p.shore || !(tolerance > 0) || !(radial
      ? samples.some(s => distance(p,s)*111195.08 <= tolerance)
      : passes.some(([a,b]) => pointToSegment(p,a,b)*111195.08 <= tolerance));
    let ordered;
    if (radial) {
      ordered = routePatterns.order([...points.filter(needed), ...samples], pattern);
    } else {
      const planned = rows.map(row => row.filter(needed));
      const strips = rows.map((row,index) => {
        const level = bounds[across][0] + (index + 0.5)*step;
        // Keep each swath inside its own strip where possible. Bends beyond
        // this margin would cover ground reserved for the neighboring pass.
        const margin = Math.max(0, step / 2 - tolerance / metres[across]);
        const approach = p => {
          if (!tolerance || p.detour || p.shore) return p;
          const delta = level - p[across];
          if (Math.abs(delta) <= margin) return p;
          const neighbor = planned[index - Math.sign(delta)];
          if (!neighbor?.some((b,i) => i && pointToSegment(p,neighbor[i-1],b)*111195.08 < 2*tolerance)) return p;
          const shift = Math.min(Math.abs(delta) - margin, 0.995 * tolerance / metres[across]);
          const q = {[along]:p[along], [across]:p[across] + Math.sign(delta)*shift, detour:true};
          return allowed(q,navigable) && distance(p,q)*111195.08 <= tolerance ? q : p;
        };
        const strip = planned[index].map(approach);
        // A visit between the ends of a pass can bend it away from another
        // target. Restore only the missed visits before checking the final loop.
        if (tolerance > 0) {
          for (const p of row) {
            if (strip.includes(p) || strip.some((b,i) => i && pointToSegment(p,strip[i-1],b)*111195.08 <= tolerance)) continue;
            const pos = strip.findIndex(q => q[along] > p[along]);
            strip.splice(pos < 0 ? strip.length : pos, 0, approach(p));
          }
        }
        return strip;
      }).filter(row => row.length);
      ordered = [];
      for (const [i,row] of strips.entries()) {
        const prev = ordered.at(-1);
        const reverse = pattern === "optimized"
          ? prev && distance(prev,row.at(-1)) < distance(prev,row[0])
          : i % 2;
        ordered.push(...(reverse ? row.reverse() : row));
        joins.add(ordered.at(-1)); // Includes the link back to the first row.
      }
      if (tolerance > 0) reassignBlockedVisits(ordered, new Set(passes.flat()), navigable, edges);
    }
    const first = ordered.findIndex(p => !p.detour);
    const anchor = first >= 0 ? first : ordered.findIndex(p => p.detour);
    if (anchor < 0) throw new Error("The selected boundary has no usable sweep path.");
    return [...ordered.slice(anchor), ...ordered.slice(0, anchor), ordered[anchor]];
  }
  // Compare a connector with gentle bends on either side of it. Only count
  // dry ground that the rest of the closed loop does not already reach.
  function spreadJoins(loop, joins, targets, radius, navigable, edges) {
    const unit = 111195.08;
    const reach = radius / unit;
    const near = (p,a,b) => pointToSegment(p,a,b) <= reach;
    const clear = (a,b) => segmentAllowed(a,b,navigable,edges);
    // A clipped row can end in a short out-and-back around a shoreline
    // corner. Trim the tip only if its whole centreline stays within reach.
    for (let i=loop.length-2; i>0 && loop.length>3; i--) {
      const a=loop[i-1], tip=loop[i], b=loop[i+1];
      if (!tip.detour || tip.shore || !near(tip,a,b)) continue;
      const via = distance(a,tip)+distance(tip,b);
      if (distance(a,b)>via*0.65 || !clear(a,b)) continue;
      if (targets.some(p=>(near(p,a,tip)||near(p,tip,b)) && !near(p,a,b))) continue;
      if (joins.has(tip)) joins.add(b);
      loop.splice(i,1);
      i--; // Keep both endpoints of the tested shortcut.
    }
    // Bound dry-land sampling on large outlines. Oversized connectors can
    // use fewer longitudinal samples without skipping the rest of the loop.
    let budget = 12000;
    for (let i=loop.length-1; i>0; i--) {
      const a = loop[i-1], b = loop[i];
      if (!joins.has(b)) continue;
      const length = distance(a,b);
      if (length < 2*reach || length > 100*reach) continue;
      const scale = Math.cos((a.lat+b.lat)*Math.PI/360);
      const dx = b.lon-a.lon, dy = b.lat-a.lat;
      const offset = (t,r) => point(a.lon+t*dx-r*dy/scale, a.lat+t*dy+r*dx*scale, {detour:true});
      const steps = Math.min(100,Math.ceil(4*length/reach));
      if ((budget -= 16*steps) < 0) break;
      const samples = [];
      const other = [];
      const pad = 3*reach;
      for (let j=1; j<loop.length; j++) {
        if (i===j) continue;
        const u=loop[j-1], v=loop[j];
        if (Math.max(u.lat,v.lat)<Math.min(a.lat,b.lat)-pad || Math.min(u.lat,v.lat)>Math.max(a.lat,b.lat)+pad ||
            Math.max(u.lon,v.lon)<Math.min(a.lon,b.lon)-pad/scale || Math.min(u.lon,v.lon)>Math.max(a.lon,b.lon)+pad/scale) continue;
        other.push([u,v]);
      }
      const elsewhere = p => other.some(([u,v])=>near(p,u,v));
      for (let x=0; x<steps; x++) for (let y=-8; y<8; y++) {
        const p = offset((x+0.5)/steps,(y+0.5)*reach/(4*length));
        if (!elsewhere(p) && allowed(p,navigable)) samples.push(p);
      }
      const required = targets.filter(p=>near(p,a,b) && !elsewhere(p));
      const area = length*reach/(4*steps);
      let best = samples.filter(p=>near(p,a,b)).length*area, bend;
      for (const t of [0.5,0.25,0.75]) for (const side of [-1,1,-0.5,0.5]) {
        const q = offset(t,side*reach/length);
        const extra = distance(a,q)+distance(q,b)-length;
        const reaches = p=>near(p,a,q) || near(p,q,b);
        if (extra>length*0.15 || !required.every(reaches)) continue;
        const score = samples.filter(reaches).length*area - extra*reach;
        if (score>best+area && allowed(q,navigable) && clear(a,q) && clear(q,b)) {
          best=score;
          bend=q;
        }
      }
      if (bend) loop.splice(i,0,bend);
    }
  }
  // A fountain or lake pin may be reachable from its bank. Keep the original
  // target for display and measure the pass against it, not the replacement.
  function nearestBank(p, edges) {
    const scale = Math.cos(p.lat * Math.PI / 180);
    let nearest, gap = Infinity;
    for (const [a,b] of edges) {
      const x = (b.lon-a.lon)*scale, y = b.lat-a.lat;
      const t = Math.max(0,Math.min(1,((p.lon-a.lon)*scale*x+(p.lat-a.lat)*y)/(x*x+y*y || 1)));
      const q = point(a.lon+t*(b.lon-a.lon),a.lat+t*y);
      const metres = distance(p,q)*111195.08;
      if (metres < gap) { nearest = q; gap = metres; }
    }
    return {nearest,gap};
  }
  function bankPoint(p, edges, tolerance) {
    const {nearest,gap} = nearestBank(p,edges);
    if (gap > tolerance || !nearest) {
      const tip = gap <= 80 ? `Try a pass distance of at least ${Math.ceil(gap)} m.` : "Remove the unreachable point or adjust the boundary.";
      throw new Error(`A target cannot be reached within ${tolerance} m while staying inside the OSM boundary and outside water. ${tip}`);
    }
    return {...nearest, shore:true};
  }
  // The whole loop must use one dry polygon. An island pin can still be
  // covered from the opposite bank, just like a pin in the water itself.
  function fitConnectedArea(points, polygons, requested, limit) {
    let best;
    candidate: for (const polygon of polygons) {
      let tolerance=requested, edges;
      const approaches=new Map();
      for (const p of points) {
        if (polygonContains(p,polygon)) continue;
        edges ??= polygon.flatMap(ringEdges);
        const {nearest,gap}=nearestBank(p,edges);
        if (!nearest || gap>limit || (best && gap>best.tolerance)) continue candidate;
        tolerance=Math.max(tolerance,Math.ceil(gap));
        approaches.set(p,nearest);
      }
      if (!best || tolerance<best.tolerance || approaches.size<best.approaches.size) {
        best={polygon,tolerance,approaches};
        if (!approaches.size) break;
      }
    }
    if (!best && polygons.length>1) throw new Error(`No navigable path connects these separate areas within ${limit} m. Select points in one connected area or adjust the boundary.`);
    if (!best) throw new Error(`A target is more than ${limit} m from the usable area. Remove it or adjust the boundary.`);
    return best;
  }
  function fitPass(points, boundary, water, requested, limit) {
    const navigable = navigablePolygons(boundary,water);
    if (!navigable.length) throw new Error("No dry area remains inside this boundary.");
    const {polygon,tolerance,approaches}=fitConnectedArea(points,navigable,requested,limit);
    const connected = navigable.length>1 ? {type:"Polygon",coordinates:polygon.map(ring=>ring.map(p=>[p.lon,p.lat]))} : null;
    return {tolerance,approaches,connected};
  }
  function constrain(route, boundaryGeometry, waterGeometries = [], spacing = 0, tolerance = 0, pattern = "sweep", keepTargets = false) {
    if (!Array.isArray(route) || route.length < 2) throw new Error("A route needs at least two points.");
    const polygons = navigablePolygons(boundaryGeometry, waterGeometries);
    const navigable = polygons.length>1 ? [fitConnectedArea(route,polygons,tolerance,tolerance).polygon] : polygons;
    if (!navigable.length) throw new Error("A valid OSM boundary is required for constrained routing.");
    const edges = navigable.flatMap((poly) => poly.flatMap(ringEdges));
    return routeInArea(route,{navigable,edges},spacing,tolerance,pattern,keepTargets);
  }
  // Rotate only the sweep grid. The visibility graph, water checks and final
  // distance measurements stay in geographic coordinates for every bearing.
  function diagonalFrame(area,bearing,scale) {
    const origin=area.edges[0][0];
    const angle=bearing*Math.PI/180, sin=Math.sin(angle), cos=Math.cos(angle);
    const project=p=>{
      const x=(p.lon-origin.lon)*scale, y=p.lat-origin.lat;
      return point(x*sin+y*cos,y*sin-x*cos);
    };
    const unproject=p=>point(origin.lon+(p.lon*sin-p.lat*cos)/scale,
      origin.lat+p.lon*cos+p.lat*sin,{detour:true});
    const navigable=area.navigable.map(poly=>poly.map(ring=>ring.map(project)));
    return {project,unproject,navigable,edges:navigable.flatMap(poly=>poly.flatMap(ringEdges))};
  }
  function routeInArea(route,area,spacing,tolerance,pattern,keepTargets,rowCount,frame) {
    const {navigable,edges} = area;
    let source = route.map((p) => point(Number(p.lon), Number(p.lat), p));
    if (source.some((p) => !finite(p.lon) || !finite(p.lat))) throw new Error("The route contains an invalid coordinate.");
    source = source.map(p => allowed(p,navigable) ? p : bankPoint(p,edges,tolerance));
    const joins = new Set();
    if (spacing) {
      const grid=frame || area;
      const original=new Map();
      const pins=source.slice(0,-1).map(p=>{
        if (!frame) return p;
        const local={...p,...frame.project(p)};
        original.set(local,p);
        return local;
      });
      source=sweepLoop(pins,grid.edges,spacing,keepTargets ? 0 : Number(tolerance) || 0,
        frame ? "zigzag-ew" : pattern,grid.navigable,joins,rowCount);
      if (frame) {
        source=source.map(p=>{
          if (!original.has(p)) original.set(p,frame.unproject(p));
          const restored=original.get(p);
          if (joins.has(p)) joins.add(restored);
          return restored;
        });
      }
    }
    for (const p of source) if (p.shore) p.detour = true;
    const result = [source[0]];
    const joinEnds = new Set();
    for (let i = 1; i < source.length; i += 1) {
      const joining = joins.has(source[i-1]);
      if (joining) joinEnds.add(source[i]);
      if (segmentAllowed(source[i - 1], source[i], navigable, edges)) {
        result.push(source[i]);
        continue;
      }
      area.graph ??= graphFor(navigable, edges);
      const path = shortestPath(source[i - 1], source[i], navigable, area.graph);
      for (let j = 1; j < path.length; j += 1) {
        const p = path[j];
        result.push(p === source[i] ? source[i] : point(p.lon, p.lat, { detour: true }));
        if (joining) joinEnds.add(result.at(-1));
      }
    }
    if (joins.size && tolerance > 0 && !keepTargets) spreadJoins(result,joinEnds,route,tolerance,navigable,edges);
    return result;
  }
  // Sample the same dry land for every candidate, including disconnected
  // islands. Scanline intersections exclude holes without a polygon test per cell.
  function coverageGrid(polygons) {
    const edges = polygons.flatMap(poly=>poly.flatMap(ringEdges));
    let west=Infinity, east=-Infinity, south=Infinity, north=-Infinity;
    for (const [p] of edges) {
      west=Math.min(west,p.lon); east=Math.max(east,p.lon);
      south=Math.min(south,p.lat); north=Math.max(north,p.lat);
    }
    const dx=(east-west)/160, dy=(north-south)/160;
    if (!(dx>0 && dy>0)) throw new Error("The boundary has no measurable area.");
    const cells=[], starts=[];
    for (let y=0; y<160; y++) {
      starts.push(cells.length);
      const lat=south+(y+0.5)*dy, cuts=[];
      for (const [a,b] of edges) if ((a.lat>lat)!==(b.lat>lat)) {
        cuts.push(a.lon+(lat-a.lat)*(b.lon-a.lon)/(b.lat-a.lat));
      }
      cuts.sort((a,b)=>a-b);
      for (let i=1; i<cuts.length; i+=2) {
        for (let x=Math.ceil((cuts[i-1]-west)/dx-0.5); west+(x+0.5)*dx<cuts[i]; x++) {
          cells.push(point(west+(x+0.5)*dx,lat));
        }
      }
    }
    if (!cells.length) throw new Error("The boundary is too narrow to estimate coverage.");
    const scale=Math.cos((north+south)*Math.PI/360);
    starts.push(cells.length);
    return {cells,starts,south,dy,area:cells.length*dx*dy*scale,scale};
  }
  function measureSweep(loop,grid,radius) {
    const {cells,starts,south,dy,scale}=grid;
    const last=new Uint32Array(cells.length), first=new Uint8Array(cells.length);
    let length=0, covered=0, repeat=0;
    for (let i=1; i<loop.length; i++) {
      const a=loop[i-1], b=loop[i];
      length+=distance(a,b);
      if (!radius) continue;
      const low=Math.max(0,Math.floor((Math.min(a.lat,b.lat)-radius-south)/dy));
      const high=Math.min(starts.length-1,Math.ceil((Math.max(a.lat,b.lat)+radius-south)/dy));
      const west=Math.min(a.lon,b.lon)-radius/scale, east=Math.max(a.lon,b.lon)+radius/scale;
      for (let j=starts[low]; j<starts[high]; j++) {
        const p=cells[j];
        if (p.lon<west || p.lon>east || pointToSegment(p,a,b)>radius) continue;
        // Consecutive legs at a bend are one visit, including the loop seam.
        if (!last[j]) { covered++; first[j]=i===1; }
        else if (last[j]!==i-1) {
          repeat++;
          if (first[j]) first[j]=2; // Started on leg one and later returned.
        }
        last[j]=i;
      }
    }
    for (let j=0; j<cells.length; j++) {
      if (first[j]===2 && last[j]===loop.length-1) repeat--;
    }
    const coverage=covered/cells.length, overlap=repeat/cells.length;
    // Express both costs as fractions of the park. Coverage dominates, but
    // small gains cannot justify large amounts of retracing or extra walking.
    const score=radius ? coverage-0.035*(overlap+length*2*radius/grid.area) : -length;
    return {score,coverage,overlap};
  }
  function autoSweep(points,boundary,water,tolerance) {
    const polygons=navigablePolygons(boundary,water);
    if (!polygons.length || !points.length) throw new Error("Auto sweep needs a boundary and target points.");
    // A closed dry loop can only visit one connected component.
    const main=fitConnectedArea(points,polygons,tolerance,tolerance).polygon;
    const area={navigable:[main],edges:main.flatMap(ringEdges)};
    const grid=coverageGrid(polygons);
    const radius=tolerance/111195.08;
    const closed=[...points,points[0]];
    let best, failure;
    const finalists=[];
    for (const bearing of [90,0,15,30,45,60,75,105,120,135,150,165]) {
      const pattern=bearing===90 ? "zigzag-ew" : bearing===0 ? "zigzag-ns" : "diagonal";
      const frame=pattern==="diagonal" ? diagonalFrame(area,bearing,grid.scale) : null;
      const axis=bearing===0 ? "lon" : "lat";
      let low=Infinity, high=-Infinity;
      for (const [p] of (frame || area).edges) { low=Math.min(low,p[axis]); high=Math.max(high,p[axis]); }
      const span=(high-low)*111195.08*(axis==="lon"?grid.scale:1);
      // At zero reach visit pins exactly and use the dense manual preset.
      const width=2*tolerance || 50;
      const counts=new Set((radius ? [1,0.95,0.88] : [1]).map(f=>Math.min(300,Math.ceil(span/(width*f)))));
      function evaluate(count) {
        const spacing=span/count;
        let loop;
        try {
          loop=routeInArea(closed,area,spacing,tolerance,pattern,false,count,frame);
          if (!points.every(p=>loop.some((b,i)=>i && pointToSegment(p,loop[i-1],b)<=radius+1e-8))) {
            loop=routeInArea(closed,area,spacing,tolerance,pattern,true,count,frame);
          }
        } catch (error) {
          failure=error;
          return null;
        }
        const metrics=measureSweep(loop,grid,radius);
        if (!best || metrics.score>best.score) best={route:loop.slice(0,-1),...metrics,spacing,pattern,bearing};
        return metrics.score;
      }
      // Compare every bearing at its widest viable spacing before spending
      // more routing time on tighter rows for the strongest candidates.
      const remaining=[...counts];
      while (remaining.length) {
        const score=evaluate(remaining.shift());
        if (score===null) continue;
        if (remaining.length) finalists.push({score,remaining,evaluate});
        break;
      }
    }
    finalists.sort((a,b)=>b.score-a.score);
    for (const candidate of finalists.slice(0,3)) {
      for (const count of candidate.remaining) candidate.evaluate(count);
    }
    if (!best) throw failure;
    return best;
  }
  function makeSegmentCheck(boundaryGeometry, waterGeometries = []) {
    const navigable = navigablePolygons(boundaryGeometry, waterGeometries);
    if (!navigable.length) throw new Error("A valid OSM boundary is required for constrained routing.");
    const edges = navigable.flatMap((poly) => poly.flatMap(ringEdges));
    return (start, end) => {
      const a = point(Number(start?.lon), Number(start?.lat));
      const b = point(Number(end?.lon), Number(end?.lat));
      if (![a.lon, a.lat, b.lon, b.lat].every(finite)) return false;
      return allowed(a, navigable) && allowed(b, navigable) && segmentAllowed(a, b, navigable, edges);
    };
  }
  return { constrain, makeSegmentCheck, fitPass, autoSweep };
});
