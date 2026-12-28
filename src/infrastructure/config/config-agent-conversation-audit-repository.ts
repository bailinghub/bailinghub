import { randomUUID } from 'node:crypto';
import { CHANNEL_DELIVERY_MESSAGE_SQL } from './conversation-delivery-message';
import { dt, rowClient, rowRoute } from '../../core/config/config-codec';
import type { AgentSession, Client, Route } from '../../core/contracts/types';
import {
  assertAuditMemberActive, auditError, auditHash, auditIdentityHash, auditUuid, ConversationAuditError,
  CONVERSATION_AUDIT_MAX_BYTES, CONVERSATION_AUDIT_MAX_EVENTS,
  type CreateConversationAuditInput, type ConversationAuditEventInput,
  type CreateCrossBindingConversationAuditInput,
} from '../../core/runtime/agent-conversation-audit';

type Auth = { session: AgentSession; client: Client };
type Row = Record<string, any>;
export const ADMIN_CONVERSATION_SOURCES = ['all', 'client', 'web', 'wecom', 'delivery', 'other'] as const;
export type AdminConversationSource = (typeof ADMIN_CONVERSATION_SOURCES)[number];
type FeedCursor = { at: Date; kind: 'audit' | 'thread'; id: number | string; position: number };

function readFeedCursor(raw: string, source: AdminConversationSource): FeedCursor {
  const parts = raw.split('|');
  const [issuedFor, time, kind, id, position] = parts;
  const at = new Date(time ?? '');
  if (parts.length !== 5 || issuedFor !== source || !time || !Number.isFinite(at.getTime()) ||
      at.toISOString() !== time || !position || !/^\d+$/.test(position) || !Number.isSafeInteger(Number(position)) ||
      !id || (kind !== 'audit' && (kind !== 'thread' || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))))) {
    throw new ConversationAuditError(400, 'invalid_request', 'Invalid conversation feed cursor.');
  }
  return { at, kind, id: kind === 'audit' ? auditUuid(id) : Number(id), position: Number(position) };
}

const SESSION_COLUMNS = 'session_id,client_app_id,device_label,principal_json,on_behalf_of,allowed_routes,created_at,access_expires_at,refresh_expires_at,revoked_at';

