import { createHash } from 'node:crypto';

// Both migrations retain the complete VARCHAR definitions from 063 and
// relax NOT NULL. Pin the reviewed bytes so any later edit is reviewed again.
const nullableMigrations = new Map([
  ['sql/073_external_billing_accounts.sql', 'e62205116900cb287ca715bcad7fb13e9775f2ec5f5ac0c7f5ce3dc13aa17add'],
  ['sql/075_account_operation_attribution.sql', '970f8873d8e13939abd7b9f0e981ab56a21ac0eee073578461072688ad4c83cc'],
]);

export function hasDestructiveSchemaChange(file, sql) {
  if (/\b(?:DROP|RENAME)\s+(?:COLUMN|TABLE)\b|\bTRUNCATE\b/i.test(sql)) return true;
  if (!/\bALTER\s+TABLE\b[\s\S]*?\bMODIFY\b/i.test(sql)) return false;
  const digest = createHash('sha256').update(sql).digest('hex');
  return nullableMigrations.get(file) !== digest;
}
