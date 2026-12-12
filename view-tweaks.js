// Public editor presentation. The shared editor owns validation and route state.
(() => {
  "use strict";
  const byId = (id) => document.getElementById(id);
  const ui = window.routeLabUI;
  const phone = window.matchMedia("(max-width: 800px)");
  const list = byId("issue-list");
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
  };
  function syncSummary() {
    if (document.body.dataset.view !== "ready") return;
    byId("mobile-ready-distance").textContent = `${byId("footer-distance").textContent} km`;
    byId("mobile-ready-waypoints").textContent = byId("footer-waypoints").textContent;
    byId("mobile-ready-pass").textContent = `${byId("footer-pass-distance").textContent} m`;
    const count = routeTargets.length;
    byId("ready-coordinates").textContent = phone.matches ? `${count} coordinate${count === 1 ? "" : "s"}` : "Coordinates";
    byId("edit-all").textContent = phone.matches ? "Edit route" : `Edit all ${count}`;
  }
  ui.viewChanged = name => {
    byId("fit").textContent = name === "ready" ? "Fit route" : "Fit view";
    syncSummary();
  };
  byId("ready-import-button").onclick = () => elements.importButton.click();
  phone.addEventListener("change", () => { placeIssues(); syncSummary(); });
})();
