const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const server = read("../src/server.js");
const authUi = read("../public/auth.js");
const reporterUi = read("../public/reporter.js");
const emailTemplate = read("../supabase/templates/confirm-signup.html");
const readme = read("../README.md");

test("signup confirmation redirects use the configured public origin", () => {
  assert.match(server, /function publicAppOrigin\(request\)/);
  assert.match(server, /Set PUBLIC_APP_URL to the canonical HTTPS site origin/);
  assert.match(server, /new URL\("\/auth\?mode=login&confirmed=1", publicAppOrigin\(request\)\)/);
  assert.match(server, /url\.protocol !== "https:"/);
});

test("confirmed signup tokens are verified, stored in cookies, and sent to the reporter desk", () => {
  assert.match(server, /requestUrl\.pathname === "\/api\/auth\/confirm-email" && request\.method === "POST"/);
  assert.match(server, /getIdentity\(body\.access_token, \{ requireConfirmedEmail: true \}\)/);
  assert.match(server, /setSessionCookies\(response, userCookie, body\.access_token, body\.refresh_token\)/);
  assert.match(authUi, /window\.history\.replaceState\(null, "", `\$\{window\.location\.pathname\}\$\{window\.location\.search\}`\)/);
  assert.match(authUi, /params\.toString\(\)\}\$\{window\.location\.hash\}/);
  assert.match(authUi, /window\.location\.replace\("\/reporter\?confirmed=1"\)/);
  assert.match(reporterUi, /Your email is confirmed and your account is ready/);
});

test("Supabase confirmation template uses the confirmation URL and documents required dashboard setup", () => {
  assert.match(emailTemplate, /href="\{\{ \.ConfirmationURL \}\}"/);
  assert.match(emailTemplate, /Your account remains a subscriber until your application and onboarding are approved/);
  assert.match(readme, /PUBLIC_APP_URL[\s\S]{0,120}https:\/\/chowknews\.com/);
  assert.match(readme, /Authentication.*URL Configuration/);
  assert.match(readme, /Email[\s\S]{0,80}Templates[\s\S]{0,40}Confirm signup/);
});
