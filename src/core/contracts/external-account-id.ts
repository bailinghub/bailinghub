/** Opaque source-owned billing identifier. Preserve exact bytes and reject ambiguous input. */
export function isExternalAccountId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 128
    && value === value.trim() && !/[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(value);
}
