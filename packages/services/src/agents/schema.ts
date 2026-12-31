import { ok, type Result, refuse } from "@runvo/core";

type Schema = Record<string, unknown>;

const isObject = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const TYPES: Record<string, (value: unknown) => boolean> = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === "string",
  number: (value) => typeof value === "number",
  integer: Number.isInteger,
  boolean: (value) => typeof value === "boolean",
  null: (value) => value === null,
};

/** Only say something to people and to the agent. */
const WORDS = ["title", "description", "examples", "default", "$schema"];

const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const typesOf = (schema: Schema): unknown[] =>
  Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];

/**
 * The parts of JSON Schema that `fits` knows. Anything else is refused, so that nobody believes it
 * is checked.
 */
export function schemaProblem(schema: unknown, at = "output_schema"): string | undefined {
  if (!isObject(schema)) return `${at} must be an object.`;
  for (const [key, value] of Object.entries(schema)) {
    if (WORDS.includes(key)) continue;
    if (key === "type") {
      if (
        !typesOf(schema).length ||
        !typesOf(schema).every((type) => typeof type === "string" && Object.hasOwn(TYPES, type))
      )
        return `${at}.type isn't a type of JSON.`;
    } else if (key === "properties") {
      if (!isObject(value)) return `${at}.properties must be an object.`;
      for (const [name, inner] of Object.entries(value)) {
        const problem = schemaProblem(inner, `${at}.properties.${name}`);
        if (problem) return problem;
      }
    } else if (key === "required") {
      if (!texts(value)) return `${at}.required must be a list of names.`;
    } else if (key === "enum") {
      if (!Array.isArray(value) || !value.length)
        return `${at}.enum must be a list with at least one value.`;
    } else if (key === "items" || (key === "additionalProperties" && typeof value !== "boolean")) {
      const problem = schemaProblem(value, `${at}.${key}`);
      if (problem) return problem;
    } else if (key !== "additionalProperties")
      return `${at}.${key} can't be checked. Use only type, properties, required, enum, items and additionalProperties.`;
  }
  return undefined;
}

const same = (a: unknown, b: unknown): boolean => {
  if (isObject(a) && isObject(b))
    return (
      Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
    );
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((item, i) => same(item, b[i]));
  return a === b;
};

function fits(value: unknown, schema: unknown): boolean {
  if (!isObject(schema)) return false;
  const types = typesOf(schema);
  if (types.length && !types.some((type) => typeof type === "string" && TYPES[type]?.(value)))
    return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => same(item, value))) return false;
  if (Array.isArray(value))
    return schema.items === undefined || value.every((item) => fits(item, schema.items));
  if (!isObject(value)) return true;
  if (texts(schema.required) && !schema.required.every((name) => Object.hasOwn(value, name)))
    return false;
  const known = isObject(schema.properties) ? schema.properties : {};
  return Object.entries(value).every(([name, item]) => {
    if (Object.hasOwn(known, name)) return fits(item, known[name]);
    return typeof schema.additionalProperties === "object"
      ? fits(item, schema.additionalProperties)
      : schema.additionalProperties !== false;
  });
}

/** Whether the text is nothing but JSON of this shape. */
export function outputFits(text: string, schema: Schema): Result<null> {
  try {
    if (fits(JSON.parse(text), schema)) return ok(null);
  } catch {
    // No JSON: the same answer.
  }
  return refuse("invalid", "The agent's output doesn't match output_schema.");
}
