import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BLOCK_TYPES, getBlockDefinition } from '@/lib/cms/blocks';
import { siteSettingSchemas } from '@/lib/cms/site-settings';

import { describeSchema, toolInputSchema } from './json-schema';

describe('toolInputSchema', () => {
  const schema = z.object({
    id: z.string().describe('The page id.'),
    limit: z.number().int().default(50).describe('How many.'),
    note: z.string().optional(),
    status: z.enum(['draft', 'live']),
  });

  it('is an object schema with descriptions', () => {
    const json = toolInputSchema(schema) as {
      type: string;
      properties: Record<string, { description?: string }>;
    };
    expect(json.type).toBe('object');
    expect(json.properties.id.description).toBe('The page id.');
  });

  it('does not require fields that have a default or are optional', () => {
    const json = toolInputSchema(schema) as { required?: string[] };
    expect(json.required).toEqual(['id', 'status']);
  });

  it('does not carry a $schema keyword (2020-12 is the MCP default)', () => {
    expect(toolInputSchema(schema)).not.toHaveProperty('$schema');
  });

  it('describes a schema without fields as an empty object schema', () => {
    expect(toolInputSchema(z.object({}))).toMatchObject({ type: 'object' });
  });

  it('refuses a schema that is not an object', () => {
    expect(() => toolInputSchema(z.string())).toThrow();
    expect(() => toolInputSchema(z.array(z.string()))).toThrow();
  });

  it('keeps a literal true (confirm flags)', () => {
    const json = toolInputSchema(z.object({ confirm: z.literal(true) })) as {
      properties: { confirm: { const?: unknown; enum?: unknown[] } };
      required: string[];
    };
    expect(json.required).toEqual(['confirm']);
    expect(json.properties.confirm.const ?? json.properties.confirm.enum).toBeTruthy();
  });
});

describe('describeSchema over the registries agents read', () => {
  it('converts every block schema to an object schema', () => {
    expect(BLOCK_TYPES.length).toBeGreaterThan(0);
    for (const type of BLOCK_TYPES) {
      const json = describeSchema(getBlockDefinition(type).schema);
      expect(json.type, type).toBe('object');
    }
  });

  it('converts every site setting schema to an object schema', () => {
    for (const [key, schema] of Object.entries(siteSettingSchemas)) {
      const json = describeSchema(schema as z.ZodType);
      expect(json.type, key).toBe('object');
    }
  });

  it('does not require a block field that has a default', () => {
    for (const type of BLOCK_TYPES) {
      const schema = getBlockDefinition(type).schema;
      const json = describeSchema(schema) as { required?: string[] };
      // Every block must accept its own default data, so nothing the default
      // data omits may be required.
      const defaults = getBlockDefinition(type).defaultData as Record<string, unknown>;
      for (const name of json.required ?? []) {
        expect(Object.keys(defaults), `${type}.${name}`).toContain(name);
      }
    }
  });
});
