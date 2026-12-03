import { z } from "zod";

// Some MCP clients send `null` for an optional argument they don't set,
// instead of leaving it out. Zod's `.optional()` accepts only a missing key,
// so such a call would fail validation before the tool runs. buildServer
// converts every tool's argument shape with acceptNullAsOmittedInShape, so
// each optional argument, at any depth, takes `null` exactly as if it were
// omitted. The conversion looks inside objects, arrays and discriminated
// unions, the kinds of schema the tools use; add a case here for a new one.

const nullAsOmitted = (value: unknown) => (value === null ? undefined : value);

/**
 * The schema with every optional field, at any depth, also accepting `null`
 * and turning it into `undefined`. The advertised JSON schema is unchanged:
 * the conversion reads through the preprocess to the field's own type.
 */
export function acceptNullAsOmitted(schema: z.ZodTypeAny): z.ZodTypeAny {
  let converted = convertedSchemas.get(schema);
  if (!converted) {
    converted = convert(schema);
    convertedSchemas.set(schema, converted);
  }
  return converted;
}

// A schema used in several places, such as a redirect rule's fields, keeps
// a single converted copy, so the JSON schema still refers to it by $ref
const convertedSchemas = new WeakMap<z.ZodTypeAny, z.ZodTypeAny>();

function convert(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (schema instanceof z.ZodOptional) {
    const optional = new z.ZodOptional({
      ...schema._def,
      innerType: acceptNullAsOmitted(schema._def.innerType),
    });
    return z.preprocess(nullAsOmitted, optional);
  }
  if (schema instanceof z.ZodObject) return acceptNullAsOmittedInObject(schema);
  if (schema instanceof z.ZodArray) {
    return new z.ZodArray({ ...schema._def, type: acceptNullAsOmitted(schema.element) });
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const options = new Map<z.AnyZodObject, z.AnyZodObject>(
      schema.options.map((option: z.AnyZodObject) => [option, acceptNullAsOmittedInObject(option)]),
    );
    return new z.ZodDiscriminatedUnion({
      ...schema._def,
      options: [...options.values()],
      optionsMap: new Map(
        [...schema.optionsMap].map(([value, option]) => [value, options.get(option)!]),
      ),
    });
  }
  return schema;
}

function acceptNullAsOmittedInObject(schema: z.AnyZodObject): z.AnyZodObject {
  const shape = acceptNullAsOmittedInShape(schema.shape);
  return new z.ZodObject({ ...schema._def, shape: () => shape });
}

/** acceptNullAsOmitted for each field of a tool's argument shape. */
export function acceptNullAsOmittedInShape(shape: z.ZodRawShape): z.ZodRawShape {
  return Object.fromEntries(
    Object.entries(shape).map(([key, field]) => [key, acceptNullAsOmitted(field)]),
  );
}

/** Whether a value is a tool's argument shape: an object of zod schemas. */
export function isArgumentShape(value: unknown): value is z.ZodRawShape {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof z.ZodType) &&
    Object.values(value).every((field) => field instanceof z.ZodType)
  );
}
