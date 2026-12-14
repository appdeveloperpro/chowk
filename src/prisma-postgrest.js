const { createHash } = require("node:crypto");
const { Prisma, withDatabaseRole } = require("./prisma-database");
const { modelsByName, modelsByTable } = require("./prisma-schema");

const verifiedTokens = new Map();
const tokenCacheLifetimeMs = 30_000;
const tokenCacheLimit = 500;
const safeValidationMessages = [
  "Enter a valid mobile number and date of birth, and choose a Coverage Area",
  "Enter a valid date of birth and Coverage Area",
  "Date of birth cannot be in the future",
  "Choose an active Coverage Area within the selected District",
  "Choose an active District within the selected State",
  "Choose a Coverage Area within the selected District",
  "Reporter contact, coverage and document details are required",
  "Confirm the Aadhaar masking and document privacy notice",
  "Upload a profile photo, both Aadhaar sides, PAN card and bank proof",
  "A reporter application document is missing or invalid",
  "Enter the father name and complete permanent address, including a valid 6-digit PIN/ZIP code",
  "Confirm that your application details are accurate",
  "The reporter position is assigned by the review team",
  "Select an active state",
  "Select an active RTO in the selected state",
  "Type your account name exactly to acknowledge this letter"
];

function response(status, payload, headers = {}) {
  const body = status === 204 || status === 304 || payload === null
    ? null
    : JSON.stringify(payload);
  return new Response(body, {
    status,
    headers: {
      ...(body === null ? {} : { "Content-Type": "application/json; charset=utf-8" }),
      ...headers
    }
  });
}

function databaseErrorCode(error) {
  return error.meta?.driverAdapterError?.cause?.originalCode
    || error.meta?.driverAdapterError?.cause?.code
    || error.meta?.code
    || error.code;
}

function databaseErrorMessage(error) {
  return error.meta?.driverAdapterError?.cause?.originalMessage
    || error.meta?.driverAdapterError?.cause?.message
    || error.meta?.message
    || error.message
    || "";
}

function errorResponse(error, status = 400) {
  const code = error.code || error.meta?.code;
  const databaseCode = databaseErrorCode(error);
  const databaseMessage = databaseErrorMessage(error);
  const uniqueConstraint = databaseCode === "23505"
    ? databaseMessage.match(/unique constraint ["']([^"']+)["']/i)?.[1]
    : undefined;
  let message;
  if (error.code?.startsWith("PGRST")) {
    message = error.message;
  } else if (databaseCode === "23514"
      && /must verify the reporter contact number before credentials can be issued/i.test(databaseMessage)) {
    message = "Reporter credential issuance is still OTP-gated in the database. Apply migration 0128_reporter_otp_optional_for_credentials.sql, then retry.";
  } else if (databaseCode === "23514"
      && /Agreement contains an unknown placeholder:\s*\{\{company\./.test(databaseMessage)) {
    message = "The database agreement renderer is missing organization personalization. Apply migration 0121_reporter_agreement_organization_details.sql, then reload and try again.";
  } else if (databaseCode === "23514" && /The reviewed agreement copy changed/.test(databaseMessage)) {
    message = "The agreement changed after it was loaded. Refresh the page, review the current copy, and accept it again.";
  } else if (databaseCode === "23514"
      && safeValidationMessages.some((safeMessage) => databaseMessage.includes(safeMessage))) {
    message = safeValidationMessages.find((safeMessage) => databaseMessage.includes(safeMessage));
  } else if (databaseCode === "22023") {
    message = safeValidationMessages.find((safeMessage) => databaseMessage.includes(safeMessage))
      || "The submitted information failed validation. Review the required details and documents, then try again.";
  } else if (status === 400) {
    message = "The database request is invalid.";
  } else if (status === 403) {
    message = "The database request was denied.";
  } else if (status === 404) {
    message = "The requested database record or function was not found.";
  } else if (status === 409) {
    message = "A conflicting record prevents this operation.";
  } else {
    message = "The database request could not be completed.";
  }
  const payload = {
    code: code || "PGRST",
    message
  };
  if (status >= 409
      && databaseCode !== code
      && typeof databaseCode === "string"
      && /^[A-Z0-9]{5}$/.test(databaseCode)) {
    payload.database_code = databaseCode;
  }
  if (status >= 409 && /^[a-z_][a-z0-9_]{0,62}$/i.test(uniqueConstraint || "")) {
    payload.database_constraint = uniqueConstraint;
  }
  return response(status, payload);
}

function quotedIdentifier(value) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) {
    throw new Error("The database request contains an invalid identifier.");
  }
  return `"${value.replace(/"/g, '""')}"`;
}

