const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0094_lock_reporter_application_submissions.sql"),
  "utf8"
);
const server = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
const reporterUi = fs.readFileSync(path.join(__dirname, "../public/reporter.js"), "utf8");
const categoryMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0088_admin_assign_reporter_category.sql"),
  "utf8"
);
const ambiguityMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0095_fix_reporter_review_item_ambiguity.sql"),
  "utf8"
);

test("reporter categories are assigned by reviewers and new submissions cannot overwrite applications", () => {
  assert.match(migration, /if target_type is not null then/);
  assert.match(migration, /reporter_type_id,\s*applicant_details_confirmed/);
  assert.match(migration, /target_rto,\s*null,\s*true,/);
  assert.match(migration, /on conflict \(user_id\) do nothing/);
  assert.doesNotMatch(migration, /on conflict \(user_id\) do update/);
  assert.match(categoryMigration, /revoke all on function public\.chowk_submit_reporter_application\(/);
  assert.doesNotMatch(categoryMigration, /revoke all on function public\.chow_submit_reporter_application\(/);
});

test("only administrator-requested updates can edit or replace application data", () => {
  assert.match(server, /currentApplication && currentApplication\.status !== "needs_information"/);
  assert.match(server, /chowk_resubmit_reporter_application/);
  assert.doesNotMatch(server, /rejectedReapplication/);
  assert.match(server, /item\?\.kind === "reupload" && item\.field === body\.document_type/);
  assert.match(reporterUi, /if \(application\?\.status === "needs_information"\)/);
  assert.doesNotMatch(reporterUi, /application\?\.status === "needs_information" \|\| application\?\.status === "rejected"/);
});

test("review request de-duplication avoids the PL/pgSQL item variable ambiguity", () => {
  assert.match(ambiguityMigration, /chowk_admin_review_reporter_application_scoped\(bigint,text,text,text,text,boolean,jsonb,bigint\)/);
  assert.match(ambiguityMigration, /as request_value\(value\)/);
  assert.match(ambiguityMigration, /group by request_value\.value ->> 'field'/);
  assert.match(ambiguityMigration, /Could not find the ambiguous review-request validation/);
});
