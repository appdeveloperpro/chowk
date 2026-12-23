const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const migration = read("../supabase/migrations/0120_reporter_credential_integrity.sql");
const mobileCorrectionMigration = read("../supabase/migrations/0125_reporter_mobile_correction_before_otp.sql");
const optionalReporterOtpMigration = read("../supabase/migrations/0128_reporter_otp_optional_for_credentials.sql");
const reporterCredentialFlowMigration = read("../supabase/migrations/0129_reporter_authority_first_id_card_and_delivery.sql");
const reporterAuthorityLetterPrintMigration = read("../supabase/migrations/0130_reporter_authority_letter_print_permissions.sql");
const server = read("../src/server.js");
const reporter = read("../public/reporter.js");
const reporterCss = read("../public/reporter.css");
const admin = read("../public/admin-dashboard.js");
const credentialUi = read("../public/credential.js");

test("SMS OTP sending is agreement-first and rate-limited persistently", () => {
  assert.match(migration, /chowk_reporter_reserve_mobile_otp_send/);
  assert.match(migration, /chowk_reporter_staff_role_agreement_is_accepted\(actor\)/);
  assert.match(migration, /last_request > now\(\) - interval '60 seconds'/);
  assert.match(migration, /reporter_mobile_otp_send_limits/);
  assert.match(server, /chowk_reporter_reserve_mobile_otp_send/);
  assert.match(reporter, /Accept the current Reporter job agreement before requesting an SMS verification code/);
  assert.match(reporter, /pattern: "\[0-9\]\{6\}"/);
});

test("applicants can correct an unverified current application mobile before OTP", () => {
  assert.match(mobileCorrectionMigration, /application\.status in \('approved', 'active'\)/);
  assert.match(mobileCorrectionMigration, /chowk_reporter_mobile_is_verified\(actor\)/);
  assert.match(mobileCorrectionMigration, /where details\.application_id = current_application_id/);
  assert.match(mobileCorrectionMigration, /set mobile_number = target_mobile/);
  assert.match(mobileCorrectionMigration, /grant execute on function public\.chowk_reporter_update_application_mobile\(text\)\s+to authenticated/);
  assert.match(server, /\/api\/reporter\/mobile-otp\/update-number/);
  assert.match(reporter, /Wrong number\? Update the application mobile below/);
  assert.match(reporter, /\/api\/reporter\/mobile-otp\/update-number/);
});

