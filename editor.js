(() => {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const body = document.body;
  const editor = byId("editor");
  const coordinates = elements.coordinates;
  const numbers = byId("line-numbers");
  const undo = byId("undo-edit");
  const sheet = byId("sheet-toggle");
  const png = byId("png-settings");
  let previous = null;
  let validationTimer;

  function expand(open) {
    body.classList.toggle("collapsed", !open);
    sheet.setAttribute("aria-expanded", String(open));
    sheet.textContent = open ? "Show more map" : "Show controls";
  }

  function view(name) {
    if (body.dataset.view !== name) {
      body.dataset.view = name;
      editor.scrollTop = 0;
    }
    byId("return-route").hidden = elements.actions.hidden || elements.gpxButton.disabled;
    expand(true);
    window.routeLabUI?.viewChanged?.(name);
  }

  function issueText(issue) {
    return `Line ${issue.line} · ${issue.message}`;
  }

  function focusLine(issue) {
    const {line} = issue;
    const rows = coordinates.value.split("\n");
    const start = rows.slice(0, line - 1).reduce((n, row) => n + row.length + 1, 0);
    coordinates.focus();
    coordinates.setSelectionRange(start, start + rows[line - 1].length);
    coordinates.scrollTop = (line - 1) * 23 - 23;
    coordinates.scrollIntoView({ block: "nearest" });
    showStatus(issueText(issue), issue.kind === "error", "coordinates");
  }

  function diagnose() {
    clearTimeout(validationTimer);
    const raw = coordinates.value;
    let issues = [], valid = 0;
    if (raw.trim()) {
      try {
        const parsed = parseCoordinates(raw);
        issues = parsed.issues || [];
        valid = parsed.points.length;
      } catch (error) {
        issues = error.issues || [{ line: 1, kind: "error", message: error.message }];
        valid = error.validCount || 0;
      }
    }
    const invalid = issues.filter((item) => item.kind === "error").length;
    const duplicates = issues.length - invalid;
    body.classList.toggle("input-errors", invalid > 0);
    const first = issues.find(issue => issue.kind === "error");
    byId("first-issue").onclick = first ? () => focusLine(first) : null;
    const kinds = new Map(issues.map((item) => [item.line, item.kind]));
    numbers.innerHTML = raw.split("\n").map((_, index) => {
      const kind = kinds.get(index + 1);
      return kind ? `<span class="${kind}">${index + 1}</span>` : String(index + 1);
    }).join("\n");
    numbers.scrollTop = coordinates.scrollTop;
    coordinates.setAttribute("aria-invalid", String(invalid > 0));
    byId("issues").hidden = !issues.length;
    byId("issue-count").textContent = `${valid} unique · ${invalid} error${invalid === 1 ? "" : "s"} · ${duplicates} duplicate${duplicates === 1 ? "" : "s"}`;
    byId("repair-summary").textContent = byId("issue-count").textContent;
    const list = byId("issue-list");
    list.replaceChildren();
    let offset = 0;
    function more() {
      for (const item of issues.slice(offset, offset + 50)) {
        const action = document.createElement("button");
        action.type = "button";
        action.className = item.kind;
        action.textContent = issueText(item);
        action.onclick = () => focusLine(item);
        list.append(action);
      }
      offset += 50;
      if (offset < issues.length) {
        const next = document.createElement("button");
        next.textContent = "Show more rows";
        next.onclick = () => { next.remove(); more(); };
        list.append(next);
      }
    }
    more();
    window.routeLabUI?.diagnosed?.(invalid, valid);
    if (window.routeLabUI?.hideDraft?.()) return;
    if (invalid) {
      elements.footerLabel.textContent = "Check input";
      showStatus("Fix the highlighted rows to continue.", true, "coordinates");
    } else if (statusSource === "coordinates") {
      showStatus(raw.trim() ? "Coordinates updated." : "Ready for coordinates.");
    }
  }

  function remember() {
    if (!coordinates.value && !elements.parkName.value) return;
    previous = {
      raw: coordinates.value, title: elements.parkName.value, source: titleSource, tolerance: elements.routeTolerance.value,
      built: currentRoute.length > 0 && !elements.mapAddButton.hidden,
      extra: window.routeLabUI?.snapshot?.(),
    };
    undo.hidden = false;
  }

  function replace(raw, title, source = "manual") {
    coordinates.value = raw;
    coordinates.dispatchEvent(new Event("input", { bubbles: true }));
    setExplicitTitle(title, source);
    diagnose();
  }

  function ready() {
    diagnose();
    const count = gpxWaypointCount(currentRoute);
    byId("ready-count").textContent = routeTargets.length === 1 ? "Single point" : `Closed loop · ${routeTargets.length} source points`;
    byId("ready-name").textContent = elements.parkName.value.trim() || "Unnamed route";
    byId("export-count").textContent = count > 1 ? `${count} visits + return to start` : "1 waypoint";
    byId("edit-all").textContent = `Edit all ${routeTargets.length}`;
    byId("coord-preview").replaceChildren(...routeTargets.slice(0, 3).map((point) => {
      const li = document.createElement("li");
      li.textContent = `${formatNumber(point.lat)}, ${formatNumber(point.lon)}`;
      return li;
    }));
    view("ready");
    requestAnimationFrame(fit);
  }

  function fit() {
    map.invalidateSize({ pan: false });
    if (window.routeLabUI?.fitArea?.()) return;
    const points = routeTargets.length ? routeTargets : inputPreviewPoints;
    const bounds = L.latLngBounds(points.map(({ lat, lon }) => [lat, lon]));
    if (osmBoundaryPolygons.length && byId("layer-outline").checked) flattenBoundaryPoints().forEach(({ lat, lon }) => bounds.extend([lat, lon]));
    if (bounds.isValid()) {
      const padding = Math.min(52, Math.floor(map.getSize().y / 5));
      map.fitBounds(bounds, { padding: [padding, padding], maxZoom: 18, animate: false });
    }
  }

  function layers() {
    const preview = png.open;
    const visible = (layer, show) => {
      if (!layer || Boolean(show) === map.hasLayer(layer)) return;
      if (show) layer.addTo(map);
      else layer.remove();
    };
    const draftVisible = !window.routeLabUI?.hideDraft?.();
    if (inputPreviewPoints.length) visible(inputMarkerLayer, draftVisible);
    if (currentRoute.length) {
      visible(markerLayer, draftVisible && (mapAddMode || (preview ? elements.pngShowPins.checked : byId("layer-pins").checked)));
      visible(routeLayer, draftVisible && (preview || byId("layer-line").checked));
    }
    visible(osmBoundaryLayer, window.routeLabUI?.showOutline?.() !== false && (osmBoundaryEditMode || (preview ? elements.pngShowBoundary.checked : byId("layer-outline").checked)));
  }

  window.routeLabUI = {
    remember, view, expand, fit, layers, built: ready,
    snapshot() {
      return {
        polygons: cloneBoundaryPolygons(osmBoundaryPolygons), original: osmBoundaryOriginal,
        edited: osmBoundaryEdited, metadata: osmBoundaryMetadata,
        pattern: elements.routePattern.value, spacing: elements.sweepSpacing.value,
        inside: elements.stayInside.checked, water: elements.avoidWater.checked,
        service: elements.serviceLinks.checked, coverage: elements.coverArea.checked,
      };
    },
    restore(saved) {
      if (!saved) return;
      elements.routePattern.value = saved.pattern;
      elements.sweepSpacing.value = saved.spacing;
      elements.stayInside.checked = saved.inside;
      elements.avoidWater.checked = saved.water;
      elements.serviceLinks.checked = saved.service;
      elements.coverArea.checked = saved.coverage;
      if (saved.polygons.length) {
        setOsmBoundary(saved.polygons, saved.metadata);
        osmBoundaryOriginal = saved.original;
        osmBoundaryEdited = saved.edited;
      }
      updateOsmBoundaryControls();
    },
    editing() {
      if ((body.dataset.view === "ready" && !currentRoute.length) || body.dataset.view === "review") view("edit");
      byId("return-route").hidden = true;
    },
    imported() { view("edit"); diagnose(); },
  };

  sheet.onclick = () => expand(body.classList.contains("collapsed"));
  byId("edit-route").onclick = () => view("edit");
  byId("return-route").onclick = ready;
  byId("edit-all").onclick = () => { view("edit"); coordinates.focus(); };
  byId("rename").onclick = () => { view("edit"); elements.parkName.focus(); elements.parkName.select(); };
  byId("sample").onclick = () => {
    remember();
    view("edit");
    replace("40.754080,-73.983280\n40.753720,-73.983000\n40.753400,-73.982790\n40.753120,-73.983380\n40.753010,-73.983730\n40.753310,-73.984050\n40.753660,-73.984390\n40.753880,-73.984580\n40.754070,-73.984120\n40.754220,-73.983630\n40.753620,-73.983630\n40.753900,-73.983870", "Bryant Park · Sample");
    clearTimeout(lookupTimer);
    elements.lookupNote.textContent = "Sample coordinates for trying the editor.";
    void buildRoute();
  };
  byId("map-start").onclick = () => elements.importButton.click();
  coordinates.addEventListener("beforeinput", (event) => {
    if (["insertFromPaste", "insertFromDrop", "deleteByCut"].includes(event.inputType)) remember();
  });
  coordinates.addEventListener("input", () => {
    clearTimeout(validationTimer);
    validationTimer = setTimeout(diagnose, 180);
  });
  coordinates.addEventListener("scroll", () => { numbers.scrollTop = coordinates.scrollTop; });
  elements.clearButton.addEventListener("click", remember, true);
  elements.clearButton.addEventListener("click", () => {
    if (body.dataset.view !== "find") view("edit");
    diagnose();
  });
  elements.buildButton.addEventListener("click", diagnose, true);
  undo.onclick = () => {
    if (!previous || coordinates.disabled) return;
    const saved = previous;
    previous = null;
    undo.hidden = true;
    view("edit");
    elements.routeTolerance.value = saved.tolerance;
    replace(saved.raw, saved.title, saved.source);
    window.routeLabUI.restore?.(saved.extra);
    if (saved.built) { clearTimeout(lookupTimer); void buildRoute(); }
    else showStatus("Previous coordinates and title restored.");
  };

  byId("help").onclick = () => byId("help-panel").showModal();
  for (const el of document.querySelectorAll("[data-close]")) el.onclick = () => el.closest("dialog").close();
  byId("fit").onclick = fit;
  byId("layers").onclick = () => {
    const menu = byId("layer-menu");
    menu.hidden = !menu.hidden;
    byId("layers").setAttribute("aria-expanded", String(!menu.hidden));
  };
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || byId("layer-menu").hidden) return;
    const restoreFocus = byId("layer-menu").contains(document.activeElement);
    byId("layers").click();
    if (restoreFocus) byId("layers").focus();
  });
  byId("layer-menu").onchange = layers;
  byId("png-open").onclick = () => {
    if (elements.imageButton.disabled) return;
    byId("boundary-state").textContent = osmBoundaryPolygons.length
      ? "Place outline available." : "No mapped outline loaded. The PNG may have no boundary.";
    png.showModal();
    layers();
  };
  byId("retry-png").onclick = () => byId("png-open").click();
  png.onchange = layers;
  png.onclose = layers;
  elements.imageButton.addEventListener("click", () => png.close());
  elements.mapAddButton.addEventListener("click", layers);
  new MutationObserver(() => {
    byId("png-open").disabled = elements.imageButton.disabled;
  }).observe(elements.imageButton, { attributes: true, attributeFilter: ["disabled"] });
  new MutationObserver(() => {
    byId("ready-name").textContent = elements.footerName.textContent;
    elements.footerName.title = elements.footerName.textContent;
  }).observe(elements.footerName, { childList: true });
  let redraw = 0;
  map.on("layeradd", () => {
    if (!redraw) redraw = requestAnimationFrame(() => { redraw = 0; layers(); });
  });
  new ResizeObserver(() => map.invalidateSize({ pan: false })).observe(map.getContainer());
  // Keep an already-focused field reachable when zoom or the keyboard shrinks the sheet.
  new ResizeObserver(() => {
    const active = document.activeElement;
    if (editor.contains(active) && active.matches("input, textarea, select")) {
      active.scrollIntoView({block: "nearest"});
    }
  }).observe(editor);
})();

