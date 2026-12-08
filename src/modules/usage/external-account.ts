import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { isExternalAccountId } from '../../core/contracts/external-account-id';
import { usageAssert } from './errors';

export interface ExternalAccount {
  id: string;
  accountId: string;
  state: string;
}

export function externalAccountId(value: unknown): string {
  usageAssert(isExternalAccountId(value),
    'USAGE_INVALID_INPUT', 'account_id must be an exact, printable identifier of 1–128 UTF-8 bytes.', 400);
  return value;
}

export async function lookupExternalAccount(c: Pool | PoolConnection, issuerId: string, accountId: string): Promise<ExternalAccount | null> {
  const [rows] = await c.query<RowDataPacket[]>(
    'SELECT a.id,a.state FROM bz_usage_external_accounts x JOIN bz_usage_accounts a ON a.id=x.account_id WHERE x.issuer_id=? AND x.account_ref=?',
    [issuerId, Buffer.from(externalAccountId(accountId))]);
  return rows[0] ? { id: rows[0].id, accountId, state: rows[0].state } : null;
}

/** The caller commits the binding, account and first grant in the same transaction. */
export async function ensureExternalAccount(c: PoolConnection, issuerId: string, accountId: string): Promise<string> {
  const ref = Buffer.from(externalAccountId(accountId)), candidate = randomUUID();
  await c.execute('INSERT INTO bz_usage_external_accounts (issuer_id,account_ref,account_id) VALUES(?,?,?) ON DUPLICATE KEY UPDATE account_id=account_id',
    [issuerId, ref, candidate]);
  const [rows] = await c.execute<RowDataPacket[]>('SELECT account_id FROM bz_usage_external_accounts WHERE issuer_id=? AND account_ref=? FOR UPDATE', [issuerId,ref]);
  const internal = rows[0]!.account_id as string;
  if (internal === candidate) {
    const now = Date.now();
    await c.execute('INSERT INTO bz_usage_accounts(id,kind,label,state,revision,created_at,updated_at) VALUES(?,NULL,?,\'active\',1,?,?)',
      [internal, accountId, now, now]);
  }
  return internal;
}
