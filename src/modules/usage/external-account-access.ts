import { createHmac, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { readBody, send } from '../../app/http';
import type { UsageActor } from './contracts';
import { usageAssert } from './errors';
import { externalAccountId, lookupExternalAccount } from './external-account';
import { authenticateUsageIssuerRequest, getUsageIdentity, usageFields, usageKey, usageString, usageTokenHash,
  type UsageSessionContext } from './identity';
import { usageHash, type UsageRepository } from './repository';
import { integer } from './validation';

type Kind = 'ticket' | 'key';
type Credential = RowDataPacket & {
  id: string; issuer_id: string; account_id: string; external_account_id: string; kind: Kind;
  actor_ref: string | null; service_id: string | null; revision: number; issuer_revision: number; account_revision: number;
  state: string; created_at: number; expires_at: number; token_hash: string; request_hash: string;
};
type Source = RowDataPacket & { state: string; revision: number; token_hash: string; permissions_json: unknown; service_ids_json: unknown };
type Account = { id: string; revision: number };
const table = 'bz_usage_account_credentials';
const ticketLifetime = 15 * 60_000;
const defaultKeyLifetime = 30 * 24 * 60 * 60_000;

function values(raw: unknown): string[] {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  usageAssert(Array.isArray(parsed) && parsed.every(id => typeof id === 'string'),
    'USAGE_UNAVAILABLE', 'Invalid issuer scope.', 503);
  return parsed;
}

function permission(kind: Kind) { return kind === 'ticket' ? 'accounts:use' : 'accounts:keys'; }
function tokenFor(kind: Kind, issuerSecret: string, id: string, revision: number) {
  const digest = createHmac('sha256', issuerSecret).update('bailing.account-model.v2/' + kind + '/' + id + '/' + revision).digest('base64url');
  return (kind === 'ticket' ? 'bhu_t_' : 'bhu_a_') + digest;
}

async function lockSource(c: PoolConnection, issuerId: string, kind: Kind, token?: string): Promise<Source> {
  const [[source]] = await c.query<Source[]>('SELECT state,revision,token_hash,permissions_json,service_ids_json FROM bz_usage_issuers WHERE id=? FOR SHARE', [issuerId]);
  usageAssert(source?.state === 'active' && (token === undefined || source.token_hash === usageTokenHash(token)),
    'USAGE_ISSUER_REQUIRED', 'A current issuer credential is required.', 401);
  usageAssert(values(source.permissions_json).includes(permission(kind)),
    'USAGE_FORBIDDEN', 'This issuer does not have this model credential permission.', 403);
  return source;
}

// Lock in the same order as admission and dispatch. The issuer row is locked after the billing account.
async function lockAccount(c: PoolConnection, issuerId: string, accountRef: string): Promise<Account> {
  const mapping = await lookupExternalAccount(c, issuerId, accountRef);
  usageAssert(mapping && mapping.accountId === accountRef, 'USAGE_ACCOUNT_FORBIDDEN', 'Account is unavailable to this issuer.', 403);
  const [[account]] = await c.query<RowDataPacket[]>('SELECT id,state,revision FROM bz_usage_accounts WHERE id=? FOR UPDATE', [mapping.id]);
  usageAssert(account?.state === 'active', 'USAGE_ACCOUNT_SUSPENDED', 'Billing account is inactive.', 403);
  return { id: mapping.id, revision: Number(account.revision) };
}

function principal(row: Credential) {
  // A signed actor is stable only within this issuer and account. A bearer key or an anonymous
  // ticket has its own result audience even when another credential shares the same allowance.
  const stable = row.kind === 'ticket' && row.actor_ref !== null;
  return usageHash(['account-model.v2', row.issuer_id, row.account_id, stable ? 'actor' : row.kind, stable ? row.actor_ref : row.id]);
}

function session(row: Credential, source: Source): UsageSessionContext {
  const permitted = values(source.service_ids_json);
  const allowedServiceIds = row.service_id === null ? permitted : permitted.filter(id => id === row.service_id);
  const principalId = principal(row);
  return {
    actorType: 'account_credential', issuerId: row.issuer_id, accountId: row.account_id,
    externalAccountId: row.external_account_id, sessionId: row.id, serviceId: row.service_id ?? '',
    principalId, userId: principalId, credentialRevision: Number(row.revision), ...(row.actor_ref === null ? {} : { actorRef: row.actor_ref }),
    allowedServiceIds, modelAccess: 'token_gateway', expiresAt: Number(row.expires_at),
  };
}

type CredentialMetadata = Pick<Credential, 'id' | 'issuer_id' | 'external_account_id' | 'kind' | 'actor_ref' |
  'service_id' | 'state' | 'revision' | 'created_at' | 'expires_at' | 'account_revision' | 'issuer_revision'>;

function view(row: CredentialMetadata) {
  return {
    id: row.id, issuer_id: row.issuer_id, account_id: row.external_account_id, kind: row.kind,
    ...(row.service_id === null ? {} : { service_id: row.service_id }),
    ...(row.actor_ref === null ? {} : { actor_ref: row.actor_ref }),
    state: row.state === 'active' && Number(row.expires_at) <= Date.now() ? 'expired' : row.state,
    revision: Number(row.revision), created_at: Number(row.created_at), expires_at: Number(row.expires_at),
  };
}

// Project only descriptive fields. Console queries never fetch the bearer digest or issuance inputs.
const metadataColumns = 'id,issuer_id,external_account_id,kind,actor_ref,service_id,state,revision,created_at,expires_at,account_revision,issuer_revision';

async function consoleAccount(c: PoolConnection, accountId: string) {
  const [[account]] = await c.query<RowDataPacket[]>(`SELECT x.issuer_id, a.state AS account_state, a.revision AS account_revision,
    i.state AS issuer_state, i.revision AS issuer_revision, i.permissions_json, i.service_ids_json
    FROM bz_usage_external_accounts x JOIN bz_usage_accounts a ON a.id=x.account_id
    JOIN bz_usage_issuers i ON i.id=x.issuer_id WHERE x.account_id=?`, [accountId]);
  usageAssert(account, 'USAGE_ACCOUNT_NOT_FOUND', '业务账户不存在。', 404);
  return account;
}

export async function listAccountCredentialsForAdmin(repository: UsageRepository, accountId: string, options: {
  kind: Kind | null; cursor: string | null; limit: number;
}) {
  const {kind, cursor, limit} = options;
  return repository.withTransaction(async c => {
    const account = await consoleAccount(c, accountId);
    const scope = 'account_id=? AND issuer_id=?' + (kind ? ' AND kind=?' : '');
    const params = kind ? [accountId, account.issuer_id, kind] : [accountId, account.issuer_id];
    const [[anchor]] = cursor ? await c.query<RowDataPacket[]>(`SELECT created_at FROM ${table} WHERE ${scope} AND id=?`, [...params, cursor]) : [[]];
    usageAssert(!cursor || anchor, 'USAGE_INVALID_INPUT', '分页游标与当前凭据列表不匹配。', 400);
    const before = anchor ? ' AND (created_at<? OR (created_at=? AND id<?))' : '';
    const [rows] = await c.query<(CredentialMetadata & RowDataPacket)[]>(`SELECT ${metadataColumns} FROM ${table} WHERE ${scope}${before}
      ORDER BY created_at DESC,id DESC LIMIT ?`, [...params, ...(anchor ? [anchor.created_at, anchor.created_at, cursor] : []), limit + 1]);
    const permissions = values(account.permissions_json), services = values(account.service_ids_json);
    const items = rows.slice(0, limit).map(row => {
      const item = view(row);
      const authorized = account.account_state === 'active' && Number(account.account_revision) === Number(row.account_revision)
        && account.issuer_state === 'active' && Number(account.issuer_revision) === Number(row.issuer_revision)
        && permissions.includes(permission(row.kind)) && (row.service_id === null ? services.length > 0 : services.includes(row.service_id));
      if (item.state === 'active' && !authorized) item.state = 'invalidated';
      return item;
    });
    return { items, nextCursor: rows.length > limit ? items[limit - 1]!.id : null };
  });
}

export async function revokeAccountCredentialForAdmin(repository: UsageRepository, accountId: string, id: string, administrator: string, input: unknown) {
  const body = usageFields(input, ['request_key', 'expected_revision'], ['request_key', 'expected_revision']);
  const key = usageKey(body.request_key, 'request_key'), expected = integer(body.expected_revision, 'expected_revision', 1);
  return repository.withTransaction(async c => {
    const account = await consoleAccount(c, accountId);
    // Revocation remains available after account suspension or issuance permissions have been withdrawn.
    const saved = await repository.mutate(c, 'admin-account-credential-revoke:' + accountId, key, { id, administrator, expected }, async () => {
      const [[row]] = await c.query<(CredentialMetadata & RowDataPacket)[]>(`SELECT ${metadataColumns} FROM ${table}
        WHERE account_id=? AND issuer_id=? AND id=? FOR UPDATE`, [accountId, account.issuer_id, id]);
      usageAssert(row, 'USAGE_NOT_FOUND', '该账户下没有此凭据。', 404);
      usageAssert(Number(row.revision) === expected && row.state !== 'revoked', 'USAGE_REVISION_CONFLICT', '凭据状态已变更，请刷新。');
      await c.execute(`UPDATE ${table} SET state='revoked',revision=revision+1 WHERE id=?`, [id]);
      const credential = view({ ...row, state: 'revoked', revision: expected + 1 });
      return { operation: 'revoke_account_credential', administrator, account_id: accountId, previous_revision: expected, credential };
    }, true);
    return saved.credential;
  });
}

function validate(row: Credential | undefined, account: Account, source: Source): UsageSessionContext {
  usageAssert(row && row.account_id === account.id && row.state === 'active' && Number(row.expires_at) > Date.now()
    && Number(row.issuer_revision) === Number(source.revision) && Number(row.account_revision) === account.revision,
    'USAGE_IDENTITY_EXPIRED', 'Model credential expired, revoked or invalidated. Obtain a new credential.', 401);
  const actor = session(row, source);
  usageAssert(actor.allowedServiceIds!.length > 0, 'USAGE_FORBIDDEN', 'The model credential has no authorized service.', 403);
  return actor;
}

async function issue(repository: UsageRepository, issuerId: string, token: string, kind: Kind, raw: unknown) {
  const fields = ['account_id', 'request_key', 'actor_ref', 'service_id'];
  if (kind === 'key') fields.push('expires_at');
  const body = usageFields(raw, fields, ['account_id', 'request_key']);
  const accountRef = externalAccountId(body.account_id);
  const key = usageKey(body.request_key, 'request_key');
  const actorRef = body.actor_ref === undefined ? null : usageString(body.actor_ref, 'actor_ref');
  const service = body.service_id === undefined ? null : usageKey(body.service_id, 'service_id');
  const requestedExpiry = body.expires_at === undefined ? null : integer(body.expires_at, 'expires_at', 1);
  const hash = usageHash([accountRef, actorRef, service, requestedExpiry]);
  return repository.withTransaction(async c => {
    const account = await lockAccount(c, issuerId, accountRef);
    const source = await lockSource(c, issuerId, kind, token);
    const services = values(source.service_ids_json);
    usageAssert(services.length && (service === null || services.includes(service)),
      'USAGE_FORBIDDEN', 'The requested model service is outside the issuer scope.', 403);

    let [[row]] = await c.query<Credential[]>('SELECT * FROM ' + table + ' WHERE issuer_id=? AND kind=? AND request_key=? FOR UPDATE', [issuerId, kind, key]);
    if (row) {
      usageAssert(row.request_hash === hash && row.account_id === account.id, 'USAGE_IDEMPOTENCY_CONFLICT', 'The original issuance had different inputs.', 409);
      validate(row, account, source);
      usageAssert(Number(row.revision) === 1, 'USAGE_REVISION_CONFLICT', 'The issued key has since rotated.', 409);
    } else {
      const id = randomUUID(), now = Date.now();
      const expires = requestedExpiry ?? now + (kind === 'ticket' ? ticketLifetime : defaultKeyLifetime);
      usageAssert(expires > now, 'USAGE_INVALID_INPUT', 'Expiry must be in the future.', 400);
      const digest = usageTokenHash(tokenFor(kind, token, id, 1));
      await c.execute('INSERT INTO ' + table + ' (id,issuer_id,account_id,external_account_id,kind,actor_ref,service_id,request_key,request_hash,issuer_revision,account_revision,token_hash,state,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [id, issuerId, account.id, accountRef, kind, actorRef, service, key, hash, source.revision, account.revision, digest, 'active', now, expires]);
      [[row]] = await c.query<Credential[]>('SELECT * FROM ' + table + ' WHERE id=?', [id]);
    }
    const credential = tokenFor(kind, token, row!.id, 1);
    usageAssert(usageTokenHash(credential) === row!.token_hash, 'USAGE_IDENTITY_EXPIRED', 'Credential issuance belongs to a previous issuer key.', 401);
    return { ...view(row!), credential };
  });
}

async function describeOrRevoke(repository: UsageRepository, issuerId: string, token: string, kind: Kind, id: string, revoke: boolean) {
  return repository.withTransaction(async c => {
    const [[reference]] = await c.query<Credential[]>('SELECT account_id FROM ' + table + ' WHERE id=? AND issuer_id=? AND kind=?', [id,issuerId,kind]);
    usageAssert(reference, 'USAGE_NOT_FOUND', 'Credential was not found.', 404);
    const [[account]] = await c.query<RowDataPacket[]>('SELECT state,revision FROM bz_usage_accounts WHERE id=? FOR SHARE', [reference.account_id]);
    const source = await lockSource(c, issuerId, kind, token);
    const [[row]] = await c.query<Credential[]>('SELECT * FROM ' + table + ' WHERE id=? AND issuer_id=? AND kind=? FOR UPDATE', [id,issuerId,kind]);
    usageAssert(row, 'USAGE_NOT_FOUND', 'Credential was not found.', 404);
    if (revoke && row.state === 'active') {
      await c.execute('UPDATE ' + table + " SET state='revoked',revision=revision+1 WHERE id=?", [id]);
      row.state = 'revoked';
      row.revision = Number(row.revision) + 1;
    }
    const result = view(row);
    if (result.state === 'active' && (Number(row.issuer_revision) !== Number(source.revision) || account?.state !== 'active'
      || Number(row.account_revision) !== Number(account.revision))) result.state = 'invalidated';
    return result;
  });
}

async function rotateKey(repository: UsageRepository, issuerId: string, token: string, id: string, raw: unknown) {
  const body = usageFields(raw, ['request_key', 'expected_revision', 'expires_at'], ['request_key', 'expected_revision']);
  const expected = integer(body.expected_revision, 'expected_revision', 1);
  const requestedExpiry = body.expires_at === undefined ? null : integer(body.expires_at, 'expires_at', 1);
  const change = usageHash(['account-model-key-rotation', issuerId, usageKey(body.request_key, 'request_key')]);
  const hash = usageHash([id, expected, requestedExpiry]);
  return repository.withTransaction(async c => {
    const [[ref]] = await c.query<Credential[]>('SELECT external_account_id FROM ' + table + " WHERE id=? AND issuer_id=? AND kind='key'", [id,issuerId]);
    usageAssert(ref, 'USAGE_NOT_FOUND', 'Model key was not found.', 404);
    const account = await lockAccount(c, issuerId, ref.external_account_id);
    const source = await lockSource(c, issuerId, 'key', token);
    const [[row]] = await c.query<Credential[]>('SELECT * FROM ' + table + ' WHERE id=? FOR UPDATE', [id]);
    usageAssert(row, 'USAGE_NOT_FOUND', 'Model key was not found.', 404);
    validate(row, account, source);
    const [[prior]] = await c.query<RowDataPacket[]>('SELECT request_hash FROM bz_usage_changes WHERE change_key=? FOR UPDATE', [change]);
    const next = expected + 1;
    const credential = tokenFor('key', token, id, next), digest = usageTokenHash(credential);
    if (prior) {
      usageAssert(prior.request_hash === hash, 'USAGE_IDEMPOTENCY_CONFLICT', 'Original rotation has different inputs.', 409);
      usageAssert(Number(row.revision) === next && row.token_hash === digest, 'USAGE_REVISION_CONFLICT', 'A later rotation superseded this key.', 409);
    } else {
      usageAssert(Number(row.revision) === expected, 'USAGE_REVISION_CONFLICT', 'Key revision has changed.', 409);
      const expiry = requestedExpiry ?? Number(row.expires_at), now = Date.now();
      usageAssert(expiry > now, 'USAGE_INVALID_INPUT', 'Expiry must be in the future.', 400);
      await c.execute('UPDATE ' + table + ' SET token_hash=?,revision=?,expires_at=? WHERE id=?', [digest,next,expiry,id]);
      await c.execute('INSERT INTO bz_usage_changes(change_key,request_hash,result_json,created_at) VALUES(?,?,?,?)',
        [change,hash,JSON.stringify({ id, revision: next, expires_at: expiry }),now]);
      row.revision = next;
      row.expires_at = expiry;
    }
    return { ...view(row), credential };
  });
}

export async function handleExternalAccountAccess(repository: UsageRepository, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const match = /^\/usage\/v2\/model-(tickets|keys)(?:\/([a-zA-Z0-9-]+)(\/rotate)?)?$/.exec(url.pathname);
  if (!match) return false;
  usageAssert(!url.search, 'USAGE_INVALID_INPUT', 'No query parameters are supported.', 400);
  const kind = match[1] === 'tickets' ? 'ticket' : 'key';
  const { issuer, token } = await authenticateUsageIssuerRequest(getUsageIdentity(repository), req, permission(kind));
  const id = match[2];
  if (!id) {
    usageAssert(req.method === 'POST', 'USAGE_INVALID_INPUT', 'Use POST to issue a credential.', 405);
    send(res, 200, await issue(repository, issuer.id, token, kind, await readBody(req, 4096)));
  } else if (match[3]) {
    usageAssert(kind === 'key' && req.method === 'POST', 'USAGE_INVALID_INPUT', 'Use POST to rotate a model key.', 405);
    send(res, 200, await rotateKey(repository, issuer.id, token, id, await readBody(req, 4096)));
  } else {
    usageAssert(req.method === 'GET' || req.method === 'DELETE', 'USAGE_INVALID_INPUT', 'Use GET or DELETE with a credential id.', 405);
    send(res, 200, await describeOrRevoke(repository, issuer.id, token, kind, id, req.method === 'DELETE'));
  }
  return true;
}

async function freshSession(c: PoolConnection, saved: Credential): Promise<UsageSessionContext> {
  const account = await lockAccount(c, saved.issuer_id, saved.external_account_id);
  const source = await lockSource(c, saved.issuer_id, saved.kind);
  const [[current]] = await c.query<Credential[]>('SELECT * FROM ' + table + ' WHERE id=? FOR SHARE', [saved.id]);
  usageAssert(current && current.token_hash === saved.token_hash, 'USAGE_IDENTITY_EXPIRED', 'Credential changed during authentication.', 401);
  return validate(current, account, source);
}

export async function authenticateExternalModelCredential(repository: UsageRepository, token: string): Promise<UsageSessionContext> {
  usageAssert(/^bhu_[ta]_[A-Za-z0-9_-]{43}$/.test(token), 'USAGE_IDENTITY_REQUIRED', 'A model credential is required.', 401);
  return repository.withTransaction(async c => {
    const [[row]] = await c.query<Credential[]>('SELECT * FROM ' + table + ' WHERE token_hash=?', [usageTokenHash(token)]);
    usageAssert(row && row.kind === (token.startsWith('bhu_t_') ? 'ticket' : 'key'), 'USAGE_IDENTITY_REQUIRED', 'Invalid model credential.', 401);
    return freshSession(c, row);
  });
}

export async function validateExternalAccountActor(c: PoolConnection, actor: UsageActor, serviceId?: string): Promise<void> {
  usageAssert(actor.actorType === 'account_credential' && actor.issuerId && actor.externalAccountId,
    'USAGE_ACCOUNT_FORBIDDEN', 'Missing account credential binding.', 403);
  const [[row]] = await c.query<Credential[]>('SELECT * FROM ' + table + ' WHERE id=?', [actor.sessionId]);
  usageAssert(row && row.account_id === actor.accountId && row.external_account_id === actor.externalAccountId && row.issuer_id === actor.issuerId,
    'USAGE_ACCOUNT_FORBIDDEN', 'Credential belongs to another billing account.', 403);
  const current = await freshSession(c, row);
  usageAssert(actor.credentialRevision === current.credentialRevision, 'USAGE_IDENTITY_EXPIRED', 'The original credential version is no longer active.', 401);
  usageAssert(actor.modelAccess === current.modelAccess && actor.principalId === current.principalId &&
    actor.userId === current.userId && actor.actorRef === current.actorRef && actor.serviceId === current.serviceId,
    'USAGE_ACCOUNT_FORBIDDEN', 'Credential belongs to another caller.', 403);
  usageAssert(serviceId === undefined || current.allowedServiceIds!.includes(serviceId),
    'USAGE_FORBIDDEN', 'Credential does not authorize this model service.', 403);
}

/** Call only after verifying the entry-specific backend signature on this exact ticket reference. */
export async function authenticateExternalChatTicket(repository: UsageRepository, id: string, issuerId: string,
  accountRef: string, actorRef: string, serviceId: string): Promise<UsageSessionContext> {
  return repository.withTransaction(async c => {
    const [[row]] = await c.query<Credential[]>('SELECT * FROM ' + table + ' WHERE id=?', [id]);
    usageAssert(row?.kind === 'ticket' && row.issuer_id === issuerId && row.external_account_id === accountRef && row.actor_ref === actorRef,
      'CHAT_BILLING_SCOPE_MISMATCH', 'The signed visitor and billing ticket do not match.', 403);
    const actor = await freshSession(c, row);
    usageAssert(actor.allowedServiceIds!.includes(serviceId), 'CHAT_BILLING_SCOPE_MISMATCH', 'This ticket does not allow the entry model.', 403);
    return actor;
  });
}
