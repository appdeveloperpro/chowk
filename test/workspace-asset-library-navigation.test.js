const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const server = read("../src/server.js");
const workspaceUi = read("../public/workspace.js");
const workspaceStyles = read("../public/workspace.css");

test("admin Asset Library opens without the newsroom workspace shell", () => {
  assert.match(server, /canManageMedia: hasOrganizationAdminRole\s*\|\|\s*\(permissions\.payload \|\| \[\]\)\.includes\("newsroom\.media\.manage"\)/);
  assert.match(workspaceUi, /get\("open"\) === "assets"[\s\S]*?workspaceData\.canManageMedia[\s\S]*?assetLibraryStandalone = true/);
  assert.match(workspaceUi, /assetLibraryStandalone[\s\S]*?window\.location\.replace\(returnTo\)/);
  assert.match(workspaceStyles, /\.workspace-body\.asset-library-standalone \.workspace-shell\s*\{\s*display: none !important;/);
  assert.match(workspaceStyles, /\.workspace-body\.asset-library-standalone \.asset-library-dialog\[open\]/);
});
