import type { PoolConnection, RowDataPacket } from 'mysql2/promise';

/** Preserve legacy deletion APIs on installations that have not installed 071/072 yet. */
async function countIfMigrated(c: PoolConnection, table: string, where: string, id: string): Promise<number> {
  try {
    const [rows] = await c.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table} WHERE ${where} FOR SHARE`, [id]);
    return Number(rows[0]!.total);
  } catch (error) {
    if ((error as { code?: string }).code === 'ER_NO_SUCH_TABLE') return 0;
    throw error;
  }
}
export function activeOrganizationGrants(c: PoolConnection, field: 'issuer_id' | 'account_id' | 'service_id', id: string): Promise<number> {
  return countIfMigrated(c, 'bz_usage_organization_service_grants', field + '=? AND enabled=1', id);
}
export async function organizationIssuerHistory(c: PoolConnection, issuer: string): Promise<number> {
  const sessions = await countIfMigrated(c, 'bz_usage_organization_sessions', 'issuer_id=?', issuer);
  const keys = await countIfMigrated(c, 'bz_usage_organization_model_keys', 'issuer_id=?', issuer);
  return sessions + keys;
}

/** External billing identities keep their original source, including after the account is archived. */
export function externalBillingAccountCount(c: PoolConnection, issuerId: string): Promise<number> {
  return countIfMigrated(c, 'bz_usage_external_accounts', 'issuer_id=?', issuerId);
}
