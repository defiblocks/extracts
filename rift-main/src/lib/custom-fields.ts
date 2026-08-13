/**
 * Shared helpers for merchant custom invoice fields.
 * Used by both the invoice-fields API and invoice creation API.
 */

export interface CustomFieldDef {
  key: string;
  label: string;
}

/** Parse JSON column into typed array, tolerating null / malformed data. */
export function parseCustomFieldDefs(raw: unknown): CustomFieldDef[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is CustomFieldDef =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as Record<string, unknown>).key === 'string' &&
      typeof (item as Record<string, unknown>).label === 'string',
  );
}
