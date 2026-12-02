const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0105_fix_organization_access_event_account_deletion.sql"),
  "utf8"
);
const server = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");

test("admin account deletion retains organization access history without blocking profile deletion", () => {
  assert.match(migration, /relationship_id drop not null/);
  assert.match(migration, /constraint_row\.conrelid = 'public\.organization_people_access_events'::regclass/);
  assert.match(migration, /constraint_row\.confrelid = 'public\.organization_people'::regclass/);
  assert.match(
    migration,
    /foreign key \(relationship_id, organization_id\)\s+references public\.organization_people\(id, organization_id\)\s+on delete set null \(relationship_id\)/
  );
  assert.match(server, /Only the super-admin can permanently delete user accounts/);
  assert.match(server, /await deleteSupabaseAuthUser\(targetUser\)/);
});
