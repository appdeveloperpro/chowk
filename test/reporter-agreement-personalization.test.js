const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const adminDashboard = read("public/admin-dashboard.js");
const server = read("src/server.js");
const migration = read("supabase/migrations/0113_reporter_job_agreement_personalization.sql");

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
  assert.match(adminDashboard, /No saved wording exists for this role yet/);
});

test("people's agreements lists approved reporters waiting on the published job agreement", () => {
  assert.match(server, /reporter_applications\?select=id,user_id,status&status=eq\.approved/);
  assert.match(server, /publishedReporterJobAgreement/);
  assert.match(server, /reporter-job-agreement-pending-\$\{application\.id\}/);
  assert.match(server, /status: "Awaiting acceptance"/);
  assert.match(adminDashboard, /including reporters awaiting the current published wording/);
});

test("reporter agreement rendering and acceptance use the applicant's submitted details", () => {
  assert.match(server, /reporter_application_private_details\?select=mobile_number,date_of_birth,permanent_address_line1/);
  assert.match(server, /\.\.\.reporterDetails,\s*requested_role: "reporter"/);
  assert.match(migration, /select details\.\* into reporter_details/);
  assert.match(migration, /reporter_details\.permanent_address_line1[\s\S]*?reporter_details\.date_of_birth::text/);
  assert.match(migration, /target_rendered_content is distinct from resolved_copy/);
});
