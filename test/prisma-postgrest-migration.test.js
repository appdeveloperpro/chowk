const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

test("public article RLS helper remains executable for anonymous reads", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "..", "supabase", "migrations", "0111_public_article_rls_helper_access.sql"),
    "utf8"
  );
  assert.match(
    migration,
    /grant execute on function public\.chowk_org_can_access_article\(text, uuid, uuid, text, bigint\)\s+to anon;/i
  );
});

test("Supabase migration version prefixes are unique", () => {
  const migrationDirectory = path.join(__dirname, "..", "supabase", "migrations");
  const versions = fs.readdirSync(migrationDirectory)
    .filter((name) => /^\d{4}_.+\.sql$/.test(name))
    .map((name) => name.slice(0, 4));
  const duplicates = versions.filter((version, index) => versions.indexOf(version) !== index);
  assert.deepEqual(duplicates, [], "Supabase CLI requires every migration version to be unique");
});
