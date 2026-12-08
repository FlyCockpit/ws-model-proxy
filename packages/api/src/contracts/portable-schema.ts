/**
 * The model-facing projection of a tool's input JSON Schema (`tools/list`).
 *
 * MCP clients forward `inputSchema` to whatever model they run, unchanged, with every turn. One
 * shape a provider rejects fails every turn of that client, even turns that never call the tool
 * (Gemini's proto schema refuses `type` arrays, `const` and tuples). So what we advertise stays
 * inside the subset OpenAI, Anthropic and Gemini all accept:
 *
 * - `type` arrays become `anyOf` of single types (`["object","null"]` → object | null);
 * - `const` becomes a one-value string `enum`; a boolean (or number) `const` becomes its plain
 *   type, with the one allowed value said in the description;
 * - tuples (`prefixItems`, `items: false`) become a plain list of the item type, keeping
 *   `minItems`/`maxItems`;
 * - records (`propertyNames`, open `additionalProperties`) become a plain object; `oneOf`
 *   becomes `anyOf`; `$schema` goes;
 * - an object with no properties drops `properties: {}` (the MCP form of a tool without
 *   arguments).
 *
 * Closed objects keep `additionalProperties: false`. What the projection loses is said in the
 * description, and the tool's Zod contract still validates every call server-side.
 * `contracts.test.ts` lints the result (`portableSchemaIssues`).
 */

type JsonSchema = Record<string, unknown>;

const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Keywords that belong to one JSON type (moved into that branch when a type array splits). */
const KEYWORD_TYPE: Readonly<Record<string, string>> = {
  properties: "object",
  required: "object",
  additionalProperties: "object",
  propertyNames: "object",
  patternProperties: "object",
  minProperties: "object",
  maxProperties: "object",
  items: "array",
  prefixItems: "array",
  minItems: "array",
  maxItems: "array",
  uniqueItems: "array",
  minLength: "string",
  maxLength: "string",
  pattern: "string",
  format: "string",
  minimum: "number",
  maximum: "number",
  exclusiveMinimum: "number",
  exclusiveMaximum: "number",
  multipleOf: "number",
};

function appendDescription(schema: JsonSchema, sentence: string): void {
  const current = typeof schema.description === "string" ? schema.description.trim() : "";
  schema.description = current ? `${current} ${sentence}` : sentence;
}

function keywordFits(keyword: string, type: string): boolean {
  const owner = KEYWORD_TYPE[keyword];
  return owner === type || (owner === "number" && type === "integer");
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/** `{type: [a, b], ...}` → `{anyOf: [{type: a, ...a's keywords}, {type: b, ...}], ...rest}`. */
function splitTypeArray(schema: JsonSchema): JsonSchema {
  const types = (schema.type as unknown[]).filter((t): t is string => typeof t === "string");
  const { type: _type, ...rest } = schema;
  if (types.length === 1) return { type: types[0], ...rest };
  const outer: JsonSchema = {};
  const branches: JsonSchema[] = types.map((type) => ({ type }));
  for (const [keyword, value] of Object.entries(rest)) {
    if (keyword === "enum" && Array.isArray(value)) {
      // Each branch keeps the values of its own type; the null branch needs none.
      for (const branch of branches) {
        if (branch.type === "null") continue;
        const values = value.filter((v) => jsonTypeOf(v) === branch.type);
        if (values.length) branch.enum = values;
      }
      continue;
    }
    if (!(keyword in KEYWORD_TYPE)) {
      outer[keyword] = value;
      continue;
    }
    for (const branch of branches)
      if (keywordFits(keyword, branch.type as string)) branch[keyword] = value;
  }
  return { anyOf: branches, ...outer };
}

function lowerConst(schema: JsonSchema): void {
  const value = schema.const;
  delete schema.const;
  if (typeof value === "string") {
    schema.type = "string";
    schema.enum = [value];
    return;
  }
  if (value === null) {
    schema.type = "null";
    return;
  }
  if (typeof value === "boolean") schema.type = "boolean";
  else if (typeof value === "number")
    schema.type ??= Number.isInteger(value) ? "integer" : "number";
  appendDescription(
    schema,
    typeof value === "boolean"
      ? `Only ${value}; omit it rather than send ${!value}.`
      : `Only ${JSON.stringify(value)}.`,
  );
}

function lowerTuple(schema: JsonSchema): void {
  const prefix = Array.isArray(schema.prefixItems) ? (schema.prefixItems as unknown[]) : [];
  delete schema.prefixItems;
  const rest = schema.items;
  const itemSchemas = [...prefix, ...(isSchema(rest) ? [rest] : [])].filter(isSchema);
  const distinct = [...new Map(itemSchemas.map((s) => [JSON.stringify(s), s])).values()];
  if (distinct.length === 1) schema.items = distinct[0];
  else if (distinct.length > 1) {
    schema.items = { anyOf: distinct };
    const positions = prefix.map((item) => (isSchema(item) ? (item.type ?? "any") : "any"));
    appendDescription(schema, `Positions: [${positions.join(", ")}].`);
  } else delete schema.items;
  if (prefix.length > 0 && rest === false) {
    schema.minItems ??= prefix.length;
    schema.maxItems ??= prefix.length;
  }
}

/** The portable projection of one (sub)schema; the input is never mutated. */
export function portableSchema(input: JsonSchema): JsonSchema {
  let schema: JsonSchema = { ...input };
  delete schema.$schema;
  // A type array beside anyOf is an intersection: left as is for the lint to refuse, not widened.
  if (Array.isArray(schema.type) && !("anyOf" in schema)) schema = splitTypeArray(schema);
  if ("const" in schema) lowerConst(schema);
  if ("prefixItems" in schema || schema.items === false || Array.isArray(schema.items))
    lowerTuple(schema);
  // oneOf beside anyOf means both must hold; that stays (the lint refuses it) rather than widen.
  if (Array.isArray(schema.oneOf) && !("anyOf" in schema)) {
    schema.anyOf = schema.oneOf;
    delete schema.oneOf;
  }
  // Records: a plain object; the procedure validates keys and values, the description says them.
  const keys = schema.propertyNames;
  const values = schema.additionalProperties;
  delete schema.propertyNames;
  delete schema.patternProperties;
  if (values !== undefined && values !== false) delete schema.additionalProperties;
  if (isSchema(keys) && typeof keys.pattern === "string")
    appendDescription(schema, `Keys match ${keys.pattern}.`);
  if (isSchema(values) && typeof values.type === "string")
    appendDescription(schema, `Values: ${values.type}.`);

  const out: JsonSchema = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (keyword === "properties" && isSchema(value)) {
      const properties = Object.entries(value);
      if (properties.length === 0) continue;
      out.properties = Object.fromEntries(
        properties.map(([name, child]) => [name, isSchema(child) ? portableSchema(child) : child]),
      );
    } else if (keyword === "items" && isSchema(value)) out.items = portableSchema(value);
    else if (keyword === "anyOf" && Array.isArray(value))
      out.anyOf = value.map((branch) => (isSchema(branch) ? portableSchema(branch) : branch));
    else out[keyword] = value;
  }
  if (Array.isArray(out.required) && out.required.length === 0) delete out.required;
  return out;
}

