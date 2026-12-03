const assert = require("node:assert/strict");
const test = require("node:test");
const {
  assertSameSupabaseProject,
  withPublicDatabaseRole
} = require("../src/prisma-database");

test("public Prisma transactions run as anon and set request claims", async () => {
  const statements = [];
  const transaction = {
    $executeRawUnsafe: async (statement) => statements.push(statement),
    $queryRaw: async (strings, ...values) => statements.push({
      query: strings.join("?"),
      values
    })
  };
  const database = {
    $transaction: async (operation) => operation(transaction)
  };
  let operatedOn = false;

  const result = await withPublicDatabaseRole(async (tx) => {
    assert.equal(tx, transaction);
    operatedOn = true;
    return "queried";
  }, database);

  assert.equal(result, "queried");
  assert.equal(operatedOn, true);
  assert.deepEqual(statements, [
    "SET LOCAL ROLE anon",
    {
      query: "SELECT set_config('request.jwt.claims', ?, true)",
      values: ['{"role":"anon"}']
    },
    {
      query: "SELECT set_config('request.jwt.claim.sub', ?, true)",
      values: [""]
    },
    {
      query: "SELECT set_config('request.jwt.claim.role', ?, true)",
      values: ["anon"]
    },
    {
      query: "SELECT set_config('request.headers', ?, true)",
      values: ["{}"]
    }
  ]);
});

test("public Prisma queries require a callback", async () => {
  await assert.rejects(withPublicDatabaseRole(null, {}), {
    name: "TypeError",
    message: "A database operation is required."
  });
});

test("Prisma rejects Supabase Auth and PostgreSQL URLs for different projects", () => {
  assert.throws(
    () => assertSameSupabaseProject(
      "https://liveproject.supabase.co",
      "postgresql://postgres.otherproject:secret@aws-0.pooler.supabase.com:5432/postgres"
    ),
    {
      name: "Error",
      message: "SUPABASE_URL and DATABASE_URL must target the same Supabase project."
    }
  );
});

test("Prisma project check allows local and custom database URLs", () => {
  assert.doesNotThrow(() => assertSameSupabaseProject(
    "http://127.0.0.1:54321",
    "postgresql://postgres:postgres@127.0.0.1:54322/postgres"
  ));
});
