/*
 * Build a closed route on the OSM walking/path network.  The caller supplies
 * already filtered Overpass ways and a segment guard for the selected outline
 * and water polygons.  This module deliberately keeps the graph local so a
 * failed or stale OSM response cannot alter the normal route patterns.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GpxRouteTrails = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const LAT_METERS = 111195.08;
  const MAX_NODES = 8000;
  const MAX_EDGES = 16000;
  const MAX_TARGETS = 250;
  const EPS = 1e-9;

  function finitePoint(p) {
    const lat = Number(p?.lat ?? p?.latitude);
    const lon = Number(p?.lon ?? p?.lng ?? p?.longitude);
    return Number.isFinite(lat) && Number.isFinite(lon) ? {lat, lon} : null;
  }

  function xy(p, lat0) {
    return {x: p.lon * LAT_METERS * Math.cos(lat0 * Math.PI / 180), y: p.lat * LAT_METERS};
  }

  function distance(a, b, lat0 = (a.lat + b.lat) / 2) {
    const aa = xy(a, lat0), bb = xy(b, lat0);
    return Math.hypot(aa.x - bb.x, aa.y - bb.y);
  }

  function projection(point, a, b) {
    const lat0 = (point.lat + a.lat + b.lat) / 3;
    const p = xy(point, lat0), aa = xy(a, lat0), bb = xy(b, lat0);
    const dx = bb.x - aa.x, dy = bb.y - aa.y;
    const denom = dx * dx + dy * dy;
    const t = denom < EPS ? 0 : Math.max(0, Math.min(1,
      ((p.x - aa.x) * dx + (p.y - aa.y) * dy) / denom));
    const projected = {lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t};
    return {t, projected, distance: distance(point, projected, lat0)};
  }

  function key(p) {
    return `${p.lat.toFixed(7)},${p.lon.toFixed(7)}`;
  }

  function edgePairKey(a, b) {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  function normaliseWays(ways, allowedSegment) {
    const vertices = new Map();
    const edges = new Map();
    const addVertex = (point) => {
      // OSM node IDs are authoritative when Overpass supplied them. This
      // avoids accidentally joining two distinct ways that merely pass within
      // the coordinate quantisation tolerance.
      const k = point.nodeId ? `n:${point.nodeId}` : key(point);
      if (!vertices.has(k)) vertices.set(k, {key: k, point});
      return k;
    };
    for (const way of Array.isArray(ways) ? ways : []) {
      const raw = Array.isArray(way?.geometry) && way.geometry.length ? way.geometry : way?.nodes;
      if (!Array.isArray(raw) || raw.length < 2) continue;
      const path = raw.map((value, index) => {
        const point = finitePoint(value);
        if (!point) return null;
        const node = Array.isArray(way?.nodes) ? way.nodes[index] : null;
        const nodeId = value?.id ?? (typeof node === "object" ? node?.id : node);
        return nodeId != null ? {...point, nodeId: String(nodeId)} : point;
      });
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1], b = path[i];
        if (!a || !b || distance(a, b) < 0.01) continue;
        if (allowedSegment && !allowedSegment(a, b)) continue;
        const ak = addVertex(a), bk = addVertex(b);
        if (ak === bk) continue;
        const pair = edgePairKey(ak, bk);
        const length = distance(a, b);
        const old = edges.get(pair);
        if (!old || length < old.length) edges.set(pair, {a: ak, b: bk, aPoint: a, bPoint: b, length});
        if (vertices.size > MAX_NODES || edges.size > MAX_EDGES) {
          throw new Error("The OSM trail network is too large. Choose a smaller boundary.");
        }
      }
    }
    return {vertices, edges: [...edges.values()]};
  }

  // Add a constrained backup loop through the anchors and short links into
  // the walking network. A link is always charged as off-trail in either direction.
  function addLinks(nodes, edges, selected, pass, allowed, constrain, root, coverTrails) {
    const pairs = new Set(edges.map(e => edgePairKey(e.a,e.b)));
    function connect(a,b) {
      const pair = edgePairKey(a,b);
      if (a === b || pairs.has(pair)) return;
      const p = nodes.get(a).point, q = nodes.get(b).point;
      if (!allowed(p,q)) return;
      if (edges.length >= MAX_EDGES) throw new Error("Too many trail connections. Choose a smaller boundary.");
      pairs.add(pair);
      edges.push({id:edges.length,a,b,length:distance(p,q),offTrail:true});
    }
    const trails = [...nodes.values()];
    for (const target of selected) {
      if (target.distance <= pass + 1e-6) continue;
      const trail = target.anchor;
      target.anchor = "target:" + target.index;
      nodes.set(target.anchor,{point:target.approach || target.point});
      connect(target.anchor,trail);
    }
    // The caller supplies targets in optimized order. Reuse the ordinary
    // boundary router for the fallback, including the return to the start.
    const anchors = selected.map(({anchor}) => ({...nodes.get(anchor).point, anchor}));
    const fallback = constrain([...anchors,anchors[0]]);
    let previous;
    for (const p of fallback) {
      const id = p.anchor ?? "bend:" + key(p);
      if (!nodes.has(id)) nodes.set(id,{point:p});
      if (previous) connect(previous,id);
      previous = id;
    }
    // Offer alternate entry/exit directions, so a pin beside a trail need
    // not force a return over the same spur.
    for (const {anchor} of selected) {
      const p = nodes.get(anchor).point;
      const sectors = new Map();
      for (const {key:k,point:q} of trails) {
        const d = distance(p,q);
        if (d < .01 || d > 350) continue;
        const sector = Math.floor(Math.atan2(q.lat-p.lat,q.lon-p.lon)*4/Math.PI);
        if (d < (sectors.get(sector)?.d ?? Infinity)) sectors.set(sector,{k,d});
      }
      for (const {k} of sectors.values()) connect(anchor,k);
    }
    // Join nearby disconnected paths. Keep one representative per network
    // in each 35 m cell to avoid comparing every pair of trail vertices.
    const grid = new Map(), origin = anchors[0].lat;
    const representatives = [];
    for (const {key:k,point:p} of trails) {
      if (k.startsWith("p:")) continue;
      const pos = xy(p,origin), x = Math.floor(pos.x/35), y = Math.floor(pos.y/35);
      const cell = x + "," + y, component = root(k);
      if (!grid.has(cell)) grid.set(cell,new Map());
      if (grid.get(cell).has(component)) continue;
      let best = null, gap = 80;
      for (let i=x-2; i<=x+2; i++) for (let j=y-2; j<=y+2; j++) {
        for (const [other,id] of grid.get(i + "," + j) || []) {
          if (other === component) continue;
          const d = distance(p,nodes.get(id).point);
          if (d < gap && d > .01) { best = id; gap = d; }
        }
      }
      if (best) connect(k,best);
      grid.get(cell).set(component,k);
      if (coverTrails) representatives.push(k);
    }
    if (coverTrails) {
      // Offer a crossing between close trail ends even when a long walk
      // already connects them. These optional links are never required.
      const odd = new Set();
      for (const e of edges) if (!e.offTrail) {
        for (const k of [e.a,e.b]) if (!odd.delete(k)) odd.add(k);
      }
      const ends = new Map();
      for (const k of odd) {
        const p = nodes.get(k).point, pos = xy(p,origin);
        const x = Math.floor(pos.x/75), y = Math.floor(pos.y/75);
        for (let i=x-1;i<=x+1;i++) for (let j=y-1;j<=y+1;j++) {
          for (const other of ends.get(i+","+j) || []) {
            const d = distance(p,nodes.get(other).point);
            if (d > .01 && d <= 75) connect(k,other);
          }
        }
        const cell = x+","+y;
        if (!ends.has(cell)) ends.set(cell,[]);
        ends.get(cell).push(k);
      }
      // A path with no nearby targets may have no link into the anchor loop.
      // Offer short, dry connections between neighbouring trail networks.
      const nearby = new Map();
      for (const k of representatives) {
        const p = nodes.get(k).point, pos = xy(p,origin);
        const x = Math.floor(pos.x/300), y = Math.floor(pos.y/300);
        const nearest = new Map();
        for (let i=x-1;i<=x+1;i++) for (let j=y-1;j<=y+1;j++) {
          for (const other of nearby.get(i+","+j) || []) {
            const network = root(other);
            if (network === root(k)) continue;
            const d = distance(p,nodes.get(other).point);
            if (d > .01 && d < 300 && d < (nearest.get(network)?.d ?? Infinity)) nearest.set(network,{other,d});
          }
        }
        for (const {other} of [...nearest.values()].sort((a,b)=>a.d-b.d).slice(0,3)) connect(k,other);
        const cell = x+","+y;
        if (!nearby.has(cell)) nearby.set(cell,[]);
        nearby.get(cell).push(k);
      }
    }
  }

  // Undirected route inspection. Keep each reachable path once, join networks
  // with a minimum spanning forest of optional links, then pair odd vertices
  // before walking the resulting Euler circuit.
  function coverageLoop(nodes, edges, targets, shortest) {
    const start = targets[0].anchor;
    const parent = new Map();
    function find(k) {
      while (parent.has(k)) {
        const next = parent.get(k);
        if (parent.has(next)) parent.set(k,parent.get(next));
        k = next;
      }
      return k;
    }
    const required = new Set();
    for (const e of [...edges].sort((a,b)=>(a.offTrail ? a.length : 0)-(b.offTrail ? b.length : 0))) {
      const a = find(e.a), b = find(e.b);
      if (a !== b) parent.set(a,b);
      if (!e.offTrail || a !== b) required.add(e.id);
    }
    const component = find(start);
    if (targets.some(t=>find(t.anchor)!==component)) throw new Error("The outline separates some target points from the walk.");
    let uniqueMeters = 0, availableMeters = 0;
    const incident = new Map();
    for (const e of edges) {
      if (!e.offTrail) availableMeters += e.length;
      if (find(e.a) !== component) required.delete(e.id);
      if (!required.has(e.id)) continue;
      if (!e.offTrail) uniqueMeters += e.length;
      for (const k of [e.a,e.b]) {
        if (!incident.has(k)) incident.set(k,new Set());
        incident.get(k).add(e.id);
      }
    }
    // Discard dangling backup bends left over after cheaper links won.
    const queue = [...incident.keys()].filter(k=>k.startsWith("bend:"));
    for (const k of queue) {
      const ids = incident.get(k);
      if (ids.size !== 1) continue;
      const [id] = ids, e = edges[id], other = e.a === k ? e.b : e.a;
      required.delete(id);
      ids.clear();
      incident.get(other).delete(id);
      if (other.startsWith("bend:")) queue.push(other);
    }
    const odd = [...incident.keys()].filter(k=>incident.get(k).size % 2);
    if (!uniqueMeters) throw new Error("No mapped path can be reached from this selection. Try a different boundary.");
    if (odd.length > 1200) throw new Error("Too many trail junctions. Choose a smaller boundary or turn off full coverage.");
    // Try several pairing orders. Reusing an edge is penalized in shortest(),
    // so a short unused link can close two spurs without walking both twice.
    function pair(order) {
      const remaining = new Set(order), extra = new Set();
      for (const k of order) {
        if (!remaining.delete(k)) continue;
        const path = shortest(k,remaining,required);
        if (!path) throw new Error("The walking network could not form a closed loop.");
        remaining.delete(path.nodes.at(-1));
        // Pairs of extra traversals cancel without changing parity or
        // disconnecting the required network.
        for (const id of path.edges) if (!extra.delete(id)) extra.add(id);
      }
      let cost = 0;
      for (const id of extra) cost += traversalCost(edges[id], required);
      return {cost,extra};
    }
    const orders = [odd, ...["lat","lon"].map(axis =>
      [...odd].sort((a,b)=>nodes.get(a).point[axis]-nodes.get(b).point[axis]))];
    const {extra} = orders.flatMap(order=>[pair(order),pair(order.reverse())]).sort((a,b)=>a.cost-b.cost)[0];
    const visits = [...required,...extra], links = new Map(), used = new Set();
    let repeatedMeters = 0, offTrailMeters = 0;
    visits.forEach((id,i)=>{
      const e = edges[id];
      if (used.has(id)) repeatedMeters += e.length;
      used.add(id);
      if (e.offTrail) offTrailMeters += e.length;
      for (const k of [e.a,e.b]) {
        if (!links.has(k)) links.set(k,[]);
        links.get(k).push(i);
      }
    });
    const stack = [{k:start}], walked = new Set(), route = [];
    while (stack.length) {
      const {k,incoming} = stack.at(-1), list = links.get(k);
      while (list.length && walked.has(list.at(-1))) list.pop();
      if (list.length) {
        const i = list.pop(), e = edges[visits[i]];
        walked.add(i);
        stack.push({k:e.a === k ? e.b : e.a,incoming:e});
        continue;
      }
      stack.pop();
      if (!stack.length) break;
      // Backtracking emits the circuit in reverse, so the incoming edge
      // becomes this waypoint's outgoing leg, including the closing leg.
      const {lat,lon} = nodes.get(k).point;
      route.push({lat,lon,detour:true,offTrail:!!incoming.offTrail});
    }
    if (route.length !== visits.length) throw new Error("The trail loop is incomplete. Try a smaller area.");
    return {route, covered:targets.map(t=>t.index), offTrailMeters,repeatedMeters,uniqueMeters,availableMeters};
  }

  function traversalCost(edge, used) {
    return edge.length * ((edge.offTrail ? 6 : 1) + (used.has(edge.id) ? 4 : 0));
  }

  function plan(ways, points, tolerance = 0, allowedSegment, constrain = null, coverTrails = false, autoLimit = 0) {
    const targets = (Array.isArray(points) ? points : []).map((p, index) => ({point: finitePoint(p), approach:p?.approach, index}))
      .filter(item => item.point);
    if (!targets.length) throw new Error("No target points are available for trail routing.");
    const {vertices, edges: baseEdges} = normaliseWays(ways, allowedSegment);
    if (!baseEdges.length) throw new Error("No usable OSM walking paths were found inside the boundary.");

    // Compare reachability on every connected network before snapping. The
    // closest trail to a pin may be isolated from the rest of the park.
    const parents = new Map();
    function root(k) {
      while (parents.has(k)) {
        const next = parents.get(k);
        if (parents.has(next)) parents.set(k, parents.get(next));
        k = next;
      }
      return k;
    }
    for (const edge of baseEdges) {
      const a = root(edge.a), b = root(edge.b);
      if (a !== b) parents.set(a,b);
    }
    let pass = Math.max(0, Number(tolerance) || 0);
    const searchLimit = Math.max(pass,autoLimit);
    const networks = new Map();
    let nearest = Infinity;
    baseEdges.forEach((edge, edgeIndex) => {
      const id = constrain ? "hybrid" : root(edge.a);
      if (!networks.has(id)) networks.set(id, new Map());
      const reachable = networks.get(id);
      for (const target of targets) {
        const result = projection(target.point, edge.aPoint, edge.bPoint);
        nearest = Math.min(nearest, result.distance);
        if ((constrain || result.distance <= searchLimit + 1e-6) && result.distance < (reachable.get(target.index)?.distance ?? Infinity)) {
          reachable.set(target.index, {...target, ...result, edgeIndex});
        }
      }
    });
    if (!constrain) {
      if (nearest > pass + 1e-6 && nearest <= autoLimit) pass = Math.ceil(nearest);
      for (const reachable of networks.values()) {
        for (const [index,item] of reachable) if (item.distance > pass + 1e-6) reachable.delete(index);
      }
    }
    const bestNetwork = [...networks.values()].sort((a,b) => b.size - a.size)[0];
    const selected = [...bestNetwork.values()].sort((a,b) => a.index - b.index);
    if (!selected.length) {
      const suggestion = nearest <= 80 ? `Increase pass distance to at least ${Math.ceil(nearest)} m.` : "Choose another pattern or boundary.";
      throw new Error(`No target points are within ${pass} m of an OSM walking path. ${suggestion}`);
    }
    if (selected.length > MAX_TARGETS) {
      throw new Error(`This trail network reaches ${selected.length} points. Split the route into ${MAX_TARGETS} points or fewer.`);
    }

    // Split each source edge at target projections. This lets the route pass
    // through a point in the middle of a way without inventing an off-trail leg.
    const graphNodes = new Map([...vertices].map(([k, v]) => [k, {key: k, point: v.point}]));
    const split = baseEdges.map(() => []);
    selected.forEach((item, targetNumber) => {
      const edge = baseEdges[item.edgeIndex];
      if (item.t <= 1e-7) item.anchor = edge.a;
      else if (item.t >= 1 - 1e-7) item.anchor = edge.b;
      else {
        const anchor = `p:${item.edgeIndex}:${Math.round(item.t * 1e7)}`;
        item.anchor = anchor;
        if (!graphNodes.has(anchor)) graphNodes.set(anchor, {key: anchor, point: item.projected});
        split[item.edgeIndex].push({t: item.t, key: anchor});
      }
      item.targetNumber = targetNumber;
    });
    const graphEdges = [];
    baseEdges.forEach((edge, edgeIndex) => {
      const cuts = [{t: 0, key: edge.a}, ...split[edgeIndex], {t: 1, key: edge.b}]
        .sort((a, b) => a.t - b.t);
      for (let i = 1; i < cuts.length; i++) {
        if (cuts[i - 1].key === cuts[i].key) continue;
        const a = graphNodes.get(cuts[i - 1].key).point, b = graphNodes.get(cuts[i].key).point;
        const length = distance(a, b);
        if (length <= EPS) continue;
        const id = graphEdges.length;
        graphEdges.push({id, a: cuts[i - 1].key, b: cuts[i].key, length});
      }
    });
    if (constrain) addLinks(graphNodes, graphEdges, selected, pass, allowedSegment, constrain, root, coverTrails);
    const adjacency = new Map([...graphNodes.keys()].map(k => [k, []]));
    for (const edge of graphEdges) {
      adjacency.get(edge.a).push({to: edge.b, id: edge.id, length: edge.length});
      adjacency.get(edge.b).push({to: edge.a, id: edge.id, length: edge.length});
    }
    const candidates = selected;
    if (constrain && coverTrails) return coverageLoop(graphNodes,graphEdges,candidates,shortest);
    if (new Set(candidates.map(c => c.anchor)).size === 1) {
      const anchor = candidates[0].anchor;
      const first = (adjacency.get(anchor) || []).slice().sort((a, b) => a.length - b.length)[0];
      if (!first) throw new Error("The OSM walking path has no usable segment near the target point.");
      return {
        route: [graphNodes.get(anchor).point, graphNodes.get(first.to).point]
          .map(point => ({lat: point.lat, lon: point.lon, detour: true, offTrail: !!graphEdges[first.id].offTrail})),
        covered: candidates.map(c => c.index),
        tolerance:pass,
        repeatedMeters: first.length,
        offTrailMeters: graphEdges[first.id].offTrail ? first.length * 2 : 0,
      };
    }

    function shortest(start, goals, used) {
      let end;

      const dist = new Map([[start, 0]]), prev = new Map(), open = new Set([start]);
      while (open.size) {
        let node = null, best = Infinity;
        for (const candidate of open) if (dist.get(candidate) < best) { node = candidate; best = dist.get(candidate); }
        open.delete(node);
        if (goals.has(node)) { end = node; break; }
        for (const item of adjacency.get(node) || []) {
          const cost = traversalCost(graphEdges[item.id],used);
          const next = dist.get(node) + cost;
          if (next < (dist.get(item.to) ?? Infinity)) {
            dist.set(item.to, next); prev.set(item.to, {node, edge: item}); open.add(item.to);
          }
        }
      }
      if (!dist.has(end)) return null;
      const nodes = [end], edgePath = [];
      for (let cursor = end; cursor !== start;) {
        const prior = prev.get(cursor); if (!prior) return null;
        nodes.push(prior.node); edgePath.push(prior.edge.id); cursor = prior.node;
      }
      nodes.reverse(); edgePath.reverse();
      const length = edgePath.reduce((sum, id) => sum + graphEdges[id].length, 0);
      const repeated = edgePath.reduce((sum, id) => sum + (used.has(id) ? graphEdges[id].length : 0), 0);
      return {nodes, edges: edgePath, length, repeated, cost: dist.get(end)};
    }

    function build(startIndex) {
      const start = candidates[startIndex];
      const usedTargets = new Set([start.targetNumber]);
      const usedEdges = new Set(), routeNodes = [start.anchor], routeEdges = [];
      let current = start.anchor, length = 0, repeated = 0;
      while (usedTargets.size < candidates.length) {
        const remaining = candidates.filter(candidate => !usedTargets.has(candidate.targetNumber));
        const best = shortest(current, new Set(remaining.map(c => c.anchor)), usedEdges);
        if (!best) throw new Error("The mapped trails could not connect these points.");
        for (const id of best.edges) usedEdges.add(id);
        routeEdges.push(...best.edges);
        routeNodes.push(...best.nodes.slice(1));
        length += best.length; repeated += best.repeated; current = best.nodes.at(-1);
        // A path to one anchor can already pass other targets. Avoid a spur
        // solely to reach their nearest projection.
        for (const c of remaining) {
          if (c.anchor === current || best.edges.some(id => {
            const {a,b} = graphEdges[id];
            return projection(c.point, graphNodes.get(a).point, graphNodes.get(b).point).distance <= pass + 1e-6;
          })) usedTargets.add(c.targetNumber);
        }
      }
      const closing = shortest(current, new Set([start.anchor]), usedEdges);
      if (!closing) throw new Error("The trail loop could not return to the start.");
      routeNodes.push(...closing.nodes.slice(1));
      routeEdges.push(...closing.edges);
      length += closing.length; repeated += closing.repeated;
      let offTrailMeters = 0;
      const route = routeNodes.slice(0,-1).map((node,i) => {
        const {lat,lon} = graphNodes.get(node).point;
        const edge = graphEdges[routeEdges[i]];
        if (edge.offTrail) {
          offTrailMeters += edge.length;
          return {lat,lon,detour:true,offTrail:true};
        }
        return {lat,lon,detour:true};
      });
      return {route, covered: candidates.map(c => c.index), repeatedMeters: repeated, offTrailMeters,
        score: length + repeated * 2 + offTrailMeters * 5};
    }

    let best = null;
    const starts = Math.min(candidates.length, 12);
    for (let i = 0; i < starts; i++) {
      const result = build(i);
      if (!best || result.score < best.score) best = result;
    }
    if (!best || best.route.length < 2) throw new Error("The OSM walking paths could not form a closed route.");
    best.covered.sort((a, b) => a - b);
    delete best.score;
    return {...best,tolerance:pass};
  }

  return {plan, distance};
});
