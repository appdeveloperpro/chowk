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
const adminDashboard = fs.readFileSync(path.join(__dirname, "../public/admin-dashboard.js"), "utf8");
const categoryMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0088_admin_assign_reporter_category.sql"),
  "utf8"
);
const ambiguityMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0095_fix_reporter_review_item_ambiguity.sql"),
  "utf8"
);
const scopedReviewMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0081_reporter_scoped_review.sql"),
  "utf8"
);
const designationMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0096_unify_reporter_category_and_designation.sql"),
  "utf8"
);
const reporterRoleGuardMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0097_guard_reporter_role_activation.sql"),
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
  const oldValidationPattern = /\s*select\s+1\s+from\s+jsonb_array_elements\s*\(\s*requested_fields\s*\)\s+as\s+request\s*\(\s*item\s*\)\s+group\s+by\s+item\s*->\s*>\s*'field'\s+having\s+count\(\*\)\s*>\s*1/i;
  assert.match(ambiguityMigration, /create or replace function public\.chowk_admin_review_reporter_application_scoped\([\s\S]*target_designation bigint\s*\)/);
  assert.match(scopedReviewMigration, /as request\(item\)[\s\S]*?group by item ->> 'field' having count\(\*\) > 1/);
  assert.match(scopedReviewMigration, oldValidationPattern);
  assert.match(ambiguityMigration, /as request_value\(value\)/);
  assert.match(ambiguityMigration, /group by request_value\.value ->> 'field'/);
  assert.match(ambiguityMigration, /create or replace function public\.chowk_admin_review_reporter_application_scoped/);
  assert.match(ambiguityMigration, /security definer[\s\S]*?set search_path = ''/);
  assert.match(ambiguityMigration, /Only an application awaiting review can be reviewed/);
});

test("one reviewer designation selects its linked reporter ID category", () => {
  const reviewStart = adminDashboard.indexOf("async function openReporterReviewDialog");
  const reviewEnd = adminDashboard.indexOf("\nfunction addReviewRequestControl", reviewStart);
  const reviewDialog = adminDashboard.slice(reviewStart, reviewEnd);

  assert.match(designationMigration, /add column if not exists reporter_type_id bigint/);
  assert.match(designationMigration, /set reporter_type_id = reporter_type\.id/);
  assert.match(designationMigration, /set reporter_type_id = mapped_reporter_type/);
  assert.match(reviewDialog, /"Reporter type"/);
  assert.match(reviewDialog, /item\.reporter_type\?\.name/);
  assert.doesNotMatch(reviewDialog, /"Reporting category"|reporter_type_id/);
  assert.match(server, /target_type: null/);
  assert.match(adminDashboard, /reporter_type: application\.reporter_type\?\.name/);
  assert.match(adminDashboard, /reporter_designation: application\.reporter_designation\?\.name/);
  assert.match(adminDashboard, /"reporter_type", "reporter_designation", "status"/);
});

test("reporter access stays subscriber-only until onboarding agreements and authority are complete", () => {
  assert.match(reporterRoleGuardMigration, /new\.role = 'reporter' and old\.role is distinct from 'reporter'/);
  assert.match(reporterRoleGuardMigration, /application\.status = 'active'/);
  assert.match(reporterRoleGuardMigration, /chowk_reporter_staff_role_agreement_is_accepted\(new\.id\)/);
  assert.match(reporterRoleGuardMigration, /credential_type = 'authority_letter'[\s\S]*?status = 'active'[\s\S]*?acknowledged_at is not null[\s\S]*?valid_from <= current_date[\s\S]*?valid_until >= current_date/);
  assert.match(reporterUi, /Your account remains a subscriber/);
  assert.match(reporterUi, /reporterJobAgreementError/);
  assert.match(reporterUi, /Retry agreement check/);
  assert.match(reporterUi, /could not be verified:/);
  assert.doesNotMatch(server, /Your service agreement will be issued after application approval/);
});
