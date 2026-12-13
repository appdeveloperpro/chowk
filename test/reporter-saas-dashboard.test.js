const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const migration = read("../supabase/migrations/0126_reporter_saas_dashboard.sql");
const server = read("../src/server.js");
const html = read("../public/reporter-dashboard.html");
const css = read("../public/reporter-dashboard.css");
const dashboard = read("../public/reporter-dashboard.js");
const reporter = read("../public/reporter.js");
const prisma = read("../prisma/schema.prisma");

test("Reporter SaaS dashboard has a complete route and modern navigation", () => {
  assert.match(server, /\/reporter\/dashboard/);
  assert.match(server, /reporter-dashboard\.html/);
  assert.match(html, /data-page="overview"/);
  assert.match(html, /data-page="assignments"/);
  assert.match(html, /data-page="analytics"/);
  assert.match(html, /data-page="documents"/);
  assert.match(html, /data-page="finance"/);
  assert.match(html, /data-page="training"/);
  assert.match(html, /data-page="support"/);
  assert.match(html, /data-page="safety"/);
  assert.match(css, /@media \(max-width: 720px\)/);
  assert.match(reporter, /Open Reporter dashboard/);
});

test("Reporter SaaS migration defines operational models and secure RPCs", () => {
  [
    "reporter_profile_preferences",
    "reporter_pitches",
    "reporter_field_notes",
    "reporter_tasks",
    "reporter_calendar_events",
    "reporter_availability",
    "reporter_leave_requests",
    "reporter_expenses",
    "reporter_payouts",
    "reporter_training",
    "reporter_support_tickets",
    "reporter_safety_checkins",
    "reporter_activity_events"
  ].forEach((table) => assert.match(migration, new RegExp(`create table if not exists public\\.${table}`)));
  assert.match(migration, /chowk_reporter_dashboard_summary/);
  assert.match(migration, /chowk_reporter_save_profile_preferences/);
  assert.match(migration, /chowk_reporter_create_pitch/);
  assert.match(migration, /chowk_reporter_save_availability/);
  assert.match(migration, /chowk_reporter_create_calendar_event/);
  assert.match(migration, /chowk_reporter_create_leave/);
  assert.match(migration, /chowk_reporter_create_expense/);
  assert.match(migration, /chowk_reporter_complete_training/);
  assert.match(migration, /chowk_reporter_create_support_ticket/);
  assert.match(migration, /chowk_reporter_safety_checkin/);
  assert.match(migration, /create or replace function public\.chowk_reporter_require_access/);
  assert.equal((migration.match(/perform public\.chowk_reporter_require_access\(\);/g) || []).length, 10);
});

test("Reporter SaaS APIs cover dashboard, profile, pitches, availability, finance and safety", () => {
  assert.match(server, /\/api\/reporter\/dashboard"/);
  assert.match(server, /\/api\/reporter\/dashboard\/profile/);
  assert.match(server, /\/api\/reporter\/dashboard\/pitches/);
  assert.match(server, /\/api\/reporter\/dashboard\/availability/);
  assert.match(server, /\/api\/reporter\/dashboard\/calendar/);
  assert.match(server, /\/api\/reporter\/dashboard\/leave/);
  assert.match(server, /\/api\/reporter\/dashboard\/expenses/);
  assert.match(server, /\/api\/reporter\/dashboard\/training/);
  assert.match(server, /\/api\/reporter\/dashboard\/support/);
  assert.match(server, /\/api\/reporter\/dashboard\/safety/);
  assert.match(server, /const isReporterDashboardApi = \/\^\\\/api\\\/reporter\\\/dashboard/);
  assert.match(server, /userHasActiveReporterAccess\(session\.token, session\.identity\.id\)/);
  assert.match(server, /Cross-origin request rejected\./);
  assert.match(dashboard, /renderOverview/);
  assert.match(dashboard, /renderAssignments/);
  assert.match(dashboard, /renderPitches/);
  assert.match(dashboard, /renderCalendar/);
  assert.match(dashboard, /renderAnalytics/);
  assert.match(dashboard, /renderDocuments/);
  assert.match(dashboard, /renderFinance/);
  assert.match(dashboard, /renderTraining/);
  assert.match(dashboard, /renderSupport/);
  assert.match(dashboard, /renderSafety/);
  assert.match(dashboard, /renderProfile/);
  assert.match(dashboard, /workspaceArticlesError = articlesResult\.error/);
  assert.match(dashboard, /Story data unavailable/);
});

test("Prisma exposes Reporter SaaS operational models", () => {
  [
    "reporter_profile_preferences",
    "reporter_pitches",
    "reporter_tasks",
    "reporter_calendar_events",
    "reporter_availability",
    "reporter_leave_requests",
    "reporter_expenses",
    "reporter_payouts",
    "reporter_training",
    "reporter_support_tickets",
    "reporter_safety_checkins"
  ].forEach((model) => assert.match(prisma, new RegExp(`model ${model} \\{`)));
});
