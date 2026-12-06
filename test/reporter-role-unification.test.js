const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const migration = read("../supabase/migrations/0104_reporter_account_role_unification.sql");
const server = read("../src/server.js");
const workspaceUi = read("../public/workspace.js");
const reporterUi = read("../public/reporter.js");
const adminUi = read("../public/admin-dashboard.js");
const siteShell = read("../public/site-shell.js");
const authPage = read("../public/auth.html");

test("reporter onboarding keeps account roles as subscriber and preserves reporter assignments", () => {
  const triggerDrop = migration.indexOf("drop trigger if exists chowk_sync_reporter_role_assignment");
  const roleConversion = migration.search(
    /update public\.profiles\s+set role = 'subscriber'\s+where role = 'reporter'/
  );
  assert.notEqual(triggerDrop, -1);
  assert.ok(roleConversion > triggerDrop);
  assert.match(migration, /check \(role in \('subscriber', 'moderator', 'editor', 'publisher', 'admin', 'super_admin'\)\)/);
  assert.match(migration, /revoke all on function public\.chowk_user_has_active_reporter_assignment\(uuid\)[\s\S]*?authenticated/);
  assert.match(migration, /role_key_snapshot = 'reporter'[\s\S]*?role_assignment\.status = 'active'/);

  const acknowledgement = migration.match(
    /create or replace function public\.chowk_reporter_acknowledge_credential\([\s\S]*?\n\$\$;/
  )?.[0];
  assert.ok(acknowledgement);
  assert.match(acknowledgement, /person\.role <> 'subscriber'/);
  assert.match(acknowledgement, /insert into public\.staff_role_assignments/);
  assert.doesNotMatch(acknowledgement, /update public\.profiles/);
});

test("reporter workspace access is derived from active reporter records", () => {
  assert.match(migration, /create or replace function public\.chowk_user_has_active_reporter_access/);
  assert.match(migration, /application\.status = 'active'/);
  assert.match(migration, /reporter_assignment\.effective_to is null/);
  assert.match(migration, /role_assignment\.role_key_snapshot = 'reporter'/);
  assert.match(migration, /chowk_workspace_transition_article[\s\S]*?chowk_user_has_active_reporter_assignment\(actor\)/);
  assert.match(migration, /chowk_admin_assign_coverage[\s\S]*?chowk_user_has_active_reporter_assignment\(target_user\)/);
  assert.match(migration, /chowk_location_leadership_person_is_eligible[\s\S]*?chowk_user_has_active_reporter_assignment\(profile\.id\)/);
  assert.match(migration, /new_role not in \(''subscriber'', ''moderator'', ''editor'', ''publisher'', ''admin'', ''super_admin''\)/);

  assert.match(server, /async function userHasActiveReporterAccess/);
  assert.match(server, /async function workspaceRoleForSession/);
  assert.match(server, /session\.identity\.role === "subscriber" \|\| session\.identity\.role === "reporter"[\s\S]*?if \(reporterAccess\) return "reporter";[\s\S]*?if \(session\.identity\.role === "reporter"\) return "subscriber"/);
  assert.match(server, /identity: \{ \.\.\.session\.identity, workspace_role: workspaceRole \}/);
  assert.match(workspaceUi, /workspaceRole = identity\.workspace_role \|\| identity\.role/);
  assert.doesNotMatch(workspaceUi, /identity\.role === "reporter"/);
  assert.doesNotMatch(reporterUi, /identity\.role === "reporter"/);
});

test("reporter migration patching normalizes database function line endings", () => {
  const patchHelper = migration.match(
    /create or replace function public\.chowk_org_patch_newsroom_function[\s\S]*?\n\$\$;/
  )?.[0];
  assert.ok(patchHelper);
  assert.match(patchHelper, /regexp_replace\(\s*pg_get_functiondef\(target_function\),\s*E'\\r\\n\?',\s*E'\\n'/);
  assert.match(patchHelper, /regexp_replace\(original_text, E'\\r\\n\?', E'\\n'/);
  assert.match(patchHelper, /regexp_replace\(replacement_text, E'\\r\\n\?', E'\\n'/);
});

test("reporter account-role choices are removed and navigation invites applications", () => {
  assert.match(adminUi, /const roles = \["subscriber", "publisher", "admin"\]/);
  assert.match(siteShell, /Become a reporter/);
  assert.match(authPage, /Become a reporter/);
});