test("new application mobile is not silently copied from the account phone", () => {
  assert.match(reporter, /const mobileNumber = addField\(profileStep, "Primary mobile number", "mobile_number", "tel", savedMobile,/);
  assert.doesNotMatch(reporter, /savedMobile\s*\|\|\s*accountMobile/);
});

test("reporter credentials require verified organization identity and complete issuance details", () => {
  assert.match(migration, /organization\.is_verified/);
  assert.match(migration, /A current reporter profile photo is required before issuing an ID card/);
  assert.match(migration, /reporter ID, current assignment, position, RTO, city and state are required/);
  assert.match(server, /organizationLegalName/);
  assert.match(server, /RTO code/);
  assert.match(server, /organizationProfileReady/);
  assert.match(server, /reporter_profile_photo_ready/);
  assert.match(admin, /organizationProfile\?\.is_verified/);
});

test("SMS OTP is optional for Reporter credential issue, acknowledgement, and public status", () => {
  const issueFunction = optionalReporterOtpMigration.match(
    /create or replace function public\.chowk_admin_issue_credential[\s\S]*?\n\$\$;/
  )?.[0];
  const acknowledgementFunction = optionalReporterOtpMigration.match(
    /create or replace function public\.chowk_reporter_acknowledge_credential[\s\S]*?\n\$\$;/
  )?.[0];
  const verificationFunction = optionalReporterOtpMigration.match(
    /create or replace function public\.chowk_verify_staff_credential[\s\S]*?\n\$\$;/
  )?.[0];
  assert.ok(issueFunction);
  assert.ok(acknowledgementFunction);
  assert.ok(verificationFunction);
  assert.match(issueFunction, /chowk_reporter_staff_role_agreement_is_accepted/);
  assert.doesNotMatch(issueFunction, /chowk_reporter_mobile_is_verified/);
  assert.match(acknowledgementFunction, /chowk_reporter_staff_role_agreement_is_accepted/);
  assert.doesNotMatch(acknowledgementFunction, /chowk_reporter_mobile_is_verified/);
  assert.match(acknowledgementFunction, /staff_role_assignments/);
  assert.doesNotMatch(verificationFunction, /chowk_reporter_mobile_is_verified/);
  assert.doesNotMatch(server, /must verify the application mobile number by SMS OTP before credentials can be issued/);
  assert.match(reporter, /panel\.open = reporterOtpSentFor === String\(application\.id\)/);
});

test("Reporter ID cards require an acknowledged current authority letter", () => {
  const guard = reporterCredentialFlowMigration.match(
    /create or replace function public\.chowk_require_reporter_authority_before_id_card\(\)[\s\S]*?\n\$\$;/
  )?.[0];
  assert.ok(guard);
  assert.match(guard, /new\.credential_type = 'id_card'/);
  assert.match(guard, /new\.role_snapshot = 'reporter'/);
  assert.match(guard, /authority\.credential_type = 'authority_letter'/);
  assert.match(guard, /authority\.acknowledged_at is not null/);
  assert.match(guard, /chowk_verify_staff_credential\(authority\.verification_token\)->>'status' = 'active'/);
  assert.match(reporterCredentialFlowMigration, /before insert on public\.staff_credentials/);
  assert.match(server, /can_issue_id_card: canIssueReporterCredential\s*&& hasReporterPhoto\s*&& hasAcceptedAuthorityLetter/);
  assert.match(admin, /Issue the authority letter first/);
});

test("authority acknowledgement does not retain the legacy SMS OTP trigger gate", () => {
  const activationGuard = reporterCredentialFlowMigration.match(
    /create or replace function public\.chowk_validate_reporter_authority_activation\(\)[\s\S]*?\n\$\$;/
  )?.[0];
  assert.ok(activationGuard);
  assert.match(activationGuard, /new\.status = 'active'/);
  assert.match(activationGuard, /chowk_reporter_staff_role_agreement_is_accepted/);
  assert.match(activationGuard, /reporter\.reporter_code = new\.reporter_code_snapshot/);
  assert.doesNotMatch(activationGuard, /chowk_reporter_mobile_is_verified/);
  assert.doesNotMatch(activationGuard, /SMS verification/);
});

test("legacy ID cards issued before any matching authority acknowledgement are superseded", () => {
  assert.match(reporterCredentialFlowMigration, /update public\.staff_credentials id_card[\s\S]*?set status = 'superseded'/);
  assert.match(reporterCredentialFlowMigration, /authority\.acknowledged_at <= id_card\.issued_at/);
  assert.match(reporterCredentialFlowMigration, /authority\.reporter_code_snapshot = id_card\.reporter_code_snapshot/);
  assert.match(reporterCredentialFlowMigration, /authority\.valid_until >= id_card\.issued_at::date/);
  assert.match(reporterCredentialFlowMigration, /drop trigger if exists chowk_activate_reporter_id_cards_after_authority_ack/);
  assert.match(reporterCredentialFlowMigration, /drop function if exists public\.chowk_activate_reporter_id_cards_after_authority_ack/);
});

test("issued Reporter credentials notify the applicant in their reporter desk", () => {
  assert.match(reporterCredentialFlowMigration, /create or replace function public\.chowk_notify_reporter_credential_issued/);
  assert.match(reporterCredentialFlowMigration, /Reporter authority letter ready/);
  assert.match(reporterCredentialFlowMigration, /Reporter ID card ready/);
  assert.match(reporterCredentialFlowMigration, /insert into public\.user_notifications\(user_id, title, message, action, event_key\)/);
  assert.match(reporterCredentialFlowMigration, /format\('reporter-credential-issued:%s', new\.id\)/);
  assert.match(reporterCredentialFlowMigration, /action[\s\S]*?'\/reporter'/);
});

test("admin credential records show Reporter IDs and only one Details action", () => {
  assert.match(admin, /reporter_code: credential\.reporter_code_snapshot \|\| "—"/);
  assert.match(admin, /\["name", "email", "reporter_code", "role", "type", "reference", "status", "scope", "valid_until"\]/);
  assert.match(admin, /\.slice\(0, section === "reporter-onboarding-diagnostics" \? 14 : section === "reporter-credentials" \? 9/);
  assert.match(admin, /\["Reporter ID", credential\.reporter_code_snapshot \|\| "—"\]/);
  assert.match(admin, /\["Account email", credential\.owner_email \|\| "—"\]/);
  assert.match(admin, /\$\{person\.email \|\| person\.id\}/);
  const credentialActions = admin.match(
    /if \(section === "reporter-credentials"\) \{[\s\S]*?\n  \}\n\n  if \(section === "reporter-positions"\)/
  )?.[0];
  assert.ok(credentialActions);
  assert.equal((credentialActions.match(/rowButton\(container, "Details"/g) || []).length, 1);
});

test("applicants can refresh issued credentials without resetting their application form", () => {
  const refreshAction = reporter.match(
    /const refresh = element\("button", "reporter-button secondary", "Check for new credentials"\);[\s\S]*?renderCredentials\(\);[\s\S]*?showMessage\("Reporter credentials refreshed\.", true\);/
  )?.[0];
  assert.ok(refreshAction);
  assert.match(refreshAction, /request\("\/api\/reporter\/status"\)/);
  assert.match(refreshAction, /request\("\/api\/reporter\/staff-agreement"\)/);
  assert.doesNotMatch(refreshAction, /loadReporterDesk\(\)/);
});

test("only the next applicant credential action is expanded by default", () => {
  assert.match(reporter, /let expandedActionCard = false/);
  assert.match(reporter, /const isActionRequired = hasApplicantAction && !expandedActionCard/);
  assert.match(reporter, /card\.open = isActionRequired/);
  assert.match(reporter, /card\.addEventListener\("toggle", \(\) => \{/);
  assert.match(reporter, /if \(openCard !== card\) openCard\.open = false/);
  assert.match(reporter, /element\("summary", "reporter-credential-summary"\)/);
  assert.match(reporter, /"Action required"/);
  assert.match(reporter, /Next: acknowledge this authority letter/);
  assert.match(reporterCss, /\.reporter-credential\[open\] > \.reporter-credential-summary/);
  assert.match(reporterCss, /\.reporter-credential-summary:focus-visible/);
});

test("authority acknowledgement tells applicants the exact account name to type", () => {
  assert.match(reporter, /const accountName = String\(identity\?\.full_name \|\| ""\)\.trim\(\)/);
  assert.match(reporter, /Type your account name exactly as shown: \$\{accountName\}/);
  assert.match(reporter, /profile has no saved full name/);
});

test("primary reporter dashboard links retain high-contrast text inside action rows", () => {
  assert.match(reporterCss, /\.reporter-credential-actions a\.reporter-button:not\(\.secondary\)\s*\{[^}]*color:\s*#111827;/);
});

test("public credential status follows current reporter access and does not expose emergency details", () => {
  assert.match(optionalReporterOtpMigration, /chowk_user_has_active_reporter_assignment/);
  assert.doesNotMatch(optionalReporterOtpMigration, /chowk_reporter_mobile_is_verified/);
  assert.match(migration, /authority\.scope_snapshot->>'rto_code'/);
  assert.match(migration, /chowk_validate_reporter_authority_activation/);
  assert.match(server, /new URL\("\/credential", publicAppOrigin\(request\)\)/);
  assert.match(server, /const html = await renderVerifiedCredentialPrintPage\(credential, request, token\)/);
  assert.doesNotMatch(server, /<dt>Emergency contact<\/dt>/);
  assert.doesNotMatch(server, /<dt>Blood group<\/dt>/);
});

test("admins can see the confirmed OTP timestamp", () => {
  assert.match(migration, /phone_confirmed_at timestamptz,[\s\S]*?reporter_access_active boolean/);
  assert.match(server, /reporter_mobile_otp_verified_at/);
  assert.match(admin, /Verified by OTP · \$\{formatDateTime\(details\.mobile_otp_verified_at\)\}/);
});

test("credential administration includes active reporters and effective status", () => {
  assert.match(server, /role=in\.\(moderator,editor,reporter,subscriber\)/);
  assert.match(server, /credentialEffectiveStatuses/);
  assert.match(server, /effective_status/);
  assert.match(admin, /credential\.effective_status/);
  assert.match(reporter, /credential\.effective_status/);
});

test("reporter credential rendering uses the shared element helper", () => {
  assert.match(reporter, /actions\.append\(element\("span", "", `Issued \$\{formatDate\(credential\.issued_at\)\}`\)\)/);
  assert.doesNotMatch(reporter, /makeElement/);
});

test("credential issue errors include a safe database reference", () => {
  assert.match(server, /const issuanceError = apiErrorMessage\(result\.payload, "Staff credential could not be issued\."\)/);
  assert.match(server, /result\.response\.status >= 409[\s\S]*?databaseErrorReference\(result\.payload\)/);
});

test("credential reissue and audit lifecycle are visible to admins", () => {
  assert.match(admin, /Reissuing this/);
  assert.match(admin, /openCredentialDetailsDialog/);
  assert.match(admin, /Revocation reason/);
  assert.match(admin, /Acknowledged name/);
  assert.match(server, /acknowledged_name,acknowledged_at,revoked_by/);
});

test("credential printing authorizes reporter photos and degrades safely", () => {
  assert.match(server, /renderVerifiedCredentialPrintPage\(credential, request, session\.token\)/);
  assert.match(server, /ID card photo fallback used/);
  assert.match(server, /catch \(error\)[\s\S]*?fields\.photo = ""/);
});

test("authenticated applicants can verify and print the formal authority letter", () => {
  assert.match(reporterAuthorityLetterPrintMigration, /grant execute on function public\.chowk_verify_staff_credential\(text\)\s+to authenticated/);
  assert.match(server, /<h1>LETTER OF AUTHORITY<\/h1>/);
  assert.match(server, /To whom it may concern/);
  assert.match(server, /ASSIGNED COVERAGE/);
  assert.match(server, /renderVerifiedCredentialPrintPage\(credential, request, session\.token\)/);
});

test("public credential verification handles malformed and unavailable states", () => {
  assert.match(server, /This credential verification token is invalid or incomplete/);
  assert.match(credentialUi, /Try again/);
  assert.match(credentialUi, /temporarily unavailable/);
  assert.match(credentialUi, /No matching Chowk credential/);
});
