const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function getArgumentTypes(source, declaration) {
  const declarationStart = source.indexOf(declaration);
  assert.notEqual(declarationStart, -1, `Missing declaration: ${declaration}`);
  const openingParen = source.indexOf("(", declarationStart);
  let depth = 0;
  let closingParen = -1;
  for (let index = openingParen; index < source.length; index += 1) {
    if (source[index] === "(") depth += 1;
    if (source[index] === ")") {
      depth -= 1;
      if (depth === 0) {
        closingParen = index;
        break;
      }
    }
  }
  assert.notEqual(closingParen, -1, `Unclosed argument list: ${declaration}`);
  return source.slice(openingParen + 1, closingParen).split(",").map((argument) => {
    const type = argument.match(/\b(bigint|text|timestamptz)\b/);
    assert.ok(type, `Unsupported argument type: ${argument}`);
    return type[1];
  });
}

test("opinion governance migration defines assignments, submissions, and reviewer metadata", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "../supabase/migrations/0091_opinion_governance_workflows.sql"),
    "utf8"
  );

  assert.match(migration, /newsroom_contributors/);
  assert.match(migration, /newsroom_content_assignments/);
  assert.match(migration, /opinion_submissions/);
  assert.match(migration, /newsroom\.opinion\.submit/);
  assert.match(migration, /newsroom\.opinion\.review/);
  assert.match(migration, /newsroom\.opinion\.publish/);
  assert.match(migration, /chowk_submit_reader_opinion/);
  assert.match(migration, /chowk_workspace_create_opinion_story/);
  assert.match(migration, /chowk_workspace_update_opinion_story/);
});

test("opinion update grants match the complete function signature", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "../supabase/migrations/0091_opinion_governance_workflows.sql"),
    "utf8"
  );
  const functionName = "public.chowk_workspace_update_opinion_story";
  const signature = getArgumentTypes(migration, `create or replace function ${functionName}`);

  assert.deepEqual(getArgumentTypes(migration, `revoke all on function ${functionName}`), signature);
  assert.deepEqual(getArgumentTypes(migration, `grant execute on function ${functionName}`), signature);
});

test("CMS story edits require the locked story version and expose the matching RPC grant", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "../supabase/migrations/0113_cms_edit_conflict_protection.sql"),
    "utf8"
  );
  const previousMigration = fs.readFileSync(
    path.join(__dirname, "../supabase/migrations/0091_opinion_governance_workflows.sql"),
    "utf8"
  );
  const functionName = "public.chowk_workspace_update_opinion_story";
  const signature = getArgumentTypes(migration, `create function ${functionName}`);

  assert.deepEqual(
    getArgumentTypes(migration, `drop function if exists ${functionName}`),
    getArgumentTypes(previousMigration, `create or replace function ${functionName}`)
  );
  assert.deepEqual(getArgumentTypes(migration, `revoke all on function ${functionName}`), signature);
  assert.deepEqual(getArgumentTypes(migration, `grant execute on function ${functionName}`), signature);
  assert.match(migration, /for update;/);
  assert.match(migration, /existing\.updated_at <> expected_updated_at/);
  assert.match(migration, /using errcode = '40001'/);
});

test("opinion hardening migration defines review, conversion, publication guards, and profiles", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "../supabase/migrations/0092_opinion_review_conversion_and_profiles.sql"),
    "utf8"
  );

  assert.match(migration, /chowk_submit_reader_opinion_v2/);
  assert.match(migration, /chowk_review_opinion_story/);
  assert.match(migration, /chowk_convert_reader_opinion_submission/);
  assert.match(migration, /chowk_guard_opinion_publication/);
  assert.match(migration, /submission_reference/);
  assert.match(migration, /consent_at/);
  assert.match(migration, /ip_hash/);
  assert.match(migration, /lower\(trim\(submitted_email\)\)/);
  assert.match(migration, /photo_url/);
});
