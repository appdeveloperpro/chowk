const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { statusForError, tableQuery } = require("../src/prisma-postgrest");
const { modelsByTable } = require("../src/prisma-schema");

test("Prisma table queries preserve aliased relation selections and nested filters", () => {
  const url = new URL(
    "https://local.test/rest/v1/articles?select=id,article_type:article_types(name,key),category:categories(name,slug),author:profiles!articles_author_id_fkey(full_name,email)&status=eq.published&or=(author_id.eq.00000000-0000-0000-0000-000000000001,workflow_status.in.(editor_review,scheduled))&order=published_at.desc.nullslast&limit=5"
  );
  const query = tableQuery(modelsByTable.get("articles"), url);

  assert.equal(query.selection.select.article_types.select.key, true);
  assert.equal(query.selection.select.categories.select.slug, true);
  assert.equal(query.selection.select.profiles_articles_author_idToprofiles.select.email, true);
  assert.deepEqual(query.where.AND[0], { status: "published" });
  assert.deepEqual(query.where.AND[1].OR[1], {
    workflow_status: { in: ["editor_review", "scheduled"] }
  });
  assert.deepEqual(query.orderBy, [{ published_at: { sort: "desc", nulls: "last" } }]);
  assert.equal(query.limit, 5);
});

test("Prisma filters translate PostgREST array containment and case-insensitive patterns", () => {
  const url = new URL(
    "https://local.test/rest/v1/newsroom_assets?tags=cs.%7Bmarkets%7D&or=(title.ilike.*health*,description.ilike.*health*)&limit=10"
  );
  const query = tableQuery(modelsByTable.get("newsroom_assets"), url);

  assert.deepEqual(query.where.AND[0], { tags: { hasEvery: ["markets"] } });
  assert.deepEqual(query.where.AND[1].OR[0], {
    title: { contains: "health", mode: "insensitive" }
  });
});

test("Prisma adapter SQL permission errors retain their HTTP 403 status", () => {
  assert.equal(statusForError({
    code: "P2039",
    meta: { driverAdapterError: { cause: { code: "42501" } } }
  }), 403);
});

test("every statically referenced app data table has a Prisma model", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  const tables = new Set(
    Array.from(server.matchAll(/\/rest\/v1\/([a-z_][a-z0-9_]*)/gi), (match) => match[1])
      .filter((name) => name !== "rpc")
  );
  const missing = [...tables].filter((table) => !modelsByTable.has(table));
  assert.deepEqual(missing, []);
});
