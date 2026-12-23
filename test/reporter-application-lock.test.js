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
const typeOnlyMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0099_use_reporter_type_as_classification.sql"),
  "utf8"
);
const positionMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0100_rename_reporter_types_to_positions.sql"),
  "utf8"
);
const reporterAgreement = require("../src/reporter-agreement");
const reporterAgreementTemplate = fs.readFileSync(
  path.join(__dirname, "../src/reporter-agreement-template.txt"),
  "utf8"
);
const reporterRoleGuardMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0097_guard_reporter_role_activation.sql"),
  "utf8"
);
const onboardingIntegrityMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0101_reporter_onboarding_integrity.sql"),
  "utf8"
);
const optionalReporterOtpMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0128_reporter_otp_optional_for_credentials.sql"),
  "utf8"
);
const mobileOtpMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0119_reporter_mobile_otp_verification.sql"),
  "utf8"
);
const reporterRoleUnificationMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0104_reporter_account_role_unification.sql"),
  "utf8"
);
const positionSubmissionMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0102_reporter_position_submission_compatibility.sql"),
  "utf8"
);
const positionSubmissionRuntimeFix = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0106_reporter_position_submission_rpc.sql"),
  "utf8"
);
const applicationDocumentsMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0015_reporter_application_documents.sql"),
  "utf8"
);
const targetedResubmissionMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0037_targeted_reporter_application_resubmission.sql"),
  "utf8"
);
const resubmissionWrapperMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0038_reporter_parent_and_permanent_address.sql"),
  "utf8"
);
const reviewActionMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0107_reporter_review_action_constraints.sql"),
  "utf8"
);
const originalReporterSubmissionMigration = fs.readFileSync(
  path.join(__dirname, "../supabase/migrations/0014_dynamic_reporter_agreements.sql"),
  "utf8"
);
const inlineFeedbackCss = fs.readFileSync(
  path.join(__dirname, "../public/inline-feedback.css"),
  "utf8"
);
test("reporter positions are assigned by reviewers and submissions cannot overwrite applications", () => {
  assert.match(migration, /if target_type is not null then/);
  assert.match(migration, /reporter_type_id,\s*applicant_details_confirmed/);
  assert.match(migration, /target_rto,\s*null,\s*true,/);
  assert.match(migration, /on conflict \(user_id\) do nothing/);
  assert.doesNotMatch(migration, /on conflict \(user_id\) do update/);
  assert.match(categoryMigration, /revoke all on function public\.chowk_submit_reporter_application\(/);
  assert.doesNotMatch(categoryMigration, /revoke all on function public\.chow_submit_reporter_application\(/);
});

test("reporter application submission avoids the removed reporter type table", () => {
  const helper = positionSubmissionMigration.match(
    /create or replace function public\.chowk_submit_reporter_application_with_document\([\s\S]*?\n\$\$;/
  );

  assert.ok(helper);
  assert.match(helper[0], /Reporter agreements are issued after application approval/);
  assert.match(helper[0], /return public\.chowk_submit_reporter_application\(/);
  assert.doesNotMatch(helper[0], /reporter_types|reporter_type_id/);
  assert.match(positionSubmissionMigration, /to authenticated;/);
});

test("the active reporter submission chain replaces its stale compatibility function", () => {
  const helper = positionSubmissionRuntimeFix.match(
    /create function public\.chowk_submit_reporter_application_with_document\([\s\S]*?\n\$\$;/
  );

  assert.ok(helper);
  assert.match(originalReporterSubmissionMigration, /public\.reporter_types/);
  assert.match(applicationDocumentsMigration, /public\.chowk_submit_reporter_application_with_document\(/);
  assert.match(positionSubmissionRuntimeFix, /drop function if exists public\.chowk_accept_current_reporter_agreement_with_document\(/);
  assert.match(positionSubmissionRuntimeFix, /drop function if exists public\.chowk_submit_reporter_application_with_document\(/);
  assert.match(helper[0], /target_position bigint/);
  assert.match(helper[0], /return public\.chowk_submit_reporter_application\(/);
  assert.doesNotMatch(helper[0], /reporter_types|reporter_type_id|target_type/);
  assert.doesNotMatch(server, /reporter_types|reporter_type_id/);
  assert.doesNotMatch(reporterUi, /reporter_types|reporter_type_id/);
});

test("reporter onboarding migration targets the existing agreement RPC signature", () => {
  assert.match(
    onboardingIntegrityMigration,
    /revoke all on function public\.chowk_accept_current_reporter_staff_role_agreement\(uuid, text, text, text\)/
  );
  assert.match(
    onboardingIntegrityMigration,
    /drop function if exists public\.chowk_accept_current_reporter_staff_role_agreement\(uuid, text, text, text\)/
  );
  assert.doesNotMatch(onboardingIntegrityMigration, /public\.chow_accept_current_reporter_staff_role_agreement/);
});

test("reporter role migration uses the shared function patch helper", () => {
  assert.match(
    reporterRoleUnificationMigration,
    /chowk_org_patch_newsroom_function\([\s\S]*chowk_workspace_transition_article/
  );
});

test("reporter upload progress uses neutral info feedback without an i-prefix", () => {
  assert.match(reporterUi, /function showProgressMessage\(text\)/);
  assert.match(reporterUi, /showProgressMessage\(`Uploading/);
  assert.doesNotMatch(inlineFeedbackCss, /\.inline-feedback-region\.info::before\s*\{[^}]*content:\s*["']i["']/i);
});

test("only administrator-requested updates can edit or replace application data", () => {
  assert.match(server, /currentApplication && currentApplication\.status !== "needs_information"/);
  assert.match(server, /chowk_resubmit_reporter_application/);
  assert.doesNotMatch(server, /rejectedReapplication/);
  assert.match(server, /item\?\.kind === "reupload" && item\.field === body\.document_type/);
  assert.match(reporterUi, /if \(application\?\.status === "needs_information"\)/);
  assert.doesNotMatch(reporterUi, /application\?\.status === "needs_information" \|\| application\?\.status === "rejected"/);
});

test("review requests give field-specific guidance and only allow actionable updates", () => {
  const reviewStart = adminDashboard.indexOf("async function openReporterReviewDialog");
  const reviewEnd = adminDashboard.indexOf(
    "\nasync function openApprovedReporterPositionDialog",
    reviewStart
  );
  const reviewDialog = adminDashboard.slice(reviewStart, reviewEnd);

  assert.match(reviewDialog, /addReviewRequestControl\(row, field, label, \["correction"\]/);
  assert.match(reviewDialog, /addReviewRequestControl\(row, submittedDocument\.document_type, label, \["reupload"\]/);
  assert.match(adminDashboard, /Instructions for the applicant/);
  assert.match(adminDashboard, /instruction\.required = requestEnabled && checkbox\.checked/);
  assert.match(adminDashboard, /Enter at least two non-space characters describing the requested change/);
  assert.match(reviewDialog, /reviewNoteField\.hidden = !showReviewNote/);
  assert.match(reviewDialog, /reviewNoteHelp\.hidden = !showReviewNote/);
  assert.match(reviewDialog, /reviewNote\.disabled = !showReviewNote/);
  assert.match(reviewDialog, /reviewNote\.required = rejection/);
  assert.match(reviewDialog, /const showReviewNote = requestEnabled \|\| rejection/);
  assert.match(adminDashboard, /approvalAttestation\.hidden = !approval/);
  assert.match(adminDashboard, /if \(!approval\) signature\.checked = false/);
  assert.match(server, /if \(decision === "rejected" && reviewNote\.length < 2\)/);
  assert.doesNotMatch(reviewDialog, /\["correction",\s*"other"\]|\["reupload",\s*"other"\]/);
  assert.match(server, /!\["correction", "reupload"\]\.includes\(item\.kind\)/);
  assert.match(reviewActionMigration, /chowk_admin_review_reporter_application_scoped\(bigint,text,text,text,text,boolean,jsonb,bigint\)'::regprocedure/);
  assert.match(reviewActionMigration, /not in \('correction', 'reupload'\)/);
  assert.match(reviewActionMigration, /if decision = 'rejected'[\s\S]*?A clear applicant-facing note is required for a rejection/);
  assert.match(reviewActionMigration, /request\.value ->> 'kind' is distinct from 'reupload'/);
  assert.match(reviewActionMigration, /request\.value ->> 'kind' is distinct from 'correction'/);
  assert.match(reporterUi, /This update request cannot be completed safely online/);
  assert.match(positionMigration, /or coalesce\(requested_field ->> 'kind', ''\) not in \('correction', 'reupload', 'other'\)/);
  assert.match(positionMigration, /if decision in \('rejected', 'needs_information'\)[\s\S]*?A clear applicant-facing note is required for this decision/);
  assert.match(resubmissionWrapperMigration, /requested_names := array\([\s\S]*?No field-specific updates were requested/);
  const migrationPatches = [...reviewActionMigration.matchAll(/\$original\$([\s\S]*?)\$original\$/g)]
    .map((match) => match[1]);
  assert.equal(migrationPatches.length, 4);
  assert.ok(positionMigration.includes(migrationPatches[0]));
  assert.ok(positionMigration.includes(migrationPatches[1]));
  assert.ok(positionMigration.includes(migrationPatches[2]));
  assert.ok(resubmissionWrapperMigration.includes(migrationPatches[3]));
  assert.match(reviewActionMigration, /if position\(replacement_marker in definition\) = 0 then/);
});

test("targeted resubmission keeps fields optional when the database permits blanks", () => {
  assert.match(reporterUi, /const optionalFields = new Set\(\[\s*"preferred_language", "experience_summary",\s*"availability", "coverage_localities"/);
  assert.match(reporterUi, /control\.required = !optionalFields\.has\(field\)/);
  assert.match(targetedResubmissionMigration, /'preferred_language' = any\(requested_names\)[\s\S]*?length\(coalesce\(private_details ->> 'preferred_language', ''\)\) > 80/);
  assert.match(targetedResubmissionMigration, /'coverage_localities' = any\(requested_names\)[\s\S]*?length\(trim\(private_details ->> 'coverage_localities'\)\) not between 2 and 1000/);
  assert.match(targetedResubmissionMigration, /'experience_summary' = any\(requested_names\)[\s\S]*?length\(coalesce\(private_details ->> 'experience_summary', ''\)\) > 2000/);
  assert.match(targetedResubmissionMigration, /'availability' = any\(requested_names\)[\s\S]*?length\(coalesce\(private_details ->> 'availability', ''\)\) > 120/);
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

test("review and display use reporter position as the only classification", () => {
  const reviewStart = adminDashboard.indexOf("async function openReporterReviewDialog");
  const reviewEnd = adminDashboard.indexOf(
    "\nasync function openApprovedReporterPositionDialog",
    reviewStart
  );
  const reviewDialog = adminDashboard.slice(reviewStart, reviewEnd);

  assert.match(designationMigration, /add column if not exists reporter_type_id bigint/);
  assert.match(reviewDialog, /"Reporter position"/);
  assert.match(reviewDialog, /reporter_position_id/);
  assert.match(server, /target_reporter_position: reporterPositionId/);
  assert.match(adminDashboard, /reporter_position: application\.reporter_position\?\.name/);
  assert.doesNotMatch(adminDashboard, /reporter_designation_id|reporter_designation:/);
  assert.match(adminDashboard, /"reporter_positions", "Reporter positions"/);
  assert.match(typeOnlyMigration, /drop column if exists reporter_designation_id/);
  assert.match(typeOnlyMigration, /drop table if exists public\.reporter_designations/);
  assert.match(typeOnlyMigration, /reporter_code_counters/);
  assert.match(typeOnlyMigration, /type_code is distinct from old\.type_code/);
  assert.match(positionMigration, /alter table public\.reporter_types rename to reporter_positions/);
  assert.match(positionMigration, /rename column reporter_type_id to reporter_position_id/);
  assert.match(positionMigration, /rename column type_code to position_code/);
  assert.match(positionMigration, /reporter_position_code_counters/);
  assert.doesNotMatch(positionMigration, /set scope_snapshot\s*=/i);
});

test("reporter application list does not expose the unused legacy location ID", () => {
  const reporterApplicationsConfig = server.match(
    /"reporter-applications":\s*\{[\s\S]*?select:\s*"([^"]+)"/
  );
  assert.ok(reporterApplicationsConfig);
  assert.doesNotMatch(reporterApplicationsConfig[1], /(?:^|,)location_id(?:,|$)/);
});

test("Reporter ID creation and reassignment preserve position-code behavior", () => {
  assert.match(positionMigration, /alter table public\.reporter_code_counters rename to reporter_position_code_counters/);
  assert.match(positionMigration, /state_row\.state_code \|\| rto\.rto_code \|\| '-' \|\| reporter_position\.position_code \|\| '-'\s*\|\|\s*lpad\(issued_number::text, 4, '0'\)/);
  assert.match(positionMigration, /pg_advisory_xact_lock\(pg_catalog\.hashtext\(new_code\)::bigint\)/);
  assert.match(positionMigration, /position_changed := application_row\.reporter_position_id is distinct from reporter_position\.id/);
  assert.match(positionMigration, /if current_code is null then/);
  assert.match(positionMigration, /Reporter position cannot be changed through location reassignment/);
  assert.match(positionMigration, /credential\.scope_snapshot->>'reporter_type_code'/);
});

test("approved reporter position is editable only before post-approval agreements or credentials", () => {
  assert.match(adminDashboard, /row\.status === "approved"[\s\S]*?Edit reporter position/);
  assert.match(adminDashboard, /Changing the reporter position generates a new Reporter ID/);
  assert.match(server, /chowk_admin_update_approved_reporter_position/);
  assert.match(typeOnlyMigration, /application_row\.status <> 'approved'/);
  assert.match(typeOnlyMigration, /application_row\.service_agreement_issue_id is not null/);
  assert.match(typeOnlyMigration, /staff_role_agreement_acceptances acceptance/);
  assert.match(typeOnlyMigration, /staff_credentials credential/);
  assert.match(typeOnlyMigration, /profile_row\.role <> 'subscriber'/);
  assert.match(typeOnlyMigration, /reporter_type_id = reporter_type\.id/);
  assert.match(typeOnlyMigration, /reporter_code_counters/);
  assert.match(typeOnlyMigration, /set reporter_code = new_code/);
  assert.match(typeOnlyMigration, /set effective_to = clock_timestamp\(\)/);
  assert.match(typeOnlyMigration, /type_changed := application_row\.reporter_type_id is distinct from reporter_type\.id\s+or assignment_row\.reporter_type_id is distinct from reporter_type\.id/);
  assert.match(typeOnlyMigration, /where id = assignment_row\.rto_office_id and is_active/);
  assert.doesNotMatch(typeOnlyMigration, /application_row\.agreement_accepted_at is not null/);
  assert.doesNotMatch(typeOnlyMigration, /application_row\.company_signed_at is not null/);
  assert.match(typeOnlyMigration, /Reporter type is locked after a service agreement or credential is issued/);
  assert.match(positionMigration, /Reporter position is locked after a service agreement or credential is issued/);
  assert.match(positionMigration, /application_row\.reporter_position_id is distinct from reporter_position\.id/);
  assert.match(positionMigration, /set reporter_code = new_code/);
});

test("new reporter agreement templates use position while old tokens remain readable", () => {
  assert.match(positionMigration, /position\('\{\{reporter\.position\}\}'/);
  assert.match(positionMigration, /if position\('\{\{reporter\.position\}\}' in agreement_row\.template_content\) = 0 then/);
  assert.match(positionMigration, /reporter\\\.\(city\|coverage_area\|designation\|district/);
  assert.match(positionMigration, /reporter\\\.\(city\|coverage_area\|designation\|district[^)]*\|position\|type/);
  assert.match(reporterAgreementTemplate, /Reporter position: \{\{reporter\.position\}\}/);
  assert.ok(reporterAgreement.reporterAgreementTemplateFields.includes("{{reporter.position}}"));
  assert.ok(!reporterAgreement.reporterAgreementTemplateFields.includes("{{reporter.type}}"));
  assert.ok(!reporterAgreement.reporterAgreementTemplateFields.includes("{{reporter.designation}}"));
  assert.ok(reporterAgreement.reporterServiceAgreementTemplateFields.includes("{{reporter.position}}"));
  assert.ok(!reporterAgreement.reporterServiceAgreementTemplateFields.includes("{{reporter.type}}"));
  assert.ok(!reporterAgreement.reporterServiceAgreementTemplateFields.includes("{{reporter.designation}}"));
  assert.deepEqual(reporterAgreement.unknownServiceTemplateTokens(
    "{{reporter.designation}} {{reporter.type}}"
  ), []);
  assert.match(server, /"reporter\.position": "Assigned after application review"/);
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

test("reporter credentials require the current agreement but not mobile OTP", () => {
  assert.match(onboardingIntegrityMigration, /job_agreement_accepted := public\.chowk_reporter_staff_role_agreement_is_accepted\(target_user\)/);
  assert.match(onboardingIntegrityMigration, /approved_application and not job_agreement_accepted/);
  assert.match(onboardingIntegrityMigration, /target_signer_name text/);
  assert.match(onboardingIntegrityMigration, /target_acceptance_statement text/);
  assert.match(server, /target_signer_name: body\.signer_name/);
  assert.match(server, /registration_policy_version: registrationPolicyVersion/);
  assert.match(server, /isCurrentReporterAgreementAcceptance\(acceptance, currentAgreement\)/);
  assert.match(server, /acceptance\.rendered_sha256 === renderedHash/);
  assert.match(server, /reporter_assignments\?select=user_id,rto:rto_offices/);
  assert.match(server, /can_issue_id_card: canIssueReporterCredential\s*&& hasReporterPhoto\s*&& hasAcceptedAuthorityLetter/);
  assert.match(optionalReporterOtpMigration, /chowk_reporter_staff_role_agreement_is_accepted\(target_user\)/);
  assert.doesNotMatch(optionalReporterOtpMigration, /chowk_reporter_mobile_is_verified\(target_user\)/);
  assert.doesNotMatch(server, /must verify the application mobile number by SMS OTP before credentials can be issued/);
  assert.match(reporterUi, /SMS OTP verification is optional/);
  assert.match(reporterUi, /reporter-workflow-completed/);
  assert.match(reporterUi, /reporter-workflow-current/);
  assert.match(reporterUi, /reporter-workflow-pending/);
  assert.doesNotMatch(server, /reporter_applications\?select=user_id,status,service_agreement_accepted_at/);
  assert.match(reporterUi, /This is an in-app acknowledgment recorded with your account, not a certified electronic signature/);
});

test("reporter mobile activation requires applicant SMS OTP rather than admin confirmation", () => {
  assert.match(mobileOtpMigration, /auth\.users auth_user/);
  assert.match(mobileOtpMigration, /auth_user\.phone_confirmed_at is not null/);
  assert.match(mobileOtpMigration, /chowk_reporter_mobile_otp_is_verified/);
  assert.match(mobileOtpMigration, /revoke all on function public\.chowk_admin_verify_reporter_mobile\(bigint\)/);
  assert.match(server, /\/auth\/v1\/user[\s\S]*method: "PUT"[\s\S]*body: \{ phone \}/);
  assert.match(server, /\/auth\/v1\/verify[\s\S]*type: "phone_change"[\s\S]*token: body\.code\.trim\(\)/);
  assert.match(server, /chowk_reporter_mobile_otp_is_verified/);
  assert.doesNotMatch(server, /chowk_admin_verify_reporter_mobile/);
  assert.doesNotMatch(adminDashboard, /Confirm mobile number/);
  assert.match(reporterUi, /autocomplete: "one-time-code"/);
  assert.match(reporterUi, /mobile_otp_verified/);
});

test("Reporter OTP does not require a previously registered account phone", () => {
  assert.match(reporterUi, /does not need to match a previously registered account phone/);
  assert.match(reporterUi, /does not need to match a previously registered account phone/);
  assert.doesNotMatch(reporterUi, /Registered phone/);
  assert.match(server, /does not need to match any previously registered account phone/);
});

test("Reporters can retrieve their own submitted documents and native roles get workspace access", () => {
  assert.match(server, /accessibleDocuments[\s\S]*?signedReporterApplicationDocumentUrl/);
  assert.match(reporterUi, /Your submitted documents/);
  assert.match(reporterUi, /View \/ download/);
  assert.match(server, /!hasNativeNewsroomRole[\s\S]*?userHasOrganizationCapability/);
  assert.match(reporterUi, /Open Reporter dashboard/);
});

test("failed private-file cleanup still has visible admin recovery", () => {
  assert.match(onboardingIntegrityMigration, /chowk_admin_verify_reporter_mobile/);
  assert.match(onboardingIntegrityMigration, /new\.mobile_number is distinct from old\.mobile_number/);
  assert.match(onboardingIntegrityMigration, /chowk_queue_reporter_document_cleanup/);
  assert.match(onboardingIntegrityMigration, /A document still attached to an application cannot be queued for deletion/);
  assert.match(onboardingIntegrityMigration, /chowk_admin_record_reporter_document_cleanup_attempt/);
  assert.match(server, /chowk_queue_reporter_document_cleanup/);
  assert.match(server, /chowk_admin_record_reporter_document_cleanup_attempt/);
  assert.match(adminDashboard, /Private document cleanup queue/);
  assert.match(adminDashboard, /Retry deletion/);
  assert.match(reporterUi, /cleanup\.cleanup_queued/);
  assert.match(reporterUi, /if \(applicationSubmitted\) \{\s*showMessage\(/);
  assert.doesNotMatch(reporterUi, /console\.error\("Could not remove a replaced reporter document"/);
  assert.doesNotMatch(reporterUi, /console\.error\("Could not remove an unsubmitted reporter document"/);
});
