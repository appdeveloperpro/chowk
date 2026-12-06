const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { createReporterAgreementReceiptPdf } = require("../src/reporter-agreement");
const { isReporterPersonName } = require("../src/reporter-validation");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const auth = read("../public/auth.js");
const reporter = read("../public/reporter.js");
const reporterPage = read("../public/reporter.html");
const server = read("../src/server.js");
const migration = read("../supabase/migrations/0112_reporter_journey_reliability.sql");
const reporterSchema = read("../supabase/migrations/0038_reporter_parent_and_permanent_address.sql");
const notificationDeduplicationMigration = read("../supabase/migrations/0122_reporter_notification_deduplication.sql");
const acceptanceCopyUniqueRepairMigration = read("../supabase/migrations/0123_reporter_acceptance_copy_unique_repair.sql");
const acceptanceConstraintNameRepairMigration = read("../supabase/migrations/0124_drop_legacy_reporter_acceptance_uniqueness.sql");

test("editing either password clears stale confirmation validity", () => {
  assert.match(auth, /form\.elements\.password\.addEventListener\("input", \(\) => \{\s*form\.elements\.confirmPassword\.setCustomValidity\(""\)/);
});

test("reporter names accept common punctuation without accepting punctuation-only values", () => {
  assert.equal(isReporterPersonName("O'Connor", 2, 120), true);
  assert.equal(isReporterPersonName("Anne-Marie", 2, 120), true);
  assert.equal(isReporterPersonName("D’Silva", 2, 120), true);
  assert.equal(isReporterPersonName("--", 2, 120), false);
});

test("permanent address line two is optional in the UI and server validation", () => {
  assert.match(reporter, /"permanent_address_line2"[\s\S]{0,180}\{ required: false/);
  assert.match(server, /Enter a valid area or locality, or leave it blank\./);
  assert.match(reporterSchema, /length\(trim\(coalesce\(private_details ->> 'permanent_address_line2', ''\)\)\) > 160/);
});

test("Reporter submission validates bank details, consent and all required documents before RPC", () => {
  assert.match(server, /"bank_name"[\s\S]*?Enter a valid bank name\./);
  assert.match(server, /"bank_account_number"[\s\S]*?Enter a valid bank account number/);
  assert.match(server, /"bank_ifsc"[\s\S]*?Enter a valid 11-character IFSC code\./);
  assert.match(server, /details\.masked_aadhaar_confirmed !== true[\s\S]*?details\.document_processing_consent !== true/);
  assert.match(server, /bank_account_number_confirmation/);
  assert.match(server, /reporterApplicationDocumentsError\(/);
  assert.match(reporter, /bank_account_number_confirmation: String\(values\.get\("bank_account_number_confirm"\)/);
  assert.match(reporter, /steps\[activeStep\]\.contains\(accountNumberConfirm\)[\s\S]*?validateAccountNumber\(\)/);
  assert.match(reporter, /bankAccountConfirmationRequired\(\) && !validateAccountNumber\(\)[\s\S]*?returnToBankAccountConfirmation\(\)/);
  assert.match(reporter, /accountNumberConfirm\.required = bankFieldsRequired/);
  assert.match(reporter, /bankStepIsActive && bankAccountConfirmationRequired\(\) && !matches/);
  assert.match(reporter, /form\.noValidate = true/);
  assert.match(reporter, /validateApplicationSteps = \(\) => \{[\s\S]*?for \(let index = 0; index < steps\.length; index \+= 1\)/);
  assert.match(reporter, /activeStep = index;\s*updateSteps\(\);\s*invalidField\.reportValidity\(\)/);
  assert.match(reporter, /let bankAccountConfirmationRequired;[\s\S]*?bankAccountConfirmationRequired = \(\) =>/);
  assert.match(reporter, /let validateApplicationSteps;[\s\S]*?validateApplicationSteps = \(\) =>/);
  const controlValidator = reporter.match(/function reporterControlError\(control\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(controlValidator);
  assert.doesNotMatch(controlValidator, /bank_account_number_confirm/);
});

test("requested Reporter resubmissions validate only requested fields and documents", () => {
  assert.match(server, /partial && !partialFields\.has\(field\)/);
  assert.match(server, /reviewRequests\s*\.filter\(\(item\) => item\?\.kind === "reupload"\)/);
  assert.match(reporter, /control\.name === "bank_account_number_confirm"\s*\?\s*"bank_account_number"/);
});

test("admin agreement records use stable paginated queries without a 1000-row cap", () => {
  const recordsStart = server.indexOf('if (pathname === "/api/admin/agreement-records"');
  const recordsEnd = server.indexOf('if (pathname === "/api/admin/', recordsStart + 1);
  const endpoint = server.slice(recordsStart, recordsEnd);
  assert.ok(recordsStart >= 0);
  assert.match(endpoint, /supabaseRequestAll\(/);
  assert.doesNotMatch(endpoint, /limit=1000/);
  assert.match(endpoint, /order=accepted_at\.desc,id\.desc/);
});

test("ambiguous submissions reconcile application state without deleting their documents", () => {
  assert.match(reporter, /async function request\(path, method = "GET", body, timeoutMs = 45_000\)/);
  assert.match(reporter, /RequestNetworkError/);
  assert.match(reporter, /RequestResponseError/);
  assert.match(reporter, /async function reconcileReporterApplicationTimeout\(error, resubmitting = false\)[\s\S]*?error\.requestPath !== "\/api\/reporter\/applications"[\s\S]*?error\.requestMethod !== "POST"[\s\S]*?loadReporterDesk\(\)/);
  assert.match(reporter, /The server may have completed this action/);
});

test("reporter status notifications are scoped, readable and idempotent", () => {
  assert.match(migration, /after update of status on public\.reporter_applications/);
  assert.match(migration, /on conflict \(user_id, event_key\) do nothing/);
  assert.match(server, /user_id=eq\.\$\{encodeURIComponent\(session\.identity\.id\)\}[\s\S]{0,180}action=eq\.%2Freporter/);
  assert.match(reporter, /\/api\/reporter\/notifications\/\$\{notification\.id\}\/read/);
  assert.match(notificationDeduplicationMigration, /before insert on public\.user_notifications/);
  assert.match(notificationDeduplicationMigration, /reporter-job-agreement-version:/);
  assert.match(server, /dedupeReporterNotifications\(notifications\.payload \|\| \[\]\)\.slice\(0, 20\)/);
});

test("reporter dashboard keeps only the newest copy of duplicate update notices", () => {
  const helperSource = server.match(
    /function dedupeReporterNotifications\(notifications\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(helperSource, "Reporter notification dedupe helper should exist");
  const dedupeReporterNotifications = new Function(
    `${helperSource}; return dedupeReporterNotifications;`
  )();
  const notifications = [
    { id: 8, title: "Reporter job agreement ready", message: "Review version v1.0", created_at: "2026-12-07T03:48:00Z" },
    { id: 7, title: "Reporter job agreement ready", message: "Review version v1.0", created_at: "2026-12-07T02:51:00Z" },
    { id: 6, title: "Reporter application approved", message: "Your application was approved." }
  ];

  assert.deepEqual(dedupeReporterNotifications(notifications), [notifications[0], notifications[2]]);
});

test("Reporter agreement errors surface a safe database error-code reference", () => {
  const helperSource = server.match(
    /function databaseErrorReference\(payload\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(helperSource, "Reporter database error reference helper should exist");
  const databaseErrorReference = new Function(
    `${helperSource}; return databaseErrorReference;`
  )();

  assert.equal(databaseErrorReference({ code: "P0002" }), " (error code: P0002)");
  assert.equal(databaseErrorReference({
    code: "P2010",
    database_code: "23505",
    database_constraint: "staff_role_agreement_acceptances_custom_key"
  }), " (error code: 23505, constraint: staff_role_agreement_acceptances_custom_key)");
  assert.equal(databaseErrorReference({
    database_code: "23505",
    database_constraint: "invalid constraint; key=private"
  }), " (error code: 23505)");
  assert.equal(databaseErrorReference({ code: "INVALID" }), "");
  assert.match(server, /accepted\.response\.status >= 409[\s\S]*?databaseErrorReference\(accepted\.payload\)/);
});

test("Reporter acceptance retains copies by rendered hash rather than blocking a new application copy", () => {
  assert.match(
    acceptanceCopyUniqueRepairMigration,
    /create unique index if not exists staff_role_agreement_acceptance_copy_unique_idx[\s\S]*?user_id, role, agreement_version_id, rendered_sha256[\s\S]*?where rendered_sha256 is not null/i
  );
  assert.match(
    acceptanceCopyUniqueRepairMigration,
    /drop constraint if exists staff_role_agreement_acceptances_user_id_role_agreement_version_id_key/
  );
  assert.match(
    acceptanceConstraintNameRepairMigration,
    /pg_get_constraintdef\(constraint_row\.oid\)\s*=\s*'UNIQUE \(user_id, role, agreement_version_id\)'/
  );
  assert.match(
    acceptanceConstraintNameRepairMigration,
    /drop constraint %I/
  );
});

test("drafts expire after 90 days and have a scheduled cleanup function", () => {
  assert.match(migration, /interval '90 days'/);
  assert.match(migration, /chowk_cleanup_expired_reporter_application_drafts/);
  assert.match(reporterPage, /expire 90 days after your last save/);
});

test("expired draft cleanup cannot delete documents being submitted", () => {
  const protection = migration.match(
    /create or replace function public\.chowk_protect_reporter_application_document_cleanup\(\)[\s\S]*?\$\$;/
  )?.[0];
  assert.ok(protection);
  assert.match(migration, /order by expires_at, user_id/);
  assert.match(protection, /pg_advisory_xact_lock\([\s\S]*?new\.user_id::text/);
  assert.match(protection, /cleanup\.storage_path = new\.storage_path/);
  assert.match(protection, /cleanup\.status in \('pending', 'failed', 'processing'\)/);
  assert.match(migration, /before insert on public\.reporter_application_documents/);
});

test("name correction is guarded by subscriber and agreement acceptance state", () => {
  assert.match(migration, /chowk_reporter_update_own_name/);
  assert.match(migration, /current_role <> 'subscriber'/);
  assert.match(migration, /The account name cannot be changed after accepting a Reporter job agreement/);
  assert.match(server, /previous_acceptance_exists: hasPriorAcceptance/);
  assert.match(reporter, /\/api\/reporter\/profile\/name/);
  assert.match(reporter, /agreement\.previous_acceptance_exists[\s\S]*?does not match this current personalized copy[\s\S]*?This version still needs acceptance/);
});

test("accepted agreement receipt PDF includes the recorded personalized copy", async () => {
  const pdf = await createReporterAgreementReceiptPdf({
    renderedContent: "Reporter Job Agreement\n\n1. Terms of engagement.",
    version: "v1",
    signerName: "A. Reporter",
    acceptedAt: "December 3, 2026 at 2:30:00 pm IST",
    renderedSha256: "a".repeat(64)
  });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.match(server, /staff-agreement\/receipt/);
  assert.match(reporter, /Download accepted agreement copy/);
});

test("reporter page language matches its English application content", () => {
  assert.match(reporterPage, /<html lang="en">/);
});

test("remaining document uploads are capped at two concurrent requests", () => {
  assert.match(reporter, /async function allSettledBatches\(items, batchSize, operation\)/);
  assert.match(reporter, /allSettledBatches\(documentTypes, 2/);
});
