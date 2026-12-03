const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const server = read("../src/server.js");
const workspaceUi = read("../public/workspace.js");
const adminHtml = read("../public/admin-dashboard.html");
const adminUi = read("../public/admin-dashboard.js");
const adminStyles = read("../public/admin.css");
const assetLibraryUi = read("../public/admin-asset-library.js");
const workspaceStyles = read("../public/workspace.css");

test("Asset Library is an Admin Dashboard section with the shared sidebar", () => {
  assert.match(server, /canManageMedia: hasOrganizationAdminRole\s*\|\|\s*\(permissions\.payload \|\| \[\]\)\.includes\("newsroom\.media\.manage"\)/);
  assert.match(adminHtml, /button class="admin-nav-item" type="button" data-section="asset-library"/);
  assert.match(adminHtml, /src="\/admin-asset-library\.js" defer/);
  assert.doesNotMatch(adminHtml, /href="\/workspace\?open=assets"/);
  assert.match(adminUi, /if \(section === "asset-library"\)[\s\S]*?ChowkAdminAssetLibrary\.render\(root\)/);
  assert.match(adminUi, /"asset-library": \["newsroom\.media\.manage"\]/);
  assert.match(adminUi, /item\.addEventListener\("click", \(\) => void loadSection\(item\.dataset\.section\)\)/);
  assert.match(adminUi, /new URLSearchParams\(window\.location\.search\)\.get\("section"\)/);
  assert.match(server, /requestUrl\.searchParams\.get\("open"\) === "assets"[\s\S]*?Location: "\/admin\/dashboard\?section=asset-library"/);
  assert.match(adminStyles.match(/\.admin-nav-item \{[^}]+\}/)?.[0] || "", /text-decoration:\s*none/);
  assert.match(adminStyles, /\.admin-asset-library-grid/);
  assert.match(assetLibraryUi, /\/api\/workspace\/assets/);
  assert.match(assetLibraryUi, /\/api\/workspace\/media/);
  assert.match(assetLibraryUi, /Edit metadata/);
  assert.doesNotMatch(workspaceUi, /assetLibraryStandalone/);
  assert.doesNotMatch(workspaceStyles, /asset-library-standalone/);
});
