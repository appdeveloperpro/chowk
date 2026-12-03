const { PrismaPg } = require("@prisma/adapter-pg");
const { Prisma, PrismaClient } = require("@prisma/client");

if (!process.env.DATABASE_URL) {
  require("dotenv").config({
    path: require("node:path").resolve(__dirname, "..", ".env.prisma"),
    quiet: true
  });
}

let client;
const allowedDatabaseRoles = new Set(["anon", "authenticated", "service_role"]);

function projectRefFromSupabaseUrl(value) {
  try {
    return new URL(value).hostname.match(/^([a-z0-9]+)\.supabase\.co$/i)?.[1] || null;
  } catch {
    return null;
  }
}

function projectRefFromDatabaseUrl(value) {
  try {
    const url = new URL(value);
    const directHostRef = url.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/i)?.[1];
    if (directHostRef) return directHostRef;
    return decodeURIComponent(url.username).match(/^postgres\.([a-z0-9]+)$/i)?.[1] || null;
  } catch {
    return null;
  }
}

function assertSameSupabaseProject(supabaseUrl, connectionString) {
  const authProject = projectRefFromSupabaseUrl(supabaseUrl);
  const databaseProject = projectRefFromDatabaseUrl(connectionString);
  if (authProject && databaseProject && authProject !== databaseProject) {
    throw new Error("SUPABASE_URL and DATABASE_URL must target the same Supabase project.");
  }
}

function getPrismaClient() {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error("Set DATABASE_URL to the server-only PostgreSQL connection string.");
  }
  assertSameSupabaseProject(process.env.SUPABASE_URL, connectionString);
  if (!client) {
    client = new PrismaClient({
      adapter: new PrismaPg({ connectionString })
    });
  }
  return client;
}

async function withDatabaseRole(role, claims, operation, database = getPrismaClient(), headers = {}) {
  if (!allowedDatabaseRoles.has(role)) {
    throw new TypeError("Unsupported PostgreSQL role.");
  }
  if (typeof operation !== "function") {
    throw new TypeError("A database operation is required.");
  }

  return database.$transaction(async (transaction) => {
    await transaction.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
    await transaction.$queryRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify(claims)}, true)`;
    await transaction.$queryRaw`SELECT set_config('request.jwt.claim.sub', ${claims.sub || ""}, true)`;
    await transaction.$queryRaw`SELECT set_config('request.jwt.claim.role', ${role}, true)`;
    await transaction.$queryRaw`SELECT set_config('request.headers', ${JSON.stringify(headers)}, true)`;
    return operation(transaction);
  }, { maxWait: 5_000, timeout: 20_000 });
}

async function withPublicDatabaseRole(operation, database = getPrismaClient()) {
  return withDatabaseRole("anon", { role: "anon" }, operation, database);
}

async function listActiveCategories() {
  const rows = await withPublicDatabaseRole((transaction) => transaction.categories.findMany({
    where: { is_active: true },
    select: { id: true, name: true, slug: true, icon_key: true },
    orderBy: { name: "asc" }
  }));
  return rows.map((row) => {
    const id = Number(row.id);
    if (!Number.isSafeInteger(id)) {
      throw new Error("A category ID exceeds the safe integer range.");
    }
    return { ...row, id };
  });
}

module.exports = {
  getPrismaClient,
  listActiveCategories,
  Prisma,
  withDatabaseRole,
  withPublicDatabaseRole,
  assertSameSupabaseProject
};
