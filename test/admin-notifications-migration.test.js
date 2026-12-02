const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { notificationChannel } = require("../src/admin-notification-hub");

const migration = fs.readFileSync(
  path.join(__dirname, "..", "supabase", "migrations", "0109_admin_notifications.sql"),
  "utf8"
);

test("admin notifications are durable, deduplicated, and recipient-private", () => {
  assert.match(migration, /create table if not exists public\.admin_notifications/i);
  assert.match(migration, /unique \(recipient_id, event_key\)/i);
  assert.match(migration, /recipient_id = \(select auth\.uid\(\)\)/i);
  assert.match(
    migration,
    /grant update \(read_at\) on public\.admin_notifications to authenticated/i
  );
});

test("reporter application notifications keep reviewer location scopes", () => {
  assert.match(migration, /reporter_application_review_scopes/i);
  assert.match(migration, /scope\.is_active/i);
  assert.match(migration, /scope\.location_id = any\(target_location_path\)/i);
});

test("custom newsroom moderators can read and moderate the comments they are alerted about", () => {
  assert.match(migration, /chowk_org_user_has_capability\('newsroom\.comments\.moderate'\)/i);
  assert.match(migration, /Users see own comments and authorized moderators/i);
});

test("actionable workflow producers and realtime channel stay wired", () => {
  [
    "reporter_applications",
    "staff_onboarding",
    "article_workflow_events",
    "opinion_submissions",
    "comments",
    "article_reports"
  ].forEach((table) => {
    assert.match(migration, new RegExp(`on public\\.${table}\\b`, "i"));
  });
  assert.ok(migration.includes(`'${notificationChannel}'`));
  assert.match(migration, /pg_notify\(/i);
  assert.match(migration, /chowk_admin_notification_inbox/i);
  assert.match(migration, /chowk_mark_admin_notification_read/i);
});