/** Keywords a portable schema never carries. */
const NON_PORTABLE_KEYWORDS = [
  "$schema",
  "$ref",
  "$defs",
  "definitions",
  "const",
  "oneOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "prefixItems",
  "propertyNames",
  "patternProperties",
  "dependentSchemas",
  "unevaluatedProperties",
] as const;

/** Tool names every provider accepts (Gemini: leading letter or `_`, at most 64). */
export const PORTABLE_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
/** Property names every provider accepts. */
export const PORTABLE_PROPERTY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Every non-portable shape in a tool input schema, as `path: problem` (empty when portable).
 * The lint behind `portableSchema`; see the module comment for the rules.
 */
export function portableSchemaIssues(root: JsonSchema): string[] {
  const issues: string[] = [];
  if (root.type !== "object") issues.push("(root): type is not object");
  if (root.additionalProperties !== false) issues.push("(root): additionalProperties is not false");
  if (isSchema(root.properties) && Object.keys(root.properties).length === 0)
    issues.push("(root): empty properties");
  const walk = (schema: JsonSchema, path: string) => {
    for (const keyword of NON_PORTABLE_KEYWORDS)
      if (keyword in schema) issues.push(`${path}: ${keyword}`);
    if (Array.isArray(schema.type)) issues.push(`${path}: type array`);
    if (!("type" in schema) && !("anyOf" in schema)) issues.push(`${path}: no type`);
    if (Array.isArray(schema.enum) && schema.enum.some((value) => typeof value !== "string"))
      issues.push(`${path}: non-string enum`);
    if (schema.type === "array" && !isSchema(schema.items))
      issues.push(`${path}: array without items`);
    if (Array.isArray(schema.items) || schema.items === false) issues.push(`${path}: tuple items`);
    if ("additionalProperties" in schema && schema.additionalProperties !== false)
      issues.push(`${path}: additionalProperties other than false`);
    if (isSchema(schema.properties))
      for (const [name, child] of Object.entries(schema.properties)) {
        if (!PORTABLE_PROPERTY_NAME.test(name)) issues.push(`${path}.${name}: property name`);
        if (isSchema(child)) walk(child, `${path}.${name}`);
      }
    if (isSchema(schema.items)) walk(schema.items, `${path}[]`);
    for (const keyword of ["anyOf", "oneOf", "allOf"] as const)
      if (Array.isArray(schema[keyword]))
        (schema[keyword] as unknown[]).forEach((branch, index) => {
          if (isSchema(branch)) walk(branch, `${path}|${keyword}${index}`);
        });
  };
  walk(root, "");
  return issues;
}
