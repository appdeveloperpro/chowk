const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const html = read("../public/workspace.html");
const styles = read("../public/workspace.css");
const workspace = read("../public/workspace.js");
const server = read("../src/server.js");
const reporterMediaMigration = read("../supabase/migrations/0127_reporter_owned_newsroom_media.sql");
const reporterCoverageMigration = read("../supabase/migrations/0131_reporter_rto_workspace_coverage.sql");
const workspaceListStart = server.indexOf('if (requestUrl.pathname === "/api/workspace/articles" && request.method === "GET")');
const workspaceCreateStart = server.indexOf('if (request.method === "POST" && requestUrl.pathname === "/api/workspace/articles")', workspaceListStart);
const workspaceListRoute = server.slice(workspaceListStart, workspaceCreateStart);
const workspacePageRouteStart = server.indexOf('if (pathname === "/workspace")');
const workspacePageRoute = server.slice(workspacePageRouteStart);

test("Reporter workspace review metrics cover the complete review lifecycle", () => {
  assert.match(server, /\["in_review", "in\.\(submitted,moderator_review,editor_review\)"\]/);
  assert.match(workspaceListRoute, /Promise\.allSettled\(reporterMetricRequests/);
  assert.doesNotMatch(workspaceListRoute, /\.\.\.reporterMetricRequests\.map/);
  assert.match(workspace, /\["In review", counts\.in_review\]/);
  assert.match(workspace, /Number\.isSafeInteger\(value\) \? String\(value\) : "—"/);
});

test("Reporter workspace story queues paginate and defer full story details", () => {
  assert.match(html, /id="workspace-pagination"/);
  assert.match(workspace, /const workspacePageSize = 50/);
  assert.match(workspace, /page_offset/);
  assert.match(workspaceListRoute, /limit: String\(storyId === null \? pageLimit : 1\),\s*offset: String\(storyId === null \? pageOffset : 0\)/);
  assert.match(workspaceListRoute, /prefer: "count=exact"/);
  assert.match(workspaceListRoute, /content\.ilike\.\*\$\{searchTerm\}\*/);
  assert.match(workspaceListRoute, /status_filter: statusFilter/);
  assert.doesNotMatch(workspaceListRoute, /select: "[^"]*,content,/);
  assert.match(server, /articleMatch && request\.method === "GET"/);
  assert.match(html, /Search story titles, summaries, and content/);
});

test("Reporter story list accepts an omitted optional search parameter", () => {
  assert.match(workspaceListRoute, /String\(storyId === null \? requestUrl\.searchParams\.get\("q"\) \|\| "" : ""\)/);
});

test("Reporter workspace prevents accidental draft loss and uses in-app workflow dialogs", () => {
  assert.match(workspace, /storyHasUnsavedChanges/);
  assert.match(workspace, /Discard unsaved story changes\?/);
  assert.match(workspace, /workflowDialog\.showModal\(\)/);
  assert.doesNotMatch(workspace, /window\.prompt/);
  assert.match(workspace, /article \? "Save changes" : "Save draft"/);
});

test("Reporter workspace improves navigation, private notes, and recovery states", () => {
  assert.match(html, /id="workspace-reporter-hub"/);
  assert.match(html, /id="workspace-reporter-hub-mobile"/);
  assert.match(styles, /workspace-reporter-hub-mobile:not\(\[hidden\]\)/);
  assert.match(workspace, /window\.addEventListener\("hashchange", syncWorkspaceNavigation\)/);
  assert.match(workspace, /makeElement\("details", "workspace-history"\)/);
  assert.match(workspace, /renderWorkspaceLoadError/);
  assert.match(workspace, /Try again/);
  assert.match(html, /aria-current="page"/);
  assert.match(styles, /workspace-pagination/);
  assert.match(styles, /@media \(max-width: 600px\)/);
});

