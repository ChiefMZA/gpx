(() => {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const ui = window.routeLabUI;
  const phone = phoneLayout;
  const list = byId("issue-list");
  const build = byId("build-button");
  const dock = byId("dock");
  const tolerance = build.parentElement;
  function placeBuild() {
    const pinned = !phone.matches && elements.coordinates.value.trim() !== "";
    if (pinned === (build.parentElement === dock)) return;
    const focused = document.activeElement === build;
    if (pinned) dock.prepend(build);
    else tolerance.append(build);
    if (focused) build.focus();
  }
  function placeIssues() {
    if (!phone.matches && document.body.classList.contains("input-errors")) {
      byId("first-issue").before(list);
    } else {
      byId("issues").append(list);
    }
  }
  ui.diagnosed = (invalid, valid) => {
    byId("editor-heading").textContent = invalid ? "Check coordinates" : "Route editor";
    if (!routeBuildInFlight) elements.buildButton.disabled = Boolean(invalid);
    if (invalid) {
      const rows = elements.coordinates.value.split("\n").filter(row => row.trim()).length;
      byId("repair-summary").textContent = `${rows} rows · ${valid} unique valid points`;
    }
    placeIssues();
    placeBuild();
  };
  function syncSummary() {
    if (document.body.dataset.view !== "ready") return;
    byId("mobile-ready-distance").textContent = `${byId("footer-distance").textContent} km`;
    byId("mobile-ready-waypoints").textContent = byId("footer-waypoints").textContent;
    byId("mobile-ready-pass").textContent = `${byId("footer-pass-distance").textContent} m`;
    const count = routeTargets.length;
    byId("ready-coordinates").textContent = phone.matches ? `${count} coordinate${count === 1 ? "" : "s"}` : "Coordinates";
    const edit = byId("edit-all");
    edit.textContent = phone.matches ? "Edit route" : `Edit all ${count}`;
    const target = byId(phone.matches ? "ready-name" : "ready-coordinates").parentElement;
    if (edit.parentElement !== target) target.append(edit);
  }
  ui.viewChanged = name => {
    byId("fit").textContent = name === "ready" ? "Fit route" : "Fit view";
    syncSummary();
  };
  byId("ready-import-button").onclick = () => elements.importButton.click();
  phone.addEventListener("change", () => {
    placeIssues();
    placeBuild();
    syncSummary();
    if (mapAddMode && statusSource === "point-edit") showPointEditingHint();
  });
})();
