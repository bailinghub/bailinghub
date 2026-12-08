import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { hasDestructiveSchemaChange } from './migration-release-policy.mjs';

for (const [name, width] of [['073_external_billing_accounts.sql', 24], ['075_account_operation_attribution.sql', 64]]) {
  test(`only the reviewed nullable change is accepted in ${name}`, () => {
    const file = 'sql/' + name;
    const sql = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    assert.equal(hasDestructiveSchemaChange(file, sql), false);
    assert.equal(hasDestructiveSchemaChange('sql/other.sql', sql), true);
    assert.equal(hasDestructiveSchemaChange(file, sql.replace(`VARCHAR(${width})`, 'VARCHAR(1)')), true);
    assert.equal(hasDestructiveSchemaChange(file, sql + '\nDROP TABLE records;'), true);
  });
}
