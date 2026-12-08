import { dt, rowChatEntry, rowPageContext } from '../../core/config/config-codec';
import type { PageRule } from '../../core/platform/pagecontext';
import type { ChatEntry, JobRating } from '../../core/contracts/types';

/** A concurrent save changed the billing policy used for the authorization check. */
export class ChatEntryChangedError extends Error {}

export class ChatConfigRepository {
  constructor(private readonly poolOf: () => any) {}

  private get pool(): any { return this.poolOf(); }

  async list(): Promise<ChatEntry[]> {
    const [rows] = await this.pool.query('SELECT * FROM bz_chat_entries ORDER BY name');
    return (rows as any[]).map(rowChatEntry);
  }

  async get(entryKey: string): Promise<ChatEntry | null> {
    const [rows] = await this.pool.query('SELECT * FROM bz_chat_entries WHERE entry_key=? LIMIT 1', [entryKey]);
    return rows[0] ? rowChatEntry(rows[0]) : null;
  }

  async upsert(e: ChatEntry, expected?: Pick<ChatEntry, 'billing'>): Promise<void> {
    await this.writeEntry(e, true, expected);
  }

  /** Insert-only variant for ownership-sensitive bootstrap flows. */
  async create(e: ChatEntry): Promise<void> {
    await this.writeEntry(e, false);
  }

  private async writeEntry(e: ChatEntry, updateExisting: boolean, expected?: Pick<ChatEntry, 'billing'>): Promise<void> {
    const fields = ['name', 'route_key', 'enabled', 'allowed_origins', 'rate_limit_per_min', 'ticket_client', 'billing',
      'bucket', 'title', 'greeting', 'color', 'appearance', 'description'];
    const values = [e.name, e.route_key, e.enabled ? 1 : 0, JSON.stringify(e.allowed_origins ?? []), e.rate_limit_per_min,
      e.ticket_client ?? null, e.billing ? JSON.stringify(e.billing) : null, e.bucket ?? null, e.title ?? null,
      e.greeting ?? null, e.color ?? null, e.appearance && Object.keys(e.appearance).length ? JSON.stringify(e.appearance) : null,
      e.description ?? null];
    if (expected) {
      const [result] = await this.pool.query(
        `UPDATE bz_chat_entries SET ${fields.map(field => field + '=?').join(',')},updated_at=? WHERE entry_key=? AND billing <=> CAST(? AS JSON)`,
        [...values, dt(), e.entry_key, expected.billing ? JSON.stringify(expected.billing) : null],
      );
      if (!result.affectedRows) throw new ChatEntryChangedError();
      return;
    }
    const columns = ['entry_key', ...fields, 'created_at', 'updated_at'];
    const updates = [...fields, 'updated_at'].map(field => `${field}=VALUES(${field})`);
    await this.pool.query(
      `INSERT INTO bz_chat_entries (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})` +
        (updateExisting ? ' ON DUPLICATE KEY UPDATE ' + updates.join(',') : ''),
      [e.entry_key, ...values, dt(), dt()],
    );
  }

  async delete(entryKey: string, expected?: Pick<ChatEntry, 'billing'>): Promise<void> {
    const [result] = await this.pool.query('DELETE FROM bz_chat_entries WHERE entry_key=?' +
      (expected ? ' AND billing <=> CAST(? AS JSON)' : ''),
      expected ? [entryKey, expected.billing ? JSON.stringify(expected.billing) : null] : [entryKey]);
    if (expected && !result.affectedRows) throw new ChatEntryChangedError();
  }

  async listPageContexts(entryKey: string): Promise<PageRule[]> {
    const [rows] = await this.pool.query(
      'SELECT * FROM bz_page_contexts WHERE entry_key=? ORDER BY priority DESC, id ASC', [entryKey],
    );
    return (rows as any[]).map(rowPageContext);
  }

  async upsertPageContext(r: PageRule): Promise<number> {
    if (r.id) {
      await this.pool.query(
        'UPDATE bz_page_contexts SET url_pattern=?,page_key=?,page_name=?,description=?,kb_tag=?,priority=?,enabled=?,updated_at=? WHERE id=? AND entry_key=?',
        [r.url_pattern, r.page_key ?? null, r.page_name ?? null, r.description ?? null, r.kb_tag ?? null, Number(r.priority) || 0, r.enabled === false ? 0 : 1, dt(), r.id, r.entry_key],
      );
      return r.id;
    }
    const [res]: any = await this.pool.query(
      'INSERT INTO bz_page_contexts (entry_key,url_pattern,page_key,page_name,description,kb_tag,priority,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [r.entry_key, r.url_pattern, r.page_key ?? null, r.page_name ?? null, r.description ?? null, r.kb_tag ?? null, Number(r.priority) || 0, r.enabled === false ? 0 : 1, dt(), dt()],
    );
    return Number(res?.insertId ?? 0);
  }

  async deletePageContext(id: number, entryKey: string): Promise<void> {
    await this.pool.query('DELETE FROM bz_page_contexts WHERE id=? AND entry_key=?', [id, entryKey]);
  }

  async upsertJobRating(r: Omit<JobRating, 'created_at' | 'updated_at'>): Promise<void> {
    await this.pool.query(
      'INSERT INTO bz_job_ratings (job_id,entry_key,visitor_id,rating,comment,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ' +
        'ON DUPLICATE KEY UPDATE rating=VALUES(rating),comment=VALUES(comment),updated_at=VALUES(updated_at)',
      [r.job_id, r.entry_key, r.visitor_id, r.rating, r.comment ?? null, dt(), dt()],
    );
  }

  /** 评价列表（带问题/回答摘要，控制台运营用）。entryKey 可选过滤。 */
  async listJobRatings(entryKey?: string, limit = 50): Promise<Array<JobRating & { question?: string; reply?: string }>> {
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const where = entryKey ? 'WHERE r.entry_key=?' : '';
    const [rows] = await this.pool.query(
      `SELECT r.*, j.input_preview AS question, LEFT(JSON_UNQUOTE(JSON_EXTRACT(j.result,'$.text')),300) AS reply ` +
        `FROM bz_job_ratings r LEFT JOIN bz_jobs j ON j.job_id=r.job_id ${where} ORDER BY r.updated_at DESC LIMIT ${n}`,
      entryKey ? [entryKey] : [],
    );
    return (rows as any[]).map((x) => ({
      job_id: x.job_id, entry_key: x.entry_key, visitor_id: x.visitor_id, rating: x.rating,
      comment: x.comment ?? undefined, question: x.question ?? undefined, reply: x.reply ?? undefined,
      created_at: new Date(x.created_at).toISOString(), updated_at: new Date(x.updated_at).toISOString(),
    }));
  }
}
