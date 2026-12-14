const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0103_reporter_application_drafts.sql"),
  "utf8"
);
const server = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
const reporterUi = fs.readFileSync(path.join(__dirname, "../public/reporter.js"), "utf8");
const reporterCss = fs.readFileSync(path.join(__dirname, "../public/reporter.css"), "utf8");
const inlineFeedback = fs.readFileSync(path.join(__dirname, "../public/inline-feedback.js"), "utf8");

test("reporter drafts are private and scoped to the signed-in subscriber", () => {
  assert.match(migration, /create table if not exists public\.reporter_application_drafts/);
  assert.match(migration, /alter table public\.reporter_application_drafts enable row level security/);
  assert.match(migration, /revoke all on public\.reporter_application_drafts from anon, authenticated/);
  assert.match(migration, /where id = applicant and role = 'subscriber'/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /drop trigger if exists chowk_lock_reporter_application_draft[\s\S]*?create trigger chowk_lock_reporter_application_draft/);
  assert.match(migration, /drop trigger if exists chowk_clear_reporter_application_draft_after_submission[\s\S]*?create trigger chowk_clear_reporter_application_draft_after_submission/);
  assert.match(migration, /after insert on public\.reporter_applications/);
  assert.match(migration, /delete from public\.reporter_application_drafts\s+where user_id = new\.user_id/);
});

test("reporter drafts restore values and progress and autosave edits", () => {
  assert.match(reporterUi, /request\("\/api\/reporter\/application-draft"\)/);
  assert.match(reporterUi, /form\.addEventListener\("input", \(\) => scheduleDraftSave\(\)\)/);
  assert.match(reporterUi, /current_step: activeStep/);
  assert.match(reporterUi, /existing\?\.current_step/);
  assert.match(reporterUi, /renderApplicationForm\("new", reporterData\.draft \|\| null\)/);
  assert.match(reporterUi, /request\("\/api\/reporter\/application-draft", "PUT"/);
  assert.match(inlineFeedback, /method === "PUT" \|\| method === "PATCH"[\s\S]*?Your changes have been saved\./);
  assert.match(server, /chowk_reporter_save_application_draft/);
});

test("new subscribers without an application restore the saved draft", () => {
  const renderStatusStart = reporterUi.indexOf("function renderStatus()");
  const renderStatusEnd = reporterUi.indexOf("\nfunction renderCredentials()", renderStatusStart);
  const renderStatus = reporterUi.slice(renderStatusStart, renderStatusEnd);
  const branchEnd = renderStatus.indexOf(
    '\n  statusPanel.append(element("h2", "", reporter ? "Reporter profile"'
  );
  const newSubscriberBranch = renderStatus.slice(0, branchEnd);

  assert.notEqual(renderStatusStart, -1);
  assert.notEqual(branchEnd, -1);
  assert.match(newSubscriberBranch, /renderApplicationForm\("new", reporterData\.draft \|\| null\)/);
});

test("remaining application documents upload concurrently with visible progress and a timeout", () => {
  assert.match(reporterUi, /allSettledBatches\(documentTypes, 2/);
  assert.match(reporterUi, /Uploaded \$\{completedUploads\} of \$\{remainingUploads\} remaining documents/);
  assert.match(reporterUi, /90_000\)\)\.data/);
  assert.match(server, /AbortSignal\.timeout\(Math\.max\(apiTimeoutMs, 60_000\)\)/);
});

test("reporter desk distinguishes sign-in failures and styles its centered actions", () => {
  assert.match(reporterUi, /error\.message === "Sign in to access your reporter account\."/);
  assert.match(reporterUi, /Reporter database update required/);
  assert.match(reporterUi, /0103_reporter_application_drafts\.sql/);
  assert.match(reporterUi, /missingDraftFunction \? "Check again" : "Try again"/);
  assert.match(reporterUi, /renderReporterDeskFailure/);
  assert.match(reporterCss, /\.reporter-session-actions[\s\S]*justify-content: center/);
  assert.match(reporterCss, /\.reporter-button \{[\s\S]*text-decoration: none/);
});

test("Reporter Desk centers initial loading and processing feedback", () => {
  assert.match(reporterCss, /\.reporter-skeleton \{[\s\S]*justify-items: center/);
  assert.match(
    reporterCss,
    /\.reporter-main \.inline-feedback-region\.info \{[\s\S]*position: fixed[\s\S]*top: 50%[\s\S]*left: 50%/
  );
  assert.match(reporterCss, /@keyframes reporter-processing-spin/);
  assert.match(reporterCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*reporter-processing-spin/);
  assert.match(inlineFeedback, /region\.setAttribute\("role", kind === "error" \? "alert" : "status"\)/);
});

test("Reporter Desk includes state-aware, accessible and mobile-safe UX", () => {
  assert.match(reporterUi, /openReporterConfirmation/);
  assert.match(reporterUi, /startReporterOtpCooldown/);
  assert.match(reporterUi, /setReporterIntro/);
  assert.match(reporterUi, /beforeunload/);
  assert.match(reporterUi, /Refresh document links/);
  assert.match(reporterUi, /aria-current/);
  assert.match(reporterUi, /next=%2Freporter/);
  assert.match(reporterCss, /reporter-confirm-dialog/);
  assert.match(reporterCss, /reporter-skeleton-line/);
  assert.match(reporterCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(reporterCss, /grid-template-columns: 1fr/);
});

test("uploaded draft files are account-validated and cleared securely", () => {
  assert.match(server, /function reporterApplicationDraftError/);
  assert.match(server, /applications\/\$\{userId\}\/\$\{document\.document_type\}/);
  assert.match(migration, /bucket_id = 'chowk-reporter-applications'/);
  assert.match(server, /chowk_reporter_delete_application_draft/);
  assert.match(server, /target_reason: "upload_abandoned"/);
  assert.match(server, /await removeReporterApplicationDocument/);
  assert.match(reporterUi, /Clear saved draft/);
});
