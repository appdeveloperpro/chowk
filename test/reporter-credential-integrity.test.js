const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const migration = read("../supabase/migrations/0119_reporter_credential_integrity.sql");
const server = read("../src/server.js");
const reporter = read("../public/reporter.js");
const admin = read("../public/admin-dashboard.js");

test("SMS OTP sending is agreement-first and rate-limited persistently", () => {
  assert.match(migration, /chowk_reporter_reserve_mobile_otp_send/);
  assert.match(migration, /chowk_reporter_staff_role_agreement_is_accepted\(actor\)/);
  assert.match(migration, /last_request > now\(\) - interval '60 seconds'/);
  assert.match(migration, /reporter_mobile_otp_send_limits/);
  assert.match(server, /chowk_reporter_reserve_mobile_otp_send/);
  assert.match(reporter, /Accept the current Reporter job agreement before requesting an SMS verification code/);
  assert.match(reporter, /pattern: "\[0-9\]\{6\}"/);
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

test("public credential status follows current reporter access and does not expose emergency details", () => {
  assert.match(migration, /chowk_user_has_active_reporter_assignment/);
  assert.match(migration, /chowk_reporter_mobile_is_verified/);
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
