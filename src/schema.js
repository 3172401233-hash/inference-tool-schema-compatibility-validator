function validateType(value, schema, path, errors) {
  const expected = schema.type;
  if (expected === "string") {
    if (typeof value !== "string") {
      errors.push({ path, code: "TYPE_MISMATCH", message: `Field '${path}' must be a string` });
      return;
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push({ path, code: "MIN_LENGTH", message: `Field '${path}' must have at least ${schema.minLength} characters` });
    }
    if (schema.enum && !schema.enum.includes(value)) {
      errors.push({ path, code: "ENUM_MISMATCH", message: `Field '${path}' must be one of ${schema.enum.join(", ")}` });
    }
    return;
  }
  if (expected === "number" || expected === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push({ path, code: "TYPE_MISMATCH", message: `Field '${path}' must be a number` });
      return;
    }
    if (expected === "integer" && !Number.isInteger(value)) {
      errors.push({ path, code: "TYPE_MISMATCH", message: `Field '${path}' must be an integer` });
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push({ path, code: "MINIMUM", message: `Field '${path}' must be >= ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push({ path, code: "MAXIMUM", message: `Field '${path}' must be <= ${schema.maximum}` });
    }
    return;
  }
  if (expected === "boolean" && typeof value !== "boolean") {
    errors.push({ path, code: "TYPE_MISMATCH", message: `Field '${path}' must be a boolean` });
    return;
  }
  if (expected === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) {
    errors.push({ path, code: "TYPE_MISMATCH", message: `Field '${path}' must be an object` });
  }
  if (expected === "array" && !Array.isArray(value)) {
    errors.push({ path, code: "TYPE_MISMATCH", message: `Field '${path}' must be an array` });
  }
}

export function collectRemovedFields(versionDefinition) {
  return (versionDefinition?.migrations ?? []).flatMap((rule) => rule.deletedFields ?? []);
}

export function validateSchema(schema, params, options = {}) {
  const errors = [];
  const removedFields = options.removedFields ?? [];
  const removedByName = new Map(removedFields.map((field) => [field.name, field]));

  if (!schema || schema.type !== "object") {
    return { valid: true, errors };
  }

  const properties = schema.properties ?? {};
  for (const requiredKey of schema.required ?? []) {
    if (params[requiredKey] === undefined) {
      errors.push({
        path: requiredKey,
        code: "REQUIRED_MISSING",
        message: `Missing required field '${requiredKey}'`,
      });
    }
  }

  for (const [key, value] of Object.entries(params ?? {})) {
    const propertySchema = properties[key];
    if (!propertySchema) {
      const removedField = removedByName.get(key);
      if (removedField) {
        errors.push({
          path: key,
          code: "DELETED_FIELD",
          message: `Field '${key}' was deleted in the current schema version (declared policy: ${removedField.policy})`,
          removedField,
        });
      } else if (schema.additionalProperties === false) {
        errors.push({
          path: key,
          code: "UNKNOWN_FIELD",
          message: `Unknown field '${key}' is not allowed by the active schema`,
        });
      }
      continue;
    }
    validateType(value, propertySchema, key, errors);
  }

  return { valid: errors.length === 0, errors };
}
