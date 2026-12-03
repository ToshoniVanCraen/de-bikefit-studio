import { z } from 'zod';

/**
 * Zod schema -> JSON Schema for agents. Pure.
 *
 * `io: 'input'` describes what a caller SENDS: a field with a default is
 * optional, a transform is described by its input. `unrepresentable: 'any'`
 * turns what JSON Schema cannot express (a refinement-only type, a date) into
 * `{}` instead of throwing, so one odd field never hides a whole tool. The
 * output is JSON Schema 2020-12, the MCP default, so `$schema` is dropped.
 */

export type JsonSchemaObject = Record<string, unknown>;

/** The JSON Schema of `schema` as an input; used for tool inputs and for the block and setting schemas agents read. */
export function describeSchema(schema: z.ZodType): JsonSchemaObject {
  const generated = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
    reused: 'inline',
    cycles: 'ref',
  }) as JsonSchemaObject;
  const { $schema: _dialect, ...rest } = generated;
  void _dialect;
  return rest;
}

/** The `inputSchema` of a tool. Throws when the schema is not an object schema (a tool author's mistake). */
export function toolInputSchema(schema: z.ZodType): JsonSchemaObject {
  const described = describeSchema(schema);
  if (described.type !== 'object') {
    throw new Error('A tool input must be an object schema.');
  }
  return described;
}
