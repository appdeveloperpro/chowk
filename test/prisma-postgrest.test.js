const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  databaseErrorCode,
  errorResponse,
  executeRpcRequest,
  statusForError,
  tableQuery
} = require("../src/prisma-postgrest");
const { modelsByTable } = require("../src/prisma-schema");

test("Prisma RPC serializes JSONB arrays before binding them", async () => {
  const requestedFields = [{
    field: "profile_photo",
    kind: "reupload",
    instruction: "Upload a current photo."
  }];
  const calls = [];
  const transaction = {
    async $queryRawUnsafe(statement, ...parameters) {
      if (statement.includes("FROM pg_proc")) {
        return [{
          argument_names: ["requested_fields"],
          argument_modes: ["i"],
          argument_types: ["jsonb"],
          default_count: 0,
          returns_set: false,
          returns_record: false,
          return_type_kind: "b"
        }];
      }
      calls.push({ statement, parameters });
      return [{ value: true }];
    }
  };

  const result = await executeRpcRequest(
    transaction,
    "chowk_admin_review_reporter_application_scoped",
    { requested_fields: requestedFields }
  );

  assert.equal(result, true);
  assert.deepEqual(calls[0].parameters, [JSON.stringify(requestedFields)]);
  assert.match(calls[0].statement, /"requested_fields" => \$1::jsonb/);
});

test("Prisma RPC handles void functions without selecting an unsupported void result", async () => {
  const calls = [];
  const transaction = {
    async $queryRawUnsafe(statement) {
      if (statement.includes("FROM pg_proc")) {
        return [{
          argument_names: ["target_application"],
          argument_modes: ["i"],
          argument_types: ["bigint"],
          default_count: 0,
          returns_set: false,
          returns_record: false,
          returns_void: true,
          return_type_kind: "p"
        }];
      }
      calls.push(statement);
      return [{ value: false }];
    }
  };

  const result = await executeRpcRequest(
    transaction,
    "chowk_admin_review_reporter_application_scoped",
    { target_application: 42 }
  );

  assert.equal(result, null);
  assert.match(calls[0], /SELECT \(public\."chowk_admin_review_reporter_application_scoped"\(/);
  assert.match(calls[0], /\) IS NULL AS value$/);
});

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

test("Prisma adapter diagnostics use the underlying PostgreSQL error code", () => {
  assert.equal(databaseErrorCode({
    code: "P2010",
    meta: { driverAdapterError: { cause: { originalCode: "P0002" } } }
  }), "P0002");
  assert.equal(statusForError({
    code: "P2010",
    meta: { driverAdapterError: { cause: { originalCode: "42501" } } }
  }), 403);
});

test("Prisma adapter exposes only the underlying database code for server failures", async () => {
  const response = errorResponse({
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          code: "42703",
          message: "ERROR: private database details"
        }
      }
    }
  }, 500);
  const payload = await response.json();

  assert.equal(payload.database_code, "42703");
  assert.equal(payload.message, "The database request could not be completed.");
  assert.doesNotMatch(JSON.stringify(payload), /private database details/);
});

test("Prisma adapter error responses use the driver original code and message", async () => {
  const error = {
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "42P10",
          originalMessage: "ERROR: no unique or exclusion constraint matching the ON CONFLICT specification"
        }
      }
    }
  };
  const response = errorResponse(error, statusForError(error));
  const payload = await response.json();

  assert.equal(response.status, 500);
  assert.equal(payload.database_code, "42P10");
  assert.equal(payload.message, "The database request could not be completed.");
});

test("Prisma adapter exposes the original database code for conflict responses", async () => {
  const response = errorResponse({
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "23505",
          originalMessage: 'duplicate key value violates unique constraint "staff_role_agreement_acceptances_custom_key"'
        }
      }
    }
  }, 409);
  const payload = await response.json();

  assert.equal(payload.database_code, "23505");
  assert.equal(payload.database_constraint, "staff_role_agreement_acceptances_custom_key");
  assert.equal(payload.message, "A conflicting record prevents this operation.");
});

test("Prisma adapter never exposes database key values in conflict diagnostics", async () => {
  const response = errorResponse({
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "23505",
          originalMessage: 'duplicate key value violates unique constraint "custom_key"; Key (user_id)=(private-value) already exists.'
        }
      }
    }
  }, 409);
  const payload = await response.json();

  assert.equal(payload.database_constraint, "custom_key");
  assert.equal(JSON.stringify(payload).includes("private-value"), false);
});

test("Prisma adapter exposes safe PostgreSQL validation messages instead of generic server errors", async () => {
  const error = {
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "22023",
          originalMessage: "ERROR: Choose an active Coverage Area within the selected District"
        }
      }
    }
  };
  assert.equal(statusForError(error), 400);
  const response = errorResponse(error, 400);
  assert.equal(response.status, 400);
  assert.equal(
    (await response.json()).message,
    "Choose an active Coverage Area within the selected District"
  );
});

test("authority acknowledgement name mismatches return specific safe guidance", async () => {
  const error = {
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "22023",
          originalMessage: "ERROR: Type your account name exactly to acknowledge this letter"
        }
      }
    }
  };
  const response = errorResponse(error, statusForError(error));
  assert.equal(response.status, 400);
  assert.equal(
    (await response.json()).message,
    "Type your account name exactly to acknowledge this letter"
  );
});

test("known Reporter location constraint failures are returned as actionable client errors", async () => {
  const error = {
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "23514",
          originalMessage: "ERROR: Choose a Coverage Area within the selected District"
        }
      }
    }
  };
  assert.equal(statusForError(error), 400);
  const response = errorResponse(error, 400);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).message, "Choose a Coverage Area within the selected District");
});

test("agreement acceptance conflicts identify missing organization rendering migrations", async () => {
  const response = errorResponse({
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "23514",
          originalMessage: "Agreement contains an unknown placeholder: {{company.legal_name}}"
        }
      }
    }
  }, 409);

  assert.equal(response.status, 409);
  assert.equal(
    (await response.json()).message,
    "The database agreement renderer is missing organization personalization. Apply migration 0121_reporter_agreement_organization_details.sql, then reload and try again."
  );
});

test("legacy Reporter OTP credential gate points to the migration that removes it", async () => {
  const error = {
    code: "P2010",
    meta: {
      driverAdapterError: {
        cause: {
          originalCode: "23514",
          originalMessage: "ERROR: An administrator must verify the reporter contact number before credentials can be issued"
        }
      }
    }
  };
  assert.equal(statusForError(error), 400);
  const result = await errorResponse(error, statusForError(error)).json();
  assert.equal(
    result.message,
    "Reporter credential issuance is still OTP-gated in the database. Apply migration 0128_reporter_otp_optional_for_credentials.sql, then retry."
  );
});

test("Reporter workflow tables and credential snapshot fields are exposed to PostgREST", () => {
  const assignments = modelsByTable.get("reporter_job_agreement_assignments");
  const credentials = modelsByTable.get("staff_credentials");

  assert.ok(assignments?.fields.some((field) => field.name === "agreement_version_id"));
  assert.ok(credentials?.fields.some((field) => field.name === "details_snapshot"));
  assert.ok(credentials?.fields.some((field) => field.name === "organization_snapshot"));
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