function json(value: unknown): any {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function iso(value: any): string {
  return new Date(value).toISOString();
}

function sessionOf(row: Row): AgentSession {
  return {
    session_id: String(row.session_id), client_app_id: String(row.client_app_id), device_label: String(row.device_label),
    principal: json(row.principal_json), on_behalf_of: String(row.on_behalf_of), allowed_routes: json(row.allowed_routes),
    created_at: iso(row.created_at), access_expires_at: iso(row.access_expires_at), refresh_expires_at: iso(row.refresh_expires_at),
    ...(row.revoked_at ? { revoked_at: iso(row.revoked_at) } : {}),
  };
}

function head(row: Row): Row {
  return {
    conversation_id: row.conversation_id, client_archive_id: row.client_archive_id,
    client_conversation_id: row.client_conversation_id, client_app_id: row.client_app_id, route_key: row.route_key,
    state: row.state, member_count: Number(row.member_count), confirmed_count: Number(row.confirmed_count),
    last_sequence: Number(row.last_sequence), message_count: Number(row.message_count), turn_count: Number(row.turn_count),
    last_turn_status: row.last_turn_status ?? null, created_at: iso(row.created_at), updated_at: iso(row.updated_at),
  };
}

// Admin-only projection. The primary key (conversation_id, sequence) scopes the
// lookup to this archive and orders it in the same sequence as the transcript.
const ADMIN_HEAD_COLUMNS = `a.*, (
  SELECT LEFT(e.content, 96) FROM bz_agent_conversation_events e
  WHERE e.conversation_id = a.conversation_id AND e.kind = 'user_message'
  ORDER BY e.sequence LIMIT 1
) AS first_user_preview`;

// A single thread can mix archived and independent runs. Apply the same
// ownership rule to the first inbound channel and the latest inbound preview.
const INDEPENDENT_INBOUND_SQL = `m.direction='in'
  AND (m.agent_run_id IS NULL OR NOT EXISTS (SELECT 1 FROM bz_agent_conversation_events e
    WHERE e.run_id=m.agent_run_id AND e.thread_id=m.thread_id AND e.kind='run_link'))`;

function adminHead(row: Row): Row {
  return { ...head(row), first_user_preview: row.first_user_preview ?? null };
}

function eventView(row: Row): Row {
  return {
    event_id: row.event_id, sequence: Number(row.sequence), client_turn_id: row.client_turn_id, kind: row.kind,
    ...(row.content !== null && row.content !== undefined ? { content: row.content } : {}),
    ...(row.run_id ? { run_id: row.run_id, member_session_id: row.member_session_id, thread_id: Number(row.thread_id) } : {}),
    ...(row.status ? { status: row.status } : {}), created_at: iso(row.created_at),
  };
}

/** Separate audit ledger: no conversation body is added to bz_messages or memory. */
export class AgentConversationAuditRepository {
  constructor(private readonly poolOf: () => any) {}
  private get pool(): any { return this.poolOf(); }

  /** Advertise support only after the separately applied additive migration. */
  async supportsCrossBindingMembers(): Promise<boolean> {
    const [rows] = await this.pool.query(`SELECT TABLE_NAME AS table_name,COLUMN_NAME AS column_name
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND
      ((TABLE_NAME='bz_agent_conversation_audits' AND COLUMN_NAME='membership_version') OR
       (TABLE_NAME='bz_agent_conversation_members' AND COLUMN_NAME IN ('client_app_id','route_key','client_name')))`);
    const present = new Set((rows as Row[]).map((row) => `${row.table_name}.${row.column_name}`));
    return ['bz_agent_conversation_audits.membership_version', 'bz_agent_conversation_members.client_app_id',
      'bz_agent_conversation_members.route_key', 'bz_agent_conversation_members.client_name'].every((column) => present.has(column));
  }

  private async transaction<T>(work: (connection: any) => Promise<T>): Promise<T> {
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await work(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') auditError();
      throw error;
    } finally { connection.release(); }
  }

  /** Lock the authorization configuration until commit, including revoke/refresh rows. */
  private async lockedBinding(connection: any, clientAppId: string, routeKey: string): Promise<{ client: Client; route: Route }> {
    return (await this.lockedBindings(connection, [{ client_app_id: clientAppId, route_key: routeKey }])).get(`${clientAppId}\0${routeKey}`)!;
  }

  private async lockedBindings(connection: any, bindings: Array<{ client_app_id: string; route_key: string }>): Promise<Map<string, { client: Client; route: Route }>> {
    const clients = new Map<string, Client>();
    const routes = new Map<string, Route>();
    // All clients, then all routes, then all sessions: one order across groups,
    // including overlapping v1 groups, instead of a per-member lock inversion.
    for (const id of [...new Set(bindings.map((binding) => binding.client_app_id))].sort()) {
      const [rows] = await connection.query(
        'SELECT app_id,name,agent_authorize_url,allowed_routes,allowed_channels,enabled FROM bz_clients WHERE app_id=? FOR UPDATE', [id]);
      if (!rows[0] || rows[0].app_id !== id) auditError('conversation_audit_authorization_invalid', 403);
      clients.set(id, rowClient(rows[0]));
    }
    for (const key of [...new Set(bindings.map((binding) => binding.route_key))].sort()) {
      const [rows] = await connection.query('SELECT * FROM bz_routes WHERE route_key=? FOR UPDATE', [key]);
      if (!rows[0] || rows[0].route_key !== key) auditError('conversation_audit_authorization_invalid', 403);
      routes.set(key, rowRoute(rows[0]));
    }
    return new Map(bindings.map((binding) => [`${binding.client_app_id}\0${binding.route_key}`,
      { client: clients.get(binding.client_app_id)!, route: routes.get(binding.route_key)! }]));
  }

  private memberBinding(row: Row, member: Row): { client_app_id: string; route_key: string } {
    if (Number(row.membership_version ?? 1) === 1) return { client_app_id: row.client_app_id, route_key: row.route_key };
    if (Number(row.membership_version) !== 2 || typeof member.client_app_id !== 'string' || !member.client_app_id ||
      typeof member.route_key !== 'string' || !member.route_key) auditError('conversation_audit_authorization_invalid', 403);
    return { client_app_id: member.client_app_id, route_key: member.route_key };
  }

  private async lockedGroup(connection: any, row: Row, members: Row[]): Promise<Map<string, { session: AgentSession; client: Client; route: Route }>> {
    if (!members.length || members.length !== Number(row.member_count) ||
      new Set(members.map((member) => member.session_id)).size !== members.length) auditError('conversation_audit_authorization_invalid', 403);
    const bindings = await this.lockedBindings(connection, members.map((member) => this.memberBinding(row, member)));
    const result = new Map<string, { session: AgentSession; client: Client; route: Route }>();
    for (const member of [...members].sort((a, b) => a.session_id.localeCompare(b.session_id))) {
      const identity = this.memberBinding(row, member);
      const binding = bindings.get(`${identity.client_app_id}\0${identity.route_key}`)!;
      if (member.confirmed_at && !member.identity_hash) auditError('conversation_audit_authorization_invalid', 403);
      const session = await this.lockedSession(connection, member.session_id, binding, member.identity_hash ?? undefined);
      result.set(member.session_id, { ...binding, session });
    }
    return result;
  }

  private async lockedSession(connection: any, id: string, binding: { client: Client; route: Route }, expectedIdentity?: string): Promise<AgentSession> {
    const [rows] = await connection.query(`SELECT ${SESSION_COLUMNS} FROM bz_agent_sessions WHERE session_id=? FOR UPDATE`, [id]);
    if (!rows[0]) auditError('conversation_audit_authorization_invalid', 403);
    const session = sessionOf(rows[0]);
    assertAuditMemberActive(session, binding.client, binding.route, expectedIdentity);
    return session;
  }

  private async lockedConversation(connection: any, id: string, auth: Auth, creatorOnly: boolean): Promise<{ row: Row; members: Row[] }> {
    const [rows] = await connection.query('SELECT * FROM bz_agent_conversation_audits WHERE conversation_id=? FOR UPDATE', [id]);
    const row = rows[0] as Row | undefined;
    if (!row || (creatorOnly && row.creator_session_id !== auth.session.session_id)) {
      auditError('conversation_audit_not_found', 404);
    }
    const [members] = await connection.query('SELECT * FROM bz_agent_conversation_members WHERE conversation_id=? ORDER BY session_id FOR UPDATE', [id]);
    const member = (members as Row[]).find((candidate) => candidate.session_id === auth.session.session_id);
    if (!member || this.memberBinding(row, member).client_app_id !== auth.client.app_id || auth.session.client_app_id !== auth.client.app_id) {
      auditError('conversation_audit_not_found', 404);
    }
    return { row, members };
  }

  async createCrossBinding(auth: Auth, input: CreateCrossBindingConversationAuditInput): Promise<Row> {
    if (!await this.supportsCrossBindingMembers()) auditError('conversation_audit_cross_binding_unavailable', 503);
    const creatorMember = input.members.find((member) => member.session_id === auth.session.session_id);
    if (!creatorMember || creatorMember.client_app_id !== auth.client.app_id) auditError('conversation_audit_not_found', 404);
    return this.transaction(async (connection) => {
      const at = dt();
      const enrollmentHash = auditHash(input);
      const row: Row = {
        conversation_id: randomUUID(), creator_session_id: auth.session.session_id, client_app_id: auth.client.app_id,
        route_key: creatorMember.route, membership_version: 2,
        client_archive_id: input.client_archive_id, client_conversation_id: input.client_conversation_id,
        enrollment_hash: enrollmentHash, state: input.members.length === 1 ? 'ready' : 'enrolling',
        member_count: input.members.length, confirmed_count: 1, last_sequence: 0, content_bytes: 0,
        message_count: 0, turn_count: 0, last_turn_id: null, last_turn_status: null, created_at: at, updated_at: at,
      };
      await connection.query('INSERT INTO bz_agent_conversation_audits SET ? ON DUPLICATE KEY UPDATE conversation_id=conversation_id', [row]);
      const [existing] = await connection.query(
        'SELECT * FROM bz_agent_conversation_audits WHERE creator_session_id=? AND route_key=? AND client_archive_id=? FOR UPDATE',
        [auth.session.session_id, creatorMember.route, input.client_archive_id]);
      const stored = existing[0];
      if (!stored || stored.client_app_id !== auth.client.app_id || stored.enrollment_hash !== enrollmentHash || Number(stored.membership_version) !== 2) auditError();
      let members: Row[] = input.members.map((member) => ({
        session_id: member.session_id, client_app_id: member.client_app_id, route_key: member.route,
        display_label: member.label ?? member.session_id,
      }));
      if (stored.conversation_id !== row.conversation_id) {
        [members] = await connection.query('SELECT * FROM bz_agent_conversation_members WHERE conversation_id=? ORDER BY session_id FOR UPDATE', [stored.conversation_id]);
      }
      const group = await this.lockedGroup(connection, stored, members);
      const creator = group.get(auth.session.session_id)!.session;
      if (auditIdentityHash(creator) !== auditIdentityHash(auth.session)) auditError('conversation_audit_authorization_invalid', 403);
      if (stored.conversation_id !== row.conversation_id) return head(stored);
      for (const member of members) {
        const confirmed = member.session_id === creator.session_id;
        await connection.query('INSERT INTO bz_agent_conversation_members SET ?', [{
          conversation_id: row.conversation_id, ...member, client_name: group.get(member.session_id)!.client.name,
          identity_hash: confirmed ? auditIdentityHash(creator) : null,
          principal_json: confirmed ? JSON.stringify(creator.principal) : null,
          on_behalf_of: confirmed ? creator.on_behalf_of : null, confirmed_at: confirmed ? at : null,
        }]);
      }
      return head(row);
    });
  }

  async create(auth: Auth, input: CreateConversationAuditInput): Promise<Row> {
    if (!input.member_session_ids.includes(auth.session.session_id)) auditError('conversation_audit_not_found', 404);
    return this.transaction(async (connection) => {
      const enrollmentHash = auditHash(input);
      const at = dt();
      const row = {
        conversation_id: randomUUID(), creator_session_id: auth.session.session_id, client_app_id: auth.client.app_id,
        route_key: input.route, client_archive_id: input.client_archive_id, client_conversation_id: input.client_conversation_id,
        enrollment_hash: enrollmentHash, state: input.member_session_ids.length === 1 ? 'ready' : 'enrolling',
        member_count: input.member_session_ids.length, confirmed_count: 1, last_sequence: 0, content_bytes: 0,
        message_count: 0, turn_count: 0, last_turn_id: null, last_turn_status: null, created_at: at, updated_at: at,
      };
      // Acquire the group lock first for every mutation. The unique archive key
      // also makes concurrent identical creation retryable without a second group.
      await connection.query('INSERT INTO bz_agent_conversation_audits SET ? ON DUPLICATE KEY UPDATE conversation_id=conversation_id', [row]);
      const [existing] = await connection.query(
        'SELECT * FROM bz_agent_conversation_audits WHERE creator_session_id=? AND route_key=? AND client_archive_id=? FOR UPDATE',
        [auth.session.session_id, input.route, input.client_archive_id],
      );
      const stored = existing[0];
      if (!stored || stored.client_app_id !== auth.client.app_id || stored.enrollment_hash !== enrollmentHash) auditError();
      const binding = await this.lockedBinding(connection, auth.client.app_id, input.route);
      const creator = await this.lockedSession(connection, auth.session.session_id, binding, auditIdentityHash(auth.session));
      if (stored.conversation_id !== row.conversation_id) return head(stored);
      for (const id of input.member_session_ids) {
        const confirmed = id === creator.session_id;
        await connection.query('INSERT INTO bz_agent_conversation_members SET ?', [{
          conversation_id: row.conversation_id, session_id: id, display_label: input.member_labels[id] ?? id,
          identity_hash: confirmed ? auditIdentityHash(creator) : null,
          principal_json: confirmed ? JSON.stringify(creator.principal) : null,
          on_behalf_of: confirmed ? creator.on_behalf_of : null, confirmed_at: confirmed ? at : null,
        }]);
      }
      return head(row);
    });
  }

  async confirm(auth: Auth, conversationId: string): Promise<Row> {
    return this.transaction(async (connection) => {
      const { row, members } = await this.lockedConversation(connection, conversationId, auth, false);
      const member = members.find((candidate) => candidate.session_id === auth.session.session_id)!;
      const group = await this.lockedGroup(connection, row, members);
      const session = group.get(member.session_id)!.session;
      if (auditIdentityHash(session) !== auditIdentityHash(auth.session)) auditError('conversation_audit_authorization_invalid', 403);
      const at = dt();
      if (!member.confirmed_at) {
        await connection.query(
          'UPDATE bz_agent_conversation_members SET identity_hash=?,principal_json=?,on_behalf_of=?,confirmed_at=? WHERE conversation_id=? AND session_id=?',
          [auditIdentityHash(session), JSON.stringify(session.principal), session.on_behalf_of, at, conversationId, session.session_id],
        );
        member.identity_hash = auditIdentityHash(session);
        member.confirmed_at = at;
      }
      const confirmed = members.filter((candidate) => candidate.confirmed_at).length;
      row.confirmed_count = confirmed;
      row.state = confirmed === members.length ? 'ready' : 'enrolling';
      row.updated_at = at;
      await connection.query('UPDATE bz_agent_conversation_audits SET confirmed_count=?,state=?,updated_at=? WHERE conversation_id=?',
        [confirmed, row.state, at, conversationId]);
      return head(row);
    });
  }

  async append(auth: Auth, conversationId: string, events: ConversationAuditEventInput[]): Promise<Row> {
    return this.transaction(async (connection) => {
      const { row, members } = await this.lockedConversation(connection, conversationId, auth, true);
      if (row.state !== 'ready' || members.length !== Number(row.member_count) || members.some((member) => !member.confirmed_at)) {
        auditError('conversation_audit_not_ready');
      }
      const group = await this.lockedGroup(connection, row, members);
      if (auditIdentityHash(group.get(auth.session.session_id)!.session) !== auditIdentityHash(auth.session)) auditError('conversation_audit_authorization_invalid', 403);
      const at = dt();
      for (const event of events) {
        const eventHash = auditHash(event);
        const [duplicates] = await connection.query(
          'SELECT sequence,event_id,event_hash FROM bz_agent_conversation_events WHERE conversation_id=? AND (sequence=? OR event_id=?)',
          [conversationId, event.sequence, event.event_id],
        );
        if (duplicates.length) {
          if (duplicates.length !== 1 || Number(duplicates[0].sequence) !== event.sequence || duplicates[0].event_id !== event.event_id || duplicates[0].event_hash !== eventHash) auditError();
          continue;
        }
        if (event.sequence !== Number(row.last_sequence) + 1) auditError();
        const contentBytes = Buffer.byteLength(event.content ?? '', 'utf8');
        if (event.sequence > CONVERSATION_AUDIT_MAX_EVENTS || Number(row.content_bytes) + contentBytes > CONVERSATION_AUDIT_MAX_BYTES) auditError('conversation_audit_limit', 413);
        if (event.kind === 'turn_start') {
          const [started] = await connection.query("SELECT sequence FROM bz_agent_conversation_events WHERE conversation_id=? AND client_turn_id=? AND kind='turn_start' LIMIT 1", [conversationId, event.client_turn_id]);
          if (row.last_turn_status === 'running' || started.length) auditError();
          row.last_turn_id = event.client_turn_id;
          row.last_turn_status = 'running';
          row.turn_count = Number(row.turn_count) + 1;
        } else if (event.kind === 'run_link') {
          // A startTurn response may arrive after cancellation/end, or while the
          // next turn is running. Late execution evidence belongs to its original
          // started turn and must never reopen or change the current turn.
          const [started] = await connection.query("SELECT sequence FROM bz_agent_conversation_events WHERE conversation_id=? AND client_turn_id=? AND kind='turn_start' LIMIT 1", [conversationId, event.client_turn_id]);
          if (!started.length) auditError();
        } else if (row.last_turn_status !== 'running' || row.last_turn_id !== event.client_turn_id) auditError();
        let threadId: number | null = null;
        if (event.kind === 'run_link') {
          const member = members.find((candidate) => candidate.session_id === event.member_session_id);
          if (!member) auditError();
          const binding = this.memberBinding(row, member);
          const [runs] = await connection.query(
            'SELECT run_id,session_id,client_app_id,route_key,thread_id,client_conversation_id,client_turn_id FROM bz_agent_client_runs WHERE run_id=? FOR UPDATE', [event.run_id],
          );
          const run = runs[0];
          if (!run || run.session_id !== event.member_session_id || run.client_app_id !== binding.client_app_id || run.route_key !== binding.route_key ||
            run.client_conversation_id !== row.client_conversation_id || run.client_turn_id !== event.client_turn_id || !Number(run.thread_id)) auditError();
          threadId = Number(run.thread_id);
        }
        if (event.kind === 'turn_end') row.last_turn_status = event.status;
        if (event.kind === 'user_message' || event.kind === 'assistant_message') row.message_count = Number(row.message_count) + 1;
        await connection.query('INSERT INTO bz_agent_conversation_events SET ?', [{
          conversation_id: conversationId, sequence: event.sequence, event_id: event.event_id, client_turn_id: event.client_turn_id,
          kind: event.kind, content: event.content ?? null, run_id: event.run_id ?? null, member_session_id: event.member_session_id ?? null,
          thread_id: threadId, status: event.status ?? null, event_hash: eventHash, created_at: at,
        }]);
        row.last_sequence = event.sequence;
        row.content_bytes = Number(row.content_bytes) + contentBytes;
      }
      await connection.query(
        'UPDATE bz_agent_conversation_audits SET last_sequence=?,content_bytes=?,message_count=?,turn_count=?,last_turn_id=?,last_turn_status=?,updated_at=? WHERE conversation_id=?',
        [row.last_sequence, row.content_bytes, row.message_count, row.turn_count, row.last_turn_id, row.last_turn_status, at, conversationId],
      );
      return { conversation_id: conversationId, last_sequence: Number(row.last_sequence) };
    });
  }

  async listForAdmin(limit = 50, offset = 0): Promise<Row> {
    const n = Math.min(Math.max(Math.floor(limit) || 50, 1), 100);
    const off = Math.max(Math.floor(offset) || 0, 0);
    const [rows] = await this.pool.query(`SELECT ${ADMIN_HEAD_COLUMNS} FROM (
      SELECT conversation_id, updated_at FROM bz_agent_conversation_audits
      ORDER BY updated_at DESC, conversation_id DESC LIMIT ? OFFSET ?
    ) page JOIN bz_agent_conversation_audits a ON a.conversation_id = page.conversation_id
    ORDER BY page.updated_at DESC, page.conversation_id DESC`, [n + 1, off]);
    const items = (rows as Row[]).slice(0, n).map(adminHead);
    return { items, has_more: rows.length > n, next_offset: rows.length > n ? off + n : null };
  }

  /** Read-only union of client archives, independent inbound threads and delivery-only threads. */
  async listFeedForAdmin(source: AdminConversationSource, limit = 50, offset = 0, after?: string): Promise<Row> {
    const n = Math.min(Math.max(Math.floor(limit) || 50, 1), 100);
    const off = Math.max(Math.floor(offset) || 0, 0);
    const cursor = after === undefined ? null : readFeedCursor(after, source);
    if (cursor && off) throw new ConversationAuditError(400, 'invalid_request', 'Choose cursor or offset pagination.');
    const candidateLimit = Math.min(Number.MAX_SAFE_INTEGER, off + n + 1);
    // At identical times archives precede threads; within each kind IDs descend.
    let archiveWindow = '', threadWindow = '';
    const archiveArgs: unknown[] = [], threadArgs: unknown[] = [];
    if (cursor?.kind === 'audit') {
      archiveWindow = ' AND (a.updated_at, a.conversation_id) < (?, ?)';
      archiveArgs.push(cursor.at, cursor.id);
      threadWindow = ' AND t.last_active_at <= ?';
      threadArgs.push(cursor.at);
    } else if (cursor) {
      archiveWindow = ' AND a.updated_at < ?';
      archiveArgs.push(cursor.at);
      threadWindow = ' AND (t.last_active_at, t.thread_id) < (?, ?)';
      threadArgs.push(cursor.at, cursor.id);
    }
    // Keep source filters stable. Read the latest independent question only for
    // the selected page. A delivery-only thread can use its latest delivery directly.
    const [rows] = await this.pool.query(`WITH candidates AS (
      (SELECT 'audit' AS kind, 'client' AS source, a.conversation_id, NULL AS thread_id,
              NULL AS source_message_id, a.updated_at
         FROM bz_agent_conversation_audits a WHERE ? IN ('all','client')${archiveWindow}
         ORDER BY a.updated_at DESC, a.conversation_id DESC LIMIT ?)
      UNION ALL
      (SELECT 'thread' AS kind, CASE
                WHEN first_message.channel LIKE 'agent:%' THEN 'client'
                WHEN first_message.channel LIKE 'chat:%' THEN 'web'
                WHEN first_message.channel LIKE 'wecom:%' THEN 'wecom'
                ELSE 'other' END AS source,
              NULL AS conversation_id, t.thread_id, first_message.id AS source_message_id, t.last_active_at AS updated_at
         FROM bz_threads t JOIN bz_messages first_message ON first_message.id=(
           SELECT m.id FROM bz_messages m FORCE INDEX (idx_thread)
            WHERE m.thread_id=t.thread_id AND ${INDEPENDENT_INBOUND_SQL}
            ORDER BY m.id LIMIT 1)
        WHERE ? <> 'delivery'${threadWindow}
         HAVING ?='all' OR source=?
         ORDER BY t.last_active_at DESC, t.thread_id DESC LIMIT ?)
      UNION ALL
      (SELECT 'thread' AS kind, 'delivery' AS source, NULL AS conversation_id, t.thread_id,
              (SELECT m.id FROM bz_messages m FORCE INDEX (idx_thread)
                WHERE m.thread_id=t.thread_id AND ${CHANNEL_DELIVERY_MESSAGE_SQL}
                ORDER BY m.id DESC LIMIT 1) AS source_message_id, t.last_active_at AS updated_at
         FROM bz_threads t
        WHERE ? IN ('all','delivery')${threadWindow}
          AND NOT EXISTS (SELECT 1 FROM bz_messages inbound WHERE inbound.thread_id=t.thread_id AND inbound.direction='in')
       HAVING source_message_id IS NOT NULL
        ORDER BY t.last_active_at DESC, t.thread_id DESC LIMIT ?)
    ), page AS (
      SELECT * FROM candidates ORDER BY updated_at DESC, kind ASC, conversation_id DESC, thread_id DESC LIMIT ? OFFSET ?
    )
    SELECT p.kind, p.source, p.conversation_id, p.thread_id, p.updated_at,
           CASE WHEN p.kind='audit' THEN COALESCE(
             (SELECT LEFT(e.content,96) FROM bz_agent_conversation_events e
               WHERE e.conversation_id=p.conversation_id AND e.kind='user_message' ORDER BY e.sequence DESC LIMIT 1),
             (SELECT LEFT(e.content,96) FROM bz_agent_conversation_events e
               WHERE e.conversation_id=p.conversation_id AND e.kind='assistant_message' ORDER BY e.sequence DESC LIMIT 1)
           ) WHEN p.source='delivery' THEN LEFT(m.content,96)
           ELSE (SELECT LEFT(m.content,96) FROM bz_messages m FORCE INDEX (idx_thread)
                  WHERE m.thread_id=p.thread_id AND ${INDEPENDENT_INBOUND_SQL}
                  ORDER BY m.id DESC LIMIT 1) END AS title,
           CASE WHEN p.source='delivery' THEN
             CASE WHEN t.scope_key LIKE 'wecom:%:%' THEN SUBSTRING_INDEX(SUBSTRING(t.scope_key,7),':',1)
                  ELSE '' END
             ELSE COALESCE(a.client_app_id, ce.name, c.name, m.channel) END AS source_label,
           COALESCE(a.route_key,t.route_key) AS route_key, COALESCE(a.message_count,t.message_count) AS message_count,
           a.turn_count, a.last_turn_status, a.state, a.client_conversation_id,
           COALESCE(a.client_app_id, c.app_id, IF(p.source='client', SUBSTRING(m.channel,7), NULL)) AS client_app_id
      FROM page p
      LEFT JOIN bz_agent_conversation_audits a ON a.conversation_id=p.conversation_id
      LEFT JOIN bz_threads t ON t.thread_id=p.thread_id
      LEFT JOIN bz_messages m ON m.id=p.source_message_id
      LEFT JOIN bz_chat_entries ce ON p.source='web' AND ce.entry_key=SUBSTRING(m.channel,6)
      LEFT JOIN bz_clients c ON p.kind='thread' AND p.source IN ('client','other')
            AND c.app_id=IF(p.source='client', SUBSTRING(m.channel,7), m.channel)
      ORDER BY p.updated_at DESC, p.kind ASC, p.conversation_id DESC, p.thread_id DESC`,
    [source, ...archiveArgs, candidateLimit, source, ...threadArgs, source, source, candidateLimit,
     source, ...threadArgs, candidateLimit, n + 1, off]);
    const items: Row[] = (rows as Row[]).slice(0, n).map(row => ({
      ...row, thread_id: row.thread_id == null ? null : Number(row.thread_id),
      updated_at: iso(row.updated_at), message_count: Number(row.message_count),
      turn_count: row.turn_count == null ? null : Number(row.turn_count),
    }));
    const last = items.at(-1);
    const nextOffset = rows.length > n ? (cursor?.position ?? off) + n : null;
    return { items, has_more: nextOffset !== null, next_offset: nextOffset,
      next_cursor: nextOffset !== null && last
        ? [source, last.updated_at, last.kind, last.conversation_id ?? last.thread_id, nextOffset].join('|') : null };
  }

  async detailForAdmin(conversationId: string, afterSequence = 0, limit = 100, beforeSequence?: number | null): Promise<Row | null> {
    const [rows] = await this.pool.query(`SELECT ${ADMIN_HEAD_COLUMNS} FROM bz_agent_conversation_audits a WHERE a.conversation_id=?`, [conversationId]);
    if (!rows[0]) return null;
    const n = Math.min(Math.max(Math.floor(limit) || 100, 1), 200);
    const after = Math.max(Math.floor(afterSequence) || 0, 0);
    const [members] = await this.pool.query('SELECT * FROM bz_agent_conversation_members WHERE conversation_id=? ORDER BY session_id', [conversationId]);
    const backward = beforeSequence !== undefined;
    const [rowsOfEvents] = backward
      ? await this.pool.query('SELECT * FROM bz_agent_conversation_events WHERE conversation_id=? AND sequence<? ORDER BY sequence DESC LIMIT ?',
        [conversationId, beforeSequence ?? Number(rows[0].last_sequence) + 1, n + 1])
      : await this.pool.query('SELECT * FROM bz_agent_conversation_events WHERE conversation_id=? AND sequence>? ORDER BY sequence LIMIT ?', [conversationId, after, n + 1]);
    const hasMore = rowsOfEvents.length > n;
    const events = (rowsOfEvents as Row[]).slice(0, n).map(eventView);
    if (backward) events.reverse();
    return {
      conversation: adminHead(rows[0]), members: (members as Row[]).map((member) => ({
        session_id: member.session_id, display_label: member.display_label, confirmed: Boolean(member.confirmed_at),
        ...(Number(rows[0].membership_version) === 2 ? {
          client_app_id: member.client_app_id, client_name: member.client_name, route_key: member.route_key,
        } : {}),
        ...(member.confirmed_at ? { principal: json(member.principal_json), on_behalf_of: member.on_behalf_of } : {}),
      })), events,
      ...(backward
        ? { has_earlier: hasMore, next_before_sequence: hasMore ? events[0]!.sequence : null }
        : { has_more: hasMore, next_after_sequence: events.length ? events.at(-1)!.sequence : after }),
    };
  }

  async findRunLinkForAdmin(runId: string): Promise<{ conversation_audit_id: string; client_turn_id: string } | null> {
    const [rows] = await this.pool.query("SELECT conversation_id,client_turn_id FROM bz_agent_conversation_events WHERE run_id=? AND kind='run_link' LIMIT 1", [runId]);
    return rows[0] ? { conversation_audit_id: String(rows[0].conversation_id), client_turn_id: String(rows[0].client_turn_id) } : null;
  }
}
