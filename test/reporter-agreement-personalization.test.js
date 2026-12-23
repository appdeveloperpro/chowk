const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const adminDashboard = read("public/admin-dashboard.js");
const server = read("src/server.js");
const migration = read("supabase/migrations/0114_reporter_job_agreement_personalization.sql");
const reporterJobAgreementTemplate = read("src/reporter-job-agreement-template.txt");
const organizationMigration = read("supabase/migrations/0121_reporter_agreement_organization_details.sql");
const workflowTestingMigration = read("supabase/migrations/0116_reporter_agreement_workflow_testing.sql");
const agreementManagementMigration = read("supabase/migrations/0117_superadmin_manage_published_staff_agreements.sql");
const reporterWorkflowMigration = read("supabase/migrations/0118_reporter_agreement_delivery_and_access.sql");
const reporterOtpOptionalMigration = read("supabase/migrations/0128_reporter_otp_optional_for_credentials.sql");
const reporterDashboard = read("public/reporter.js");
const reporterCss = read("public/reporter.css");
const adminCss = read("public/admin.css");

test("reporter experience displays numeric values without rendering object objects", () => {
  const definition = adminDashboard.match(
    /function formatExperienceYears\(value, fallback = "—"\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(definition, "experience formatter should exist");
  const formatExperienceYears = new Function(`${definition}; return formatExperienceYears;`)();

  assert.equal(formatExperienceYears(1), "1 year");
  assert.equal(formatExperienceYears("2.5"), "2.5 years");
  assert.equal(formatExperienceYears({ years: 3 }), "3 years");
  assert.equal(formatExperienceYears({ value: "0.5" }), "0.5 years");
  assert.equal(formatExperienceYears({ unexpected: true }), "—");
  assert.equal(formatExperienceYears(null, "Not provided"), "Not provided");
});

test("reporter job agreement drafts reuse saved wording when no version is published", () => {
  assert.match(
    adminDashboard,
    /published \|\| versions\.find\(\(version\) => version\.status === "draft"\) \|\| versions\[0\]/
  );
  assert.match(adminDashboard, /Starting from saved \$\{templateSource\.status\} version/);
  assert.match(server, /default_template_content: role === "reporter"\s*\?\s*reporterJobAgreementDefaultTemplate/);
  assert.match(adminDashboard, /agreement\.default_template_content \|\| ""/);
  assert.match(adminDashboard, /content\.value = templateSource\?\.template_content \|\| defaultTemplate/);
  assert.match(adminDashboard, /Create draft from updated Reporter template/);
  assert.doesNotMatch(adminDashboard, /Loaded the complete wording from the supplied Reporter Engagement Agreement PDF as a draft/);
});

test("Reporter job agreement starter uses personalized identity and complete default wording", () => {
  assert.match(reporterJobAgreementTemplate, /REPORTER ENGAGEMENT AGREEMENT/);
  assert.match(reporterJobAgreementTemplate, /{{company\.legal_name}}/);
  assert.match(reporterJobAgreementTemplate, /{{company\.registered_address}}/);
  assert.match(reporterJobAgreementTemplate, /{{company\.identity_status}}/);
  assert.match(reporterJobAgreementTemplate, /\{\{staff\.full_name\}\}/);
  assert.match(reporterJobAgreementTemplate, /\{\{staff\.email\}\}/);
  assert.match(reporterJobAgreementTemplate, /\{\{staff\.phone\}\}/);
  assert.match(reporterJobAgreementTemplate, /\{\{staff\.address\}\}/);
  assert.match(reporterJobAgreementTemplate, /\{\{staff\.date_of_birth\}\}/);
  assert.doesNotMatch(reporterJobAgreementTemplate, /\[[^\]]+\]/);
  assert.doesNotMatch(reporterJobAgreementTemplate, /\{\{terms\./);
  assert.match(workflowTestingMigration, /chowk_render_staff_role_agreement/);
  assert.match(organizationMigration, /language plpgsql\s+stable/);
  assert.match(organizationMigration, /public\.reporter_organization_profile/);
  assert.match(organizationMigration, /company\.identity_status/);
  assert.match(organizationMigration, /Publisher legal identity pending verification/);
});

test("Reporter agreement version labels normalize spaces to hyphens", () => {
  const normalizerSource = server.match(
    /function normalizeAgreementVersionLabel\(value\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(normalizerSource, "agreement version label normalizer should exist");
  const normalizeAgreementVersionLabel = new Function(
    `${normalizerSource}; return normalizeAgreementVersionLabel;`
  )();
  assert.equal(
    normalizeAgreementVersionLabel("Reporter Engagement Agreement 1.0"),
    "Reporter-Engagement-Agreement-1.0"
  );
  assert.match(server, /const version = normalizeAgreementVersionLabel\(body\.version\)/);
});

test("admin credential readiness validates the stored personalized acceptance copy", () => {
  const verifierSource = server.match(
    /function isCurrentReporterAgreementAcceptance\(acceptance, agreement\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(verifierSource, "current agreement acceptance verifier should exist");
  const isCurrentReporterAgreementAcceptance = new Function(
    "createHash",
    `${verifierSource}; return isCurrentReporterAgreementAcceptance;`
  )(createHash);
  const agreement = { id: "version-1", sha256: "agreement-hash" };
  const renderedContent = "Reporter: Example Person\nAddress: 42 Private Road";
  const acceptance = {
    role: "reporter",
    agreement_version_id: agreement.id,
    agreement_sha256: agreement.sha256,
    rendered_content: renderedContent,
    rendered_sha256: createHash("sha256").update(renderedContent, "utf8").digest("hex")
  };

  assert.equal(isCurrentReporterAgreementAcceptance(acceptance, agreement), true);
  assert.equal(isCurrentReporterAgreementAcceptance({
    ...acceptance,
    rendered_sha256: "invalid-hash"
  }, agreement), false);
  assert.equal(isCurrentReporterAgreementAcceptance(acceptance, {
    ...agreement,
    id: "a-different-version"
  }), false);
  assert.match(server, /reporter_profiles\?select=user_id,reporter_code/);
  assert.match(server, /reporter_assignments\?select=user_id,rto:rto_offices/);
  assert.match(server, /can_issue_id_card: canIssueReporterCredential\s*&& hasReporterPhoto\s*&& hasAcceptedAuthorityLetter/);
  assert.match(server, /can_receive_authority_letter: canIssueReporterCredential/);
});

test("agreement edits suggest a unique version and preserve published acceptance history", () => {
  const versionSource = adminDashboard.match(
    /function nextRoleAgreementVersionLabel\(versions\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(versionSource, "agreement version label helper should exist");
  const nextRoleAgreementVersionLabel = new Function(
    `${versionSource}; return nextRoleAgreementVersionLabel;`
  )();
  assert.equal(nextRoleAgreementVersionLabel([]), "v1.0");
  assert.equal(nextRoleAgreementVersionLabel([{ version: "v1.0" }]), "v1.0-rev2");
  assert.equal(nextRoleAgreementVersionLabel([
    { version: "v1.0-rev2" },
    { version: "v1.0" }
  ]), "v1.0-rev3");
  assert.match(adminDashboard, /Published versions are immutable: use “Edit as new version,” save the draft, preview it, then publish/);
});

test("application reviewer access instructions have readable spacing", () => {
  assert.match(adminDashboard, /admin-panel admin-reviewer-access-panel/);
  assert.match(adminCss, /\.admin-reviewer-access-panel \{\s*display: grid;\s*gap: 16px;\s*padding: 22px;/);
  assert.match(adminCss, /\.admin-reviewer-access-panel > \.admin-workflow-scope-note \{\s*padding: 14px 16px;\s*font-size: var\(--ui-font-body\);\s*line-height: 1\.75;/);
});

test("published agreement changes use new versions and preserve accepted wording on deletion", () => {
  assert.match(adminDashboard, /published \? "Edit as new version" : "Create wording draft"/);
  assert.match(adminDashboard, /published \|\| versions\.find\(\(version\) => version\.status === "draft"\)/);
  assert.match(adminDashboard, /If a reporter has accepted it, the version will be archived instead/);
  assert.match(server, /identity\.role !== "super_admin"[\s\S]*?Only a super admin can delete published agreement wording/);
  assert.match(server, /chowk_superadmin_delete_or_archive_staff_role_agreement/);
  assert.match(agreementManagementMigration, /where id = target_version and role = target_role and status = 'published'[\s\S]*?for update/);
  assert.match(agreementManagementMigration, /where agreement_version_id = agreement\.id/);
  assert.match(agreementManagementMigration, /set status = 'archived'[\s\S]*?return 'archived'/);
  assert.match(agreementManagementMigration, /delete from public\.staff_role_agreement_versions[\s\S]*?return 'deleted'/);
});

test("Reporter job agreement starter renders reporter identity fields dynamically", () => {
  const rendererSource = server.match(
    /function staffAgreementValues\(profile, onboarding, organization = \{\}\) \{[\s\S]*?\n\}\n\nfunction renderStaffAgreement\(template, terms, profile, onboarding, organization = \{\}\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(rendererSource, "staff agreement renderer should exist");
  const renderStaffAgreement = new Function("Object", `${rendererSource}; return renderStaffAgreement;`)(Object);
  const termKeys = [...new Set(
    [...reporterJobAgreementTemplate.matchAll(/\{\{terms\.([a-z][a-z0-9_]{0,49})\}\}/g)]
      .map((match) => match[1])
  )];
  const terms = Object.fromEntries(termKeys.map((key) => [key, `Sample ${key}`]));
  const resolved = renderStaffAgreement(
    reporterJobAgreementTemplate,
    terms,
    {
      full_name: "Sample Reporter",
      email: "reporter@example.invalid",
      phone: "+15555550123"
    },
    {
      permanent_address_line1: "42 Test Street",
      permanent_address_city: "Sample City",
      permanent_address_district: "Sample District",
      permanent_address_state: "Sample State",
      permanent_address_postal_code: "000000",
      date_of_birth: "1990-01-01T00:00:00.000Z"
    },
    {
      is_verified: true,
      legal_name: "Example Media Private Limited",
      trade_name: "Example Media",
      entity_type: "Private limited company",
      registered_address: "10 News Road, Sample City",
      registration_number: "U12345UP2024PTC000001",
      official_email: "legal@example.invalid",
      official_phone: "+911234567890",
      website_url: "https://example.invalid"
    }
  );
  assert.match(resolved, /Sample Reporter/);
  assert.match(resolved, /reporter@example\.invalid/);
  assert.match(resolved, /\+15555550123/);
  assert.match(resolved, /42 Test Street, Sample City, Sample District, Sample State, 000000/);
  assert.match(resolved, /Example Media Private Limited/);
  assert.match(resolved, /10 News Road, Sample City/);
  assert.match(resolved, /1990-01-01/);
  assert.doesNotMatch(resolved, /1990-01-01T/);
  assert.match(resolved, /Verified organization profile/);
  assert.doesNotMatch(resolved, /\{\{(?:staff|company|terms)\./);
  assert.doesNotMatch(resolved, /\[[^\]]+\]/);
});

test("Reporter agreement explicitly marks unverified organization identity", () => {
  const rendererSource = server.match(
    /function staffAgreementValues\(profile, onboarding, organization = \{\}\) \{[\s\S]*?\n\}\n\nfunction renderStaffAgreement\(template, terms, profile, onboarding, organization = \{\}\) \{[\s\S]*?\n\}/
  )?.[0];
  const renderStaffAgreement = new Function("Object", `${rendererSource}; return renderStaffAgreement;`)(Object);
  const resolved = renderStaffAgreement(
    "{{company.legal_name}} · {{company.trade_name}} · {{company.identity_status}}",
    {},
    {},
    {},
    { is_verified: false, legal_name: "DEMO ONLY - Replace this" }
  );
  assert.equal(
    resolved,
    "Publisher legal identity pending verification · Chowk News (platform brand) · Organization legal details pending admin verification"
  );
  assert.match(server, /organization_identity_verified: organizationResult\.payload\?\.\[0\]\?\.is_verified === true/);
  assert.match(reporterDashboard, /publisher's legal identity is awaiting administrator verification/i);
});

test("Reporter agreement copy wraps long content and stays inside a bounded panel", () => {
  assert.match(
    reporterCss,
    /\.reporter-onboarding-step \.staff-agreement-copy \{[\s\S]*?max-width: 100%;[\s\S]*?max-height: min\(65vh, 680px\);[\s\S]*?overflow: auto;[\s\S]*?white-space: pre-wrap;[\s\S]*?overflow-wrap: anywhere;/
  );
});

test("Reporter agreement display reflows legacy hard wraps but keeps clause and paragraph breaks", () => {
  const formatterSource = reporterDashboard.match(
    /function formatReporterAgreementForDisplay\(content\) \{[\s\S]*?\n\}/
  )?.[0];
  assert.ok(formatterSource, "Reporter agreement display formatter should exist");
  const formatReporterAgreementForDisplay = new Function(
    `${formatterSource}; return formatReporterAgreementForDisplay;`
  )();
  assert.equal(
    formatReporterAgreementForDisplay(
      "REPORTER AGREEMENT\n\nThis sentence was wrapped at a fixed width\nand should flow across the card.\n\n1. Definitions\nA clause also has a fixed wrap\nthat should flow naturally.\n2. Scope"
    ),
    "REPORTER AGREEMENT\n\nThis sentence was wrapped at a fixed width and should flow across the card.\n\n1. Definitions\nA clause also has a fixed wrap that should flow naturally.\n2. Scope"
  );
  assert.match(reporterDashboard, /formatReporterAgreementForDisplay\(agreement\.resolved_content\)/);
});

test("people's agreements lists approved reporters waiting on the published job agreement", () => {
  assert.match(server, /reporter_applications\?select=id,user_id,status,created_at&status=in\.\(approved,active\)/);
  assert.match(server, /publishedReporterJobAgreement/);
  assert.match(server, /reporter-job-agreement-pending-\$\{application\.id\}/);
  assert.match(server, /status: "Awaiting acceptance"/);
  assert.match(adminDashboard, /including reporters awaiting the current published wording/);
});

test("people's agreements keeps Reporter dispatch state in scope for accepted records", () => {
  const recordsSetup = server.match(
    /const currentReporterAcceptanceIds = new Set\(\);\s*([\s\S]*?)if \(requestedRole === "all" \|\| requestedRole === "reporter"\)/
  )?.[1];
  assert.match(recordsSetup || "", /const reporterAssignmentsByUserVersion = new Map\(\)/);
  assert.match(server, /reporterAssignmentsByUserVersion\.get\(\s*`\$\{acceptance\.user_id\}:\$\{acceptance\.agreement_version_id\}`/);
});

test("reporter agreement rendering and acceptance use the applicant's submitted details", () => {
  assert.match(server, /reporter_application_private_details\?select=mobile_number,date_of_birth,permanent_address_line1/);
  assert.match(server, /\.\.\.reporterDetails,\s*requested_role: "reporter"/);
  assert.match(migration, /select details\.\* into reporter_details/);
  assert.match(migration, /reporter_details\.permanent_address_line1[\s\S]*?reporter_details\.date_of_birth::text/);
  assert.match(migration, /target_rendered_content is distinct from resolved_copy/);
});

test("current Reporter agreement is assigned, notified, and accepted per reporter", () => {
  assert.match(reporterWorkflowMigration, /create table if not exists public\.reporter_job_agreement_assignments/);
  assert.match(reporterWorkflowMigration, /user_notifications\(user_id, title, message, action, event_key\)/);
  assert.match(reporterWorkflowMigration, /format\('reporter-job-agreement-assignment:%s', assignment_id_value\)/);
  assert.match(reporterWorkflowMigration, /reporter_agreement_accepted/);
  assert.match(reporterWorkflowMigration, /chowk_admin_send_reporter_job_agreement_reminder/);
  assert.match(server, /reporter_job_agreement_assignments\?select=id,application_id,user_id,agreement_version_id/);
  assert.match(server, /chowk_admin_send_reporter_job_agreement_reminder/);
  assert.match(server, /assignment_id: assignment\.id/);
  assert.match(adminDashboard, /Assign & send/);
  assert.match(adminDashboard, /Send reminder/);
  assert.match(adminDashboard, /Accepted by/);
  assert.match(adminDashboard, /"role-agreements", "reporter-credentials"/);
  assert.match(reporterDashboard, /I have reviewed and accept this Reporter job agreement/);
  assert.doesNotMatch(reporterDashboard, /sign this Reporter job agreement/i);
  assert.match(server, /currentReporterAcceptanceIds\.has\(acceptance\.id\)/);
  assert.match(reporterWorkflowMigration, /not public\.chowk_reporter_staff_role_agreement_is_accepted\(application\.user_id\)/);
});

test("Reporter newsroom access requires current agreement and a valid acknowledged letter, not OTP", () => {
  const accessCheck = reporterOtpOptionalMigration.match(
    /create or replace function public\.chowk_user_has_active_reporter_assignment[\s\S]*?\n\$\$;/
  )?.[0];
  assert.ok(accessCheck, "Reporter access helper should be replaced");
  assert.match(accessCheck, /chowk_reporter_staff_role_agreement_is_accepted/);
  assert.doesNotMatch(accessCheck, /chowk_reporter_mobile_is_verified/);
  assert.match(accessCheck, /authority\.acknowledged_at is not null/);
  assert.match(accessCheck, /authority\.valid_from <= current_date/);
  assert.match(accessCheck, /authority\.valid_until >= current_date/);
  assert.match(reporterDashboard, /reporterData\.active_reporter_access === true/);
  assert.match(reporterDashboard, /credential\.acknowledged_at/);
  assert.match(reporterDashboard, /\["approved", "active"\]\.includes\(application\.status\) \? "current"/);
  assert.match(server, /rpc\/chowk_user_has_active_reporter_access/);
  assert.match(reporterDashboard, /SMS OTP verification is optional/);
});

test("credential printing uses stored identity and organization snapshots", () => {
  assert.match(reporterWorkflowMigration, /add column if not exists details_snapshot jsonb/);
  assert.match(reporterWorkflowMigration, /add column if not exists organization_snapshot jsonb/);
  assert.match(reporterWorkflowMigration, /create trigger chowk_snapshot_staff_credential_details/);
  assert.match(reporterWorkflowMigration, /agreement_version_id uuid not null references public\.staff_role_agreement_versions\(id\) on delete cascade/);
  assert.match(server, /member_since_snapshot,details_snapshot,organization_snapshot&id=eq\.\$\{credentialPrintRoute/);
  assert.match(server, /member_since_snapshot,details_snapshot,organization_snapshot&id=eq\.\$\{encodeURIComponent\(reporterPrint/);
});