test("Reporter story workspace is integrated into the single dashboard shell", () => {
  assert.match(workspace, /embeddedReporterDashboard = new URLSearchParams\(window\.location\.search\)\.get\("embedded"\) === "reporter"/);
  assert.match(workspace, /REPORTER DASHBOARD · STORIES/);
  assert.match(styles, /\.workspace-embedded \.workspace-sidebar/);
  assert.match(workspacePageRoute, /workspaceRole === "reporter" && requestUrl\.searchParams\.get\("embedded"\) !== "reporter"/);
  assert.match(workspacePageRoute, /Location: destination/);
  assert.match(workspacePageRoute, /serveStatic\(response, "\/workspace\.html"\)/);
});

test("Reporter-owned media can be uploaded and reused without media-management privileges", () => {
  assert.match(server, /canUploadMedia: role === "reporter"/);
  assert.match(workspace, /canUploadWorkspaceMedia = Boolean\(workspaceData\.canUploadMedia\)/);
  assert.match(workspace, /!canManageWorkspaceMedia && !canUploadWorkspaceMedia/);
  assert.match(reporterMediaMigration, /Reporters read own uploaded newsroom assets/);
  assert.match(reporterMediaMigration, /Reporters add own newsroom assets/);
  assert.doesNotMatch(reporterMediaMigration, /public\.chow_has_any_role/);
  assert.match(reporterMediaMigration, /public\.chowk_has_any_role/);
  assert.match(reporterMediaMigration, /asset\.created_by = \(select auth\.uid\(\)\)/);
  assert.match(workspace, /if \(canManageWorkspaceMedia\) \{/);
});

test("Reporter submission prompts for a missing active category before workflow transition", () => {
  assert.match(workspace, /action === "submit" && !workspaceData\.categories\?\.some/);
  assert.match(workspace, /openStoryDialog\(article, \{ requireCategory: true \}\)/);
  assert.match(workspace, /storyForm\.elements\.category_id\.required = Boolean\(options\.requireCategory\)/);
  assert.match(html, /id="category-required-help"/);
});

test("Story creation is blocked until an eligible reporting location is assigned", () => {
  assert.match(workspace, /const needsCoverage = \["reporter", "editor"\]\.includes\(workspaceRole\)/);
  assert.match(workspace, /createButton\.disabled = needsCoverage/);
  assert.match(html, /id="workspace-create-help"/);
  assert.match(workspace, /active reporting location is required/);
});

test("Active reporter RTO assignments authorize matching newsroom locations", () => {
  assert.match(reporterCoverageMigration, /public\.chowk_user_has_active_reporter_assignment\(target_user\)/);
  assert.match(reporterCoverageMigration, /assignment\.effective_from <= now\(\)/);
  assert.match(reporterCoverageMigration, /assignment\.effective_to is null/);
  assert.match(reporterCoverageMigration, /office\.is_active/);
  assert.match(reporterCoverageMigration, /office\.location_id in \(select id from target_path\)/);
  assert.match(reporterCoverageMigration, /public\.user_coverage_assignments coverage/);
  assert.match(reporterCoverageMigration, /grant execute on function public\.chowk_user_covers_location\(uuid,bigint\) to anon, authenticated/);
});

test("Notification story links load the target independently of the visible queue page", () => {
  assert.match(workspace, /loadWorkspace\(\{ storyId: Number\(notification\.article_id\) \}\)/);
  assert.match(workspaceListRoute, /query\.set\("id", `eq\.\$\{storyId\}`\)/);
  assert.match(html, /id="workspace-return-to-queue"/);
  assert.match(workspace, /Opened from newsroom update/);
});

test("Asset Library results are counted and paginated instead of silently capped", () => {
  assert.match(html, /id="asset-library-pagination"/);
  assert.match(workspace, /const assetPageSize = 50/);
  assert.match(server, /total_assets: totalAssets/);
  assert.match(server, /prefer: "count=exact"/);
  assert.match(server, /offset: String\(pageOffset\)/);
  assert.match(workspace, /Showing \$\{start\}–\$\{end\} of \$\{assetTotal\}/);
});
