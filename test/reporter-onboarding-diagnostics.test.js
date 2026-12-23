const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const migration = read("../supabase/migrations/0134_reporter_onboarding_access_diagnostics.sql");
const server = read("../src/server.js");
const reporter = read("../public/reporter.js");
const reporterDashboard = read("../public/reporter-dashboard.js");
const reporterHtml = read("../public/reporter.html");
const reporterCss = read("../public/reporter.css");
const admin = read("../public/admin-dashboard.js");

test("admin onboarding status checks OTP and Reporter access independently", () => {
  assert.match(migration, /mobile_otp_verified boolean,[\s\S]*?reporter_access_active boolean,[\s\S]*?reporter_role_assignment_active boolean/);
  assert.match(migration, /public\.chowk_reporter_mobile_is_verified\(requested\.user_id\)/);
  assert.match(migration, /public\.chowk_user_has_active_reporter_assignment\(requested\.user_id\)/);
  assert.match(migration, /from unnest\(coalesce\(target_users, array\[\]::uuid\[\]\)\)[\s\S]*?where requested\.user_id is not null/);
  assert.doesNotMatch(migration, /and public\.chowk_reporter_mobile_is_verified\(requested\.user_id\)/);
  assert.match(server, /chowk_admin_reporter_onboarding_status/);
  assert.match(server, /row\.mobile_otp_verified === true/);
  assert.match(server, /row\.reporter_access_active === true/);
  assert.match(server, /reporter_role_assignment_active: hasActiveReporterRoleAssignment/);
});

test("Reporter onboarding distinguishes the stable code, access, and ID card", () => {
  assert.match(reporterDashboard, /Stable Reporter Code/);
  assert.match(reporterDashboard, /Reporter ID card/);
  assert.match(reporterDashboard, /does not activate access/);
  assert.match(reporter, /Reporter Code and assignment/);
  assert.match(reporter, /Reporter ID card/);
  assert.doesNotMatch(reporter, /Reporter access is waiting for newsroom activation/);
  assert.doesNotMatch(reporterDashboard, /Reporter access is waiting for newsroom activation/);
});

test("Reporter application uses responsive completed, current, and pending lanes", () => {
  assert.match(reporterHtml, /id="reporter-workflow-completed"[\s\S]*id="reporter-workflow-current"[\s\S]*id="reporter-workflow-pending"/);
  assert.match(reporter, /stage\.state === "complete"/);
  assert.match(reporter, /stage\.state === "current"/);
  assert.match(reporter, /stage\.state === "waiting"/);
  assert.match(reporter, /workflowBoard\.classList\.add\("is-application-form"\)/);
  assert.match(reporterCss, /\.reporter-workflow-board\.is-application-form[\s\S]*reporter-current-steps/);
  assert.match(reporterCss, /grid-template-columns: minmax\(190px, 0\.68fr\) minmax\(500px, 2fr\) minmax\(190px, 0\.68fr\)/);
  assert.match(reporterCss, /@media \(max-width: 1120px\)[\s\S]*"current current"[\s\S]*"completed pending"/);
  assert.match(reporterCss, /@media \(max-width: 620px\)[\s\S]*"current"[\s\S]*"completed"[\s\S]*"pending"/);
});

test("Skipped optional mobile verification stays visible and can be resumed", () => {
  assert.match(reporter, /label: "Mobile number verification"/);
  assert.match(reporter, /Not verified; optional and does not affect Reporter access/);
  assert.match(reporter, /action: !mobileVerified[\s\S]*"resume-mobile-verification"/);
  assert.match(reporter, /panel\.id = "reporter-mobile-verification"/);
  assert.match(reporter, /Resume verification/);
});

test("admin credentials page shows actionable Reporter onboarding diagnostics", () => {
  assert.match(server, /reporter_access_blockers: reporterAccessBlockers/);
  assert.match(server, /reporter_authority_letter_issued: hasMatchingAuthorityLetter/);
  assert.match(server, /reporter_id_card_issued:/);
  assert.match(admin, /Reporter onboarding diagnostics/);
  assert.match(admin, /Admin: investigate the access RPC or migration state/);
  assert.match(admin, /there is no manual subscriber-to-reporter promotion/);
});