function tokenClaims(token, user) {
  let claims = {};
  const segments = token.split(".");
  if (segments.length === 3) {
    try {
      claims = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"));
    } catch {
      throw new Error("Supabase returned an invalid access token.");
    }
  }
  return {
    ...claims,
    sub: user.id,
    role: "authenticated",
    aud: user.aud || claims.aud || "authenticated",
    ...(user.email ? { email: user.email } : {}),
    ...(user.phone ? { phone: user.phone } : {}),
    ...(user.app_metadata ? { app_metadata: user.app_metadata } : {}),
    ...(user.user_metadata ? { user_metadata: user.user_metadata } : {}),
    ...(user.is_anonymous === undefined ? {} : { is_anonymous: user.is_anonymous })
  };
}

function rememberVerifiedToken(token, user) {
  const key = createHash("sha256").update(token).digest("hex");
  verifiedTokens.delete(key);
  verifiedTokens.set(key, {
    claims: tokenClaims(token, user),
    expiresAt: Date.now() + tokenCacheLifetimeMs
  });
  if (verifiedTokens.size > tokenCacheLimit) {
    verifiedTokens.delete(verifiedTokens.keys().next().value);
  }
}

async function databaseIdentity(token, { url, apiKey }) {
  if (!token) return { role: "anon", claims: { role: "anon" } };
  if (token === process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
    return { role: "service_role", claims: { role: "service_role" } };
  }

  const key = createHash("sha256").update(token).digest("hex");
  const cached = verifiedTokens.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    verifiedTokens.delete(key);
    verifiedTokens.set(key, cached);
    return { role: "authenticated", claims: cached.claims };
  }
  verifiedTokens.delete(key);

  const result = await fetch(`${url}/auth/v1/user`, {
    headers: {
      apikey: apiKey,
      Authorization: `Bearer ${token}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(20_000),
    cache: "no-store"
  });
  if (result.status === 401 || result.status === 403) {
    return { error: response(result.status, { message: "The access token is invalid or expired." }) };
  }
  if (!result.ok) {
    throw new Error(`Supabase Auth could not verify the database session (HTTP ${result.status}).`);
  }
  const user = await result.json();
  if (typeof user?.id !== "string") {
    throw new Error("Supabase Auth returned an invalid database identity.");
  }
  rememberVerifiedToken(token, user);
  return { role: "authenticated", claims: tokenClaims(token, user) };
}

function splitTopLevel(value, separator = ",") {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let start = 0;

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\" && quoted) {
      escaped = true;
      continue;
    }
    if (character === "\"") {
      quoted = !quoted;
      continue;
    }
    if (!quoted && character === "(") depth += 1;
    if (!quoted && character === ")") depth -= 1;
    if (!quoted && depth === 0 && character === separator) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
}

function selectionTokens(value) {
  if (!value || value === "*") return ["*"];
  return splitTopLevel(value);
}

function scalarFields(model) {
  return model.fields.filter((field) => field.kind === "scalar" || field.kind === "enum");
}

function parseSelection(model, expression) {
  const select = {};
  const outputFields = [];
  const fields = model.fields;

  for (const token of selectionTokens(expression)) {
    if (token === "*") {
      for (const field of scalarFields(model)) {
        select[field.name] = true;
        outputFields.push({ name: field.name, outputName: field.name });
      }
      continue;
    }

    const openParenthesis = token.indexOf("(");
    if (openParenthesis >= 0 && token.endsWith(")")) {
      const descriptor = token.slice(0, openParenthesis);
      const separatorIndex = descriptor.indexOf(":");
      const outputName = separatorIndex >= 0 ? descriptor.slice(0, separatorIndex) : null;
      const relationDescriptor = separatorIndex >= 0
        ? descriptor.slice(separatorIndex + 1)
        : descriptor;
      const [relationName, constraintName] = relationDescriptor.split("!");
      const candidates = fields.filter((field) => field.kind === "object"
        && (field.name === relationName || field.type === relationName));
      const relation = constraintName
        ? candidates.find((field) => field.relationFromFields?.some((column) => constraintName.includes(column)))
        : candidates.find((field) => field.name === relationName) || (candidates.length === 1 ? candidates[0] : null);
      if (!relation) {
        throw new Error(`The relation "${relationDescriptor}" is not represented in the Prisma schema.`);
      }
      const relatedModel = modelsByName.get(relation.type);
      if (!relatedModel) {
        throw new Error(`The related Prisma model "${relation.type}" is unavailable.`);
      }
      const nested = parseSelection(relatedModel, token.slice(openParenthesis + 1, -1));
      select[relation.name] = { select: nested.select };
      outputFields.push({
        name: relation.name,
        outputName: outputName || relation.name,
        nested
      });
      continue;
    }

    const separatorIndex = token.indexOf(":");
    const outputName = separatorIndex >= 0 ? token.slice(0, separatorIndex) : null;
    const fieldName = separatorIndex >= 0 ? token.slice(separatorIndex + 1) : token;
    const field = fields.find((candidate) => candidate.name === fieldName);
    if (!field || (field.kind !== "scalar" && field.kind !== "enum")) {
      throw new Error(`The field "${fieldName}" is not represented in the Prisma schema.`);
    }
    select[field.name] = true;
    outputFields.push({ name: field.name, outputName: outputName || field.name });
  }
  return { select, outputFields };
}

function transformRecord(record, selection) {
  if (record === null || record === undefined) return record;
  const result = {};
  for (const field of selection.outputFields) {
    let value = record[field.name];
    if (field.nested) {
      value = Array.isArray(value)
        ? value.map((item) => transformRecord(item, field.nested))
        : transformRecord(value, field.nested);
    } else {
      value = serializeValue(value);
    }
    result[field.outputName] = value;
  }
  return result;
}

function serializeValue(value) {
  if (typeof value === "bigint") {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(serializeValue);
  if (value && typeof value === "object") {
    if (value.constructor?.name === "Decimal") return value.toString();
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, serializeValue(item)]));
  }
  return value;
}

function coerceScalar(field, value) {
  if (value === null) return null;
  switch (field.type) {
    case "BigInt":
      return BigInt(value);
    case "Int": {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw new Error(`Invalid integer value for ${field.name}.`);
      return number;
    }
    case "Float":
    case "Decimal": {
      const number = Number(value);
      if (!Number.isFinite(number)) throw new Error(`Invalid numeric value for ${field.name}.`);
      return number;
    }
    case "Boolean":
      if (value === true || value === "true") return true;
      if (value === false || value === "false") return false;
      throw new Error(`Invalid boolean value for ${field.name}.`);
    case "DateTime": {
      const date = value instanceof Date ? value : new Date(value);
      if (Number.isNaN(date.getTime())) throw new Error(`Invalid date value for ${field.name}.`);
      return date;
    }
    case "Json":
      if (typeof value === "string") return JSON.parse(value);
      return value;
    default:
      return value;
  }
}

function filterCondition(model, expression) {
  let negated = false;
  if (expression.startsWith("not.")) {
    negated = true;
    expression = expression.slice(4);
  }
  const separator = expression.indexOf(".");
  if (separator <= 0) throw new Error("A database filter is malformed.");
  const fieldName = expression.slice(0, separator);
  const operatorExpression = expression.slice(separator + 1);
  const operatorSeparator = operatorExpression.indexOf(".");
  const operator = operatorSeparator < 0 ? operatorExpression : operatorExpression.slice(0, operatorSeparator);
  const rawValue = operatorSeparator < 0 ? "" : operatorExpression.slice(operatorSeparator + 1);
  const field = model.fields.find((candidate) => candidate.name === fieldName
    && (candidate.kind === "scalar" || candidate.kind === "enum"));
  if (!field) throw new Error(`The field "${fieldName}" is not represented in the Prisma schema.`);

  let condition;
  if (operator === "is") {
    if (rawValue === "null") condition = null;
    else if (rawValue === "true") condition = true;
    else if (rawValue === "false") condition = false;
    else throw new Error(`The "is" filter for ${fieldName} is invalid.`);
  } else if (operator === "in") {
    const values = rawValue.startsWith("(") && rawValue.endsWith(")")
      ? splitTopLevel(rawValue.slice(1, -1)).map((item) => item.replace(/^"(.*)"$/, "$1"))
      : [rawValue];
    condition = { in: values.map((value) => coerceScalar(field, value)) };
  } else if (operator === "eq") {
    condition = coerceScalar(field, rawValue);
  } else if (operator === "neq") {
    condition = { not: coerceScalar(field, rawValue) };
  } else if (["gt", "gte", "lt", "lte"].includes(operator)) {
    condition = { [operator]: coerceScalar(field, rawValue) };
  } else if (operator === "like" || operator === "ilike") {
    const pattern = rawValue.replace(/%/g, "*");
    const startsWildcard = pattern.startsWith("*");
    const endsWildcard = pattern.endsWith("*");
    const value = pattern.replace(/^\*|\*$/g, "");
    const stringFilter = startsWildcard && endsWildcard
      ? { contains: value }
      : startsWildcard
        ? { endsWith: value }
        : endsWildcard
          ? { startsWith: value }
          : { equals: value };
    condition = {
      ...stringFilter,
      ...(operator === "ilike" ? { mode: "insensitive" } : {})
    };
  } else if (operator === "cs" && field.isList) {
    const values = rawValue.startsWith("{") && rawValue.endsWith("}")
      ? splitTopLevel(rawValue.slice(1, -1)).map((item) => coerceScalar({ ...field, isList: false }, item))
      : [coerceScalar({ ...field, isList: false }, rawValue)];
    condition = { hasEvery: values };
  } else if (operator === "ov" && field.isList) {
    const values = rawValue.startsWith("{") && rawValue.endsWith("}")
      ? splitTopLevel(rawValue.slice(1, -1)).map((item) => coerceScalar({ ...field, isList: false }, item))
      : [coerceScalar({ ...field, isList: false }, rawValue)];
    condition = { hasSome: values };
  } else {
    throw new Error(`The "${operator}" filter is not supported.`);
  }
  return { [fieldName]: negated ? { not: condition } : condition };
}

function whereFor(model, searchParams) {
  const conditions = [];
  for (const [key, value] of searchParams) {
    if (key === "select" || key === "order" || key === "limit" || key === "offset" || key === "count") continue;
    if (key === "or" || key === "and") {
      const expression = value.startsWith("(") && value.endsWith(")")
        ? value.slice(1, -1)
        : value;
      const nested = splitTopLevel(expression).map((part) => filterCondition(model, part));
      conditions.push({ [key.toUpperCase()]: nested });
      continue;
    }
    conditions.push(filterCondition(model, `${key}.${value}`));
  }
  if (conditions.length === 0) return {};
  if (conditions.length === 1) return conditions[0];
  return { AND: conditions };
}

function orderByFor(model, searchParams) {
  const value = searchParams.get("order");
  if (!value) return undefined;
  return splitTopLevel(value).map((item) => {
    const [fieldName, direction = "asc", nulls] = item.split(".");
    const field = model.fields.find((candidate) => candidate.name === fieldName
      && (candidate.kind === "scalar" || candidate.kind === "enum"));
    if (!field || !["asc", "desc"].includes(direction)) {
      throw new Error(`The order "${item}" is invalid.`);
    }
    if (nulls && !["nullsfirst", "nullslast"].includes(nulls)) {
      throw new Error(`The null order "${nulls}" is invalid.`);
    }
    return {
      [fieldName]: nulls
        ? { sort: direction, nulls: nulls === "nullsfirst" ? "first" : "last" }
        : direction
    };
  });
}

function modelDelegate(transaction, model) {
  const delegateName = `${model.name[0].toLowerCase()}${model.name.slice(1)}`;
  const delegate = transaction[delegateName];
  if (!delegate) throw new Error(`The Prisma delegate for "${model.name}" is unavailable.`);
  return delegate;
}

function tableQuery(model, url) {
  const searchParams = url.searchParams;
  const offset = Number(searchParams.get("offset") || 0);
  const limitValue = searchParams.get("limit");
  const limit = limitValue === null ? undefined : Number(limitValue);
  if (!Number.isSafeInteger(offset) || offset < 0
      || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))) {
    throw new Error("The database request has an invalid limit or offset.");
  }
  return {
    where: whereFor(model, searchParams),
    orderBy: orderByFor(model, searchParams),
    selection: parseSelection(model, searchParams.get("select")),
    offset,
    limit
  };
}

function normalizeRecord(model, record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("Database writes require a JSON object.");
  }
  return Object.fromEntries(Object.entries(record).map(([name, value]) => {
    const field = model.fields.find((candidate) => candidate.name === name);
    if (!field || (field.kind !== "scalar" && field.kind !== "enum")) {
      throw new Error(`The field "${name}" cannot be written through this database endpoint.`);
    }
    if (field.type === "Json" && value === null) {
      return [name, Prisma.DbNull];
    }
    if (field.isList && Array.isArray(value)) {
      const scalarField = { ...field, isList: false };
      return [name, value.map((item) => coerceScalar(scalarField, item))];
    }
    return [name, coerceScalar(field, value)];
  }));
}

function exactCountPreference(prefer) {
  return String(prefer || "").split(",").some((item) => item.trim() === "count=exact");
}

function countHeader(offset, count, total) {
  return count ? `${offset}-${offset + count - 1}/${total}` : `*/${total}`;
}

async function executeTableRequest(transaction, model, url, options) {
  const delegate = modelDelegate(transaction, model);
  const searchParams = url.searchParams;
  const { where, orderBy, selection, offset, limit } = tableQuery(model, url);
  const method = options.method || "GET";
  const exactCount = exactCountPreference(options.prefer);
  const headers = {};
  let total = null;
  if (exactCount) total = await delegate.count({ where });

  if (method === "GET" || method === "HEAD") {
    const rows = method === "HEAD" ? [] : await delegate.findMany({
      where,
      ...(orderBy ? { orderBy } : {}),
      ...(offset ? { skip: offset } : {}),
      ...(limit === undefined ? {} : { take: limit }),
      select: selection.select
    });
    if (exactCount) {
      headers["Content-Range"] = countHeader(offset, rows.length, total);
    }
    return response(200, method === "HEAD" ? null : rows.map((row) => transformRecord(row, selection)), headers);
  }

  const returnsRepresentation = String(options.prefer || "").includes("return=representation");
  const body = options.body;
  if (method === "POST") {
    const records = Array.isArray(body) ? body : [body];
    const rows = [];
    for (const record of records) {
      rows.push(await delegate.create({
        data: normalizeRecord(model, record),
        ...(returnsRepresentation ? { select: selection.select } : {})
      }));
    }
    if (exactCount) headers["Content-Range"] = countHeader(0, rows.length, rows.length);
    const payload = returnsRepresentation ? rows.map((row) => transformRecord(row, selection)) : null;
    return response(201, payload, headers);
  }

  if (method === "PATCH") {
    if (Object.keys(where).length === 0) throw new Error("A filtered database update is required.");
    const data = normalizeRecord(model, body);
    const updated = await delegate.updateMany({ where, data });
    const rows = returnsRepresentation
      ? await delegate.findMany({
        where,
        ...(orderBy ? { orderBy } : {}),
        ...(offset ? { skip: offset } : {}),
        ...(limit === undefined ? {} : { take: limit }),
        select: selection.select
      })
      : [];
    if (exactCount) headers["Content-Range"] = countHeader(offset, updated.count, updated.count);
    return response(returnsRepresentation ? 200 : 204,
      returnsRepresentation ? rows.map((row) => transformRecord(row, selection)) : null,
      headers);
  }

  if (method === "DELETE") {
    if (Object.keys(where).length === 0) throw new Error("A filtered database delete is required.");
    const rows = returnsRepresentation
      ? await delegate.findMany({
        where,
        ...(orderBy ? { orderBy } : {}),
        ...(offset ? { skip: offset } : {}),
        ...(limit === undefined ? {} : { take: limit }),
        select: selection.select
      })
      : [];
    const deleted = await delegate.deleteMany({ where });
    if (exactCount) headers["Content-Range"] = countHeader(offset, deleted.count, deleted.count);
    return response(returnsRepresentation ? 200 : 204,
      returnsRepresentation ? rows.map((row) => transformRecord(row, selection)) : null,
      headers);
  }

  if (method === "PUT") {
    if (Object.keys(where).length !== 1) throw new Error("A database upsert requires one unique-key filter.");
    const [fieldName, fieldValue] = Object.entries(where)[0];
    const uniqueField = model.fields.find((field) => field.name === fieldName && (field.isId || field.isUnique));
    if (!uniqueField || fieldValue === null || typeof fieldValue === "object") {
      throw new Error("A database upsert requires a unique-key equality filter.");
    }
    const existing = await delegate.findUnique({ where: { [fieldName]: fieldValue }, select: { [fieldName]: true } });
    const data = normalizeRecord(model, body);
    const row = await delegate.upsert({
      where: { [fieldName]: fieldValue },
      create: { ...data, [fieldName]: fieldValue },
      update: data,
      ...(returnsRepresentation ? { select: selection.select } : {})
    });
    return response(existing ? 200 : 201, returnsRepresentation ? [transformRecord(row, selection)] : null);
  }

  throw new Error(`The HTTP method "${method}" is not supported for app data.`);
}

async function functionMetadata(transaction, functionName) {
  const rows = await transaction.$queryRawUnsafe(
    `SELECT
       p.proargnames AS argument_names,
       p.proargmodes::text[] AS argument_modes,
       ARRAY(
         SELECT format_type(argument.type_oid, NULL)
         FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS argument(type_oid, position)
         ORDER BY argument.position
       ) AS argument_types,
       p.pronargdefaults AS default_count,
       p.proretset AS returns_set,
       p.prorettype = 'record'::regtype AS returns_record,
       p.prorettype = 'void'::regtype AS returns_void,
       return_type.typtype::text AS return_type_kind
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     JOIN pg_type return_type ON return_type.oid = p.prorettype
     WHERE n.nspname = 'public' AND p.proname = $1 AND p.prokind = 'f'`,
    functionName
  );
  return rows.map((row) => {
    const names = row.argument_names || [];
    const modes = row.argument_modes || names.map(() => "i");
    const types = row.argument_types || [];
    let typeIndex = 0;
    const args = [];
    for (let index = 0; index < modes.length; index += 1) {
      const mode = modes[index];
      if (["i", "b", "v"].includes(mode)) {
        args.push({ name: names[index], type: types[typeIndex] });
        typeIndex += 1;
      }
    }
    return { ...row, args };
  });
}

function validSqlType(type) {
  if (typeof type !== "string" || !/^[A-Za-z0-9_." \[\]]+$/.test(type)) {
    throw new Error("A database function has an unsupported argument type.");
  }
  return type;
}

async function executeRpcRequest(transaction, functionName, body) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(functionName)) {
    throw new Error("The database function name is invalid.");
  }
  const args = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const candidates = await functionMetadata(transaction, functionName);
  const validCandidates = candidates.filter((candidate) => {
    const inputNames = candidate.args.map((argument) => argument.name);
    const requiredCount = candidate.args.length - Number(candidate.default_count || 0);
    return Object.keys(args).every((name) => inputNames.includes(name))
      && candidate.args.slice(0, requiredCount).every((argument) => Object.hasOwn(args, argument.name));
  });
  if (validCandidates.length === 0) {
    const error = new Error("The database function or its required arguments were not found.");
    error.code = "PGRST202";
    throw error;
  }
  if (validCandidates.length > 1) {
    const error = new Error("The database function call is ambiguous.");
    error.code = "PGRST203";
    error.status = 300;
    throw error;
  }
  const metadata = validCandidates[0];
  const parameters = [];
  const namedArguments = [];
  for (const argument of metadata.args) {
    if (!Object.hasOwn(args, argument.name)) continue;
    if (!argument.name) throw new Error("The database function has an unnamed input parameter.");
    const type = validSqlType(argument.type);
    const value = args[argument.name];
    parameters.push(
      ["json", "jsonb"].includes(type.toLowerCase()) && value !== null
        ? JSON.stringify(value)
        : value
    );
    namedArguments.push(`${quotedIdentifier(argument.name)} => $${parameters.length}::${type}`);
  }
  const invocation = `public.${quotedIdentifier(functionName)}(${namedArguments.join(", ")})`;
  let query;
  if (metadata.returns_void) {
    query = `SELECT (${invocation}) IS NULL AS value`;
  } else if (metadata.returns_set && (metadata.returns_record || metadata.return_type_kind === "c")) {
    query = `SELECT * FROM ${invocation}`;
  } else if (metadata.returns_set) {
    query = `SELECT result.value FROM ${invocation} AS result(value)`;
  } else {
    query = `SELECT ${invocation} AS value`;
  }
  const rows = await transaction.$queryRawUnsafe(query, ...parameters);
  if (metadata.returns_void) return null;
  if (metadata.returns_set) {
    if (metadata.returns_record || metadata.return_type_kind === "c") {
      return rows.map((row) => serializeValue(row));
    }
    return rows.map((row) => serializeValue(row.value));
  }
  return rows.length ? serializeValue(rows[0].value) : null;
}

function statusForError(error) {
  if (error.status) return error.status;
  const code = databaseErrorCode(error);
  const databaseMessage = databaseErrorMessage(error);
  if (code === "23514"
      && /must verify the reporter contact number before credentials can be issued/i.test(databaseMessage)) {
    return 400;
  }
  if (code === "23514"
      && safeValidationMessages.some((safeMessage) => databaseMessage.includes(safeMessage))) return 400;
  if (code === "PGRST202") return 404;
  if (["P2002", "P2003", "23505", "23503", "23514"].includes(code)) return 409;
  if (code === "P2025") return 404;
  if (code === "42501") return 403;
  if (typeof code === "string" && code.startsWith("22")) return 400;
  if (code === "PGRST203") return 300;
  if (error.name === "PrismaClientValidationError" || code === "22P02") return 400;
  if (!code) return 400;
  return 500;
}

async function prismaPostgrestRequest(endpoint, options, { url, apiKey, requestContext = {} }) {
  const parsedUrl = new URL(endpoint, "http://prisma.local");
  const rpcMatch = parsedUrl.pathname.match(/^\/rest\/v1\/rpc\/([a-z_][a-z0-9_]*)$/i);
  const tableMatch = parsedUrl.pathname.match(/^\/rest\/v1\/([a-z_][a-z0-9_]*)$/i);
  if (!rpcMatch && !tableMatch) {
    return errorResponse(Object.assign(new Error("The database endpoint is invalid."), { code: "PGRST202" }), 404);
  }
  const model = tableMatch ? modelsByTable.get(tableMatch[1]) : null;
  if (tableMatch && !model) {
    return errorResponse(Object.assign(new Error("The Prisma model was not found."), { code: "PGRST202" }), 404);
  }

  const identity = await databaseIdentity(options.token, { url, apiKey });
  if (identity.error) return identity.error;
  try {
    const result = await withDatabaseRole(
      identity.role,
      identity.claims,
      (transaction) => rpcMatch
        ? executeRpcRequest(transaction, rpcMatch[1], options.body)
        : executeTableRequest(transaction, model, parsedUrl, options),
      undefined,
      {
        ...(requestContext.requestId ? { "x-chowk-request-id": requestContext.requestId } : {}),
        ...(requestContext.ipAddress ? { "x-chowk-client-ip": requestContext.ipAddress } : {}),
        ...(requestContext.userAgent ? { "x-chowk-user-agent": requestContext.userAgent } : {})
      }
    );
    if (rpcMatch) return response(200, result);
    return result;
  } catch (error) {
    const status = statusForError(error);
    if (status >= 500) {
      console.error("Prisma app-data request failed:", {
        endpoint: parsedUrl.pathname,
        code: databaseErrorCode(error) || "unknown"
      });
    }
    return errorResponse(error, status);
  }
}

module.exports = {
  databaseErrorCode,
  errorResponse,
  executeRpcRequest,
  prismaPostgrestRequest,
  rememberVerifiedToken,
  statusForError,
  tableQuery
};
