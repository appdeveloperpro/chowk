const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const adminUi = fs.readFileSync(
  path.join(__dirname, "../public/admin-dashboard.js"),
  "utf8"
);

test("admin story recovery is tab-scoped and excludes private reporting notes", () => {
  assert.match(adminUi, /sessionStorage\.setItem\(key, JSON\.stringify\(\{\s*savedAt: Date\.now\(\),\s*expectedUpdatedAt: form\.dataset\.expectedUpdatedAt \|\| "",\s*values\s*\}\)\)/s);
  assert.match(adminUi, /sessionStorage\.getItem\(key\)/);
  assert.match(adminUi, /12 \* 60 \* 60 \* 1000/);
  assert.match(adminUi, /draft\.expectedUpdatedAt !== form\.dataset\.currentUpdatedAt/);
  assert.match(adminUi, /payload\.expected_updated_at = form\.dataset\.expectedUpdatedAt \|\| existing\.updated_at/);
  for (const field of [
    "reporting_sources",
    "reporting_evidence",
    "contact_notes",
    "fact_sources",
    "ai_use_disclosure"
  ]) {
    assert.match(adminUi, new RegExp(`"${field}"`));
  }
  assert.match(adminUi, /\$\{sessionIdentity\.id\}:\$\{existing\?\.id \|\| "new"\}/);
});
