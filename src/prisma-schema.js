const fs = require("node:fs");
const path = require("node:path");

const schema = fs.readFileSync(
  path.join(__dirname, "..", "prisma", "schema.prisma"),
  "utf8"
);
const enumNames = new Set(
  Array.from(schema.matchAll(/^enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm), (match) => match[1])
);
const modelBlocks = Array.from(
  schema.matchAll(/^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)^\}/gm)
);

function parseModel([, name, body]) {
  const fields = [];
  let schemaName = null;
  let dbName = name;

  for (const line of body.split(/\r?\n/)) {
    const schemaMatch = line.match(/^\s*@@schema\("([^"]+)"\)/);
    if (schemaMatch) schemaName = schemaMatch[1];
    const mapMatch = line.match(/^\s*@@map\("([^"]+)"\)/);
    if (mapMatch) dbName = mapMatch[1];

    const fieldMatch = line.match(/^\s{2}([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*(?:\[\])?\??)(.*)$/);
    if (!fieldMatch) continue;
    const [, fieldName, declaredType, attributes] = fieldMatch;
    const isList = declaredType.endsWith("[]");
    const isRequired = !declaredType.endsWith("?");
    const type = declaredType.replace(/\[\]|\?/g, "");
    const relation = attributes.match(/@relation\("([^"]+)"/);
    const relationFields = attributes.match(/\bfields:\s*\[([^\]]*)\]/);
    const relationReferences = attributes.match(/\breferences:\s*\[([^\]]*)\]/);
    fields.push({
      name: fieldName,
      type,
      isList,
      isRequired,
      isId: /@id(?:\s|\(|$)/.test(attributes),
      isUnique: /@unique(?:\s|\(|$)/.test(attributes),
      kind: type === "Unsupported" ? "unsupported"
        : enumNames.has(type) ? "enum"
          : modelBlocks.some((model) => model[1] === type) ? "object"
            : "scalar",
      relationName: relation?.[1],
      relationFromFields: relationFields
        ? relationFields[1].split(",").map((field) => field.trim()).filter(Boolean)
        : [],
      relationToFields: relationReferences
        ? relationReferences[1].split(",").map((field) => field.trim()).filter(Boolean)
        : []
    });
  }
  return { name, dbName, schema: schemaName, fields };
}

const models = modelBlocks.map(parseModel);
const modelsByName = new Map(models.map((model) => [model.name, model]));
const publicModels = models.filter((model) => model.schema === "public");
const modelsByTable = new Map(publicModels.map((model) => [model.dbName, model]));

module.exports = { models, modelsByName, modelsByTable, publicModels };
