/** Routing hints may narrow the route's authorized KBs. They never grant access to a new one. */
export interface KnowledgeScope {
  label: string;
  aliases?: string[];
  kb_ids: string[];
}

interface ScopeConfig {
  kb_ids: string[];
  scopes?: KnowledgeScope[];
}

interface ScopePart {
  query: string;
  kb_ids: string[];
  labels: string[];
}

/** Invalid stored groups must not silently opt a route back into unrestricted memory. */
export function hasKnowledgeScopes(config?: { scopes?: unknown } | null): boolean {
  const scopes = config?.scopes;
  return scopes !== undefined && (!Array.isArray(scopes) || scopes.length > 0);
}

/** Explicit evidence policies also isolate history on a single, ungrouped knowledge base. */
export function separatesKnowledgeMemory(config?: { scopes?: unknown; answer_policy?: unknown } | null): boolean {
  return hasKnowledgeScopes(config) || config?.answer_policy === 'preferred' || config?.answer_policy === 'strict';
}

export interface KnowledgeScopePlan {
  mode: 'all' | 'single' | 'union' | 'split' | 'clarify' | 'invalid';
  labels: string[];
  kb_ids: string[];
  parts: ScopePart[];
}

const MAX_QUERY = 2000;
const MAX_SCAN = MAX_QUERY * 8;
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\[\]{}<>【】〈〉〖〗〔〕`?;。]|~~~/u;
const numbered = /^(?:\d+[.)、](?!\d)|\(\d+\)|(?:#|(?:资料|引用|参考(?:资料)?|来源|source|ref(?:erence)?)\s*#?)\s*\d+\b)/iu;

function key(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ');
}

function validName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 80 || [...value].length > 40 || unsafe.test(value)) return false;
  const folded = key(value);
  return [...folded].length <= 40 && /[\p{L}\p{N}]/u.test(folded) && !unsafe.test(folded) && !numbered.test(folded);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && !!value && value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}

export function validateKnowledgeScopes(scopes: unknown, kbIds: readonly string[]): string | null {
  if (scopes === undefined || (Array.isArray(scopes) && !scopes.length)) return null;
  if (!Array.isArray(scopes) || scopes.length > 16) return 'knowledge.scopes 必须是最多 16 组的数组';
  if (!Array.isArray(kbIds) || !kbIds.length || !kbIds.every(validId)) return 'knowledge.scopes 需要有效的路由知识库';
  const allowed = new Set(kbIds);
  const owners = new Map<string, number>();
  for (const [i, scope] of scopes.entries()) {
    const path = `knowledge.scopes[${i}]`;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      Object.keys(scope).some(field => !['label', 'aliases', 'kb_ids'].includes(field))) {
      return `${path} 仅支持 label、aliases 和 kb_ids`;
    }
    if (!validName(scope.label)) return `${path}.label 须为 1..40 字的单行名称，不含引用编号或围栏`;
    if (scope.aliases !== undefined && (!Array.isArray(scope.aliases) || scope.aliases.length > 16)) {
      return `${path}.aliases 必须是最多 16 个别名的数组`;
    }
    for (const name of [scope.label, ...(scope.aliases ?? [])]) {
      if (!validName(name)) return `${path}.aliases 每项须为 1..40 字的单行名称，不含引用编号或围栏`;
      const token = key(name);
      if (owners.has(token) && owners.get(token) !== i) return `${path} 的名称或别名与其他范围重复`;
      owners.set(token, i);
    }
    const ids: unknown = scope.kb_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > allowed.size ||
      ids.some(id => !validId(id) || !allowed.has(id)) || new Set(ids).size !== ids.length) {
      return `${path}.kb_ids 必须是路由已选知识库的非空子集，组内不能重复`;
    }
  }
  return null;
}

function limited(text: string, scoped = false): string {
  // A long prompt may end with the actual question after a pasted excerpt.
  if (scoped && text.length > MAX_QUERY) {
    const head = text.slice(0, MAX_QUERY / 2 - 1).replace(/[\uD800-\uDBFF]$/, '');
    const tail = text.slice(-MAX_QUERY / 2).replace(/^[\uDC00-\uDFFF]/, '');
    return head + '\n' + tail;
  }
  return text.slice(0, MAX_QUERY).replace(/[\uD800-\uDBFF]$/, '');
}

interface Mention { scope: KnowledgeScope; start: number; end: number }
const ascii = /[a-z0-9_]/;

/** Match literal names only. An enclosing name wins, but crossed names have no clear owner. */
function mentions(scopes: KnowledgeScope[], text: string): Mention[] | null {
  const starts: Array<Mention | undefined> = [];
  for (const scope of scopes) {
    const names = new Set([scope.label, ...(scope.aliases ?? [])].map(key));
    for (const name of [...names].sort((a, b) => b.length - a.length)) {
      const left = ascii.test(name[0]!);
      const right = ascii.test(name[name.length - 1]!);
      for (let start = text.indexOf(name); start >= 0; start = text.indexOf(name, start + 1)) {
        const end = start + name.length;
        if ((left && ascii.test(text[start - 1] ?? '')) || (right && ascii.test(text[end] ?? ''))) continue;
        if ((starts[start]?.end ?? 0) < end) starts[start] = { scope, start, end };
      }
    }
  }
  const found: Mention[] = [];
  for (const next of starts) {
    if (!next) continue;
    const prev = found.at(-1);
    if (prev && prev.end > next.start) {
      if (next.end <= prev.end) continue;
      if (prev.scope !== next.scope) return null;
      prev.end = next.end;
    } else found.push(next);
  }
  return found;
}

// Limit intent checks to the immediate surroundings of a literal mention.
// Missing or contradictory positive evidence asks for clarification instead of searching everything.
const negativePrefix = /(?:并非|排除|忽略|(?:^|[ ,?。;、，！!请]|也|先|暂时|暂|就|再|都)别|无需|不(?:是|要|必|想|属于|需要|含|包括|包含)?|(?:^|[ ,])除(?:了|去)?|\b(?:not|except|exclude|without|ignore|skip|don['’]t))\s*(?:再|先)?(?:用|查|看|搜|谈|说|提及?|查询|考虑|使用|参考|关于|问|讲|讨论|搜索|涉及|the|use|search|for)?\s*["'“‘《(]*$/u;
const negativeSuffix = /^["'”’》)]*\s*(?:的|都|均)?(?:除外|不算|不考虑|先不看|(?:不用|不要|不需要)(?:查|搜|提|看|了|[ ,。;?]|$)|excluded\b)/u;
const alternative = /^\s*(?:或(?:者)?|还是|又或|or)\s*$/u;
const together = /^\s*(?:和|与|及|跟|以及|、|,|&|and)\s*$/u;

function independentClause(text: string, remainder: string): boolean {
  let end = remainder.length;
  while (end && /[\s?。;]/u.test(remainder[end - 1]!)) end--;
  const body = remainder.slice(0, end).trim();
  if (/^(?:系统|软件|平台|后台|服务|端)?\s*[呢吗]?$/u.test(body)) return false;
  if (/(?:同上|上述|也一样|前者|后者|两者|两边|\b(?:same|former|latter|both)\b)/u.test(body)) return false;
  // A full question may end in a noun or verb with the same last character as a connector.
  if (!text.endsWith('?') && /(?:和|与|到|从|跟|向|给|及|或者|后|、|,|\b(?:and|or|to|from|then))$/u.test(body)) return false;
  if (/^(?:到|至|与|跟|和|给|向|以及|然后|接着|(?:and|or|to|then)\b)/u.test(text)) return false;
  return /[\p{L}\p{N}]{2}/u.test(body);
}

function resolve(scopes: KnowledgeScope[], query: string): { groups: KnowledgeScope[]; independent: boolean } | null {
  const text = key(query);
  const matches = mentions(scopes, text);
  if (!matches) return null;
  const positive = new Set<KnowledgeScope>();
  const negative = new Set<KnowledgeScope>();
  let previous = 0, excluded = false;
  let previousScope: KnowledgeScope | undefined;
  let remainder = '';
  for (const { scope, start, end } of matches) {
    const between = text.slice(previous, start);
    if (previous && previousScope !== scope && alternative.test(between)) return null;
    const joined = previous > 0 && together.test(between);
    const trailingNegative = negativeSuffix.test(text.slice(end, end + 32));
    if (joined && trailingNegative && !excluded) return null;
    excluded = (excluded && joined) || negativePrefix.test(between.slice(-48)) || trailingNegative;
    (excluded ? negative : positive).add(scope);
    remainder += between;
    previous = end;
    previousScope = scope;
  }
  if (negative.size && (!positive.size || [...positive].some(s => negative.has(s)))) return null;
  const independent = positive.size === 1 && !negative.size && independentClause(text, remainder + text.slice(previous));
  return { groups: [...positive], independent };
}

function empty(mode: 'clarify' | 'invalid'): KnowledgeScopePlan {
  return { mode, kb_ids: [], labels: [], parts: [] };
}

function selection(ids: string[], groups: KnowledgeScope[]) {
  const allowed = new Set(groups.flatMap(g => g.kb_ids));
  return { labels: groups.map(g => g.label.trim()), kb_ids: groups.length ? ids.filter(id => allowed.has(id)) : ids };
}

export function planKnowledgeScope(cfg: ScopeConfig, query: string): KnowledgeScopePlan {
  if (validateKnowledgeScopes(cfg.scopes, cfg.kb_ids)) return empty('invalid');
  const ids = [...new Set(cfg.kb_ids)];
  const scopes = cfg.scopes ?? [];
  const singlePart = (mode: 'all' | 'single' | 'union', groups: KnowledgeScope[]): KnowledgeScopePlan => {
    const selected = selection(ids, groups);
    return { mode, ...selected, parts: [{ ...selected, query: limited(query, groups.length > 0) }] };
  };
  if (!scopes.length) return singlePart('all', []);
  if (query.length > MAX_SCAN || key(query).length > MAX_SCAN) return empty('clarify');
  const whole = resolve(scopes, query);
  if (!whole) return empty('clarify');
  if (!whole.groups.length) return singlePart('all', []);
  if (whole.groups.length === 1) return singlePart('single', whole.groups);

  // Keep cross-system questions intact unless every independent clause names its own scope.
  const clauses = (query.match(/[^?？。;；\n\r\u2028\u2029]+[?？。;；\n\r\u2028\u2029]*/gu) ?? [])
    .map(part => part.trim()).filter(Boolean);
  if (clauses.length === whole.groups.length && clauses.length <= 3) {
    const parts: ScopePart[] = [];
    for (const [i, clause] of clauses.entries()) {
      const result = resolve(scopes, clause);
      // A multi-word alias can span a line break. Never let a local match add another library.
      if (!result?.independent || result.groups[0] !== whole.groups[i]) return singlePart('union', whole.groups);
      parts.push({ ...selection(ids, result.groups), query: limited(clause, true) });
    }
    return { mode: 'split', ...selection(ids, whole.groups), parts };
  }
  return singlePart('union', whole.groups);
}

/** Do not echo query text, caller-provided labels or internal identifiers into a citation. */
export function knowledgeSourceLabel(cfg: ScopeConfig, kbId: string, labels: string[]): string | undefined {
  if (!cfg.scopes?.length || validateKnowledgeScopes(cfg.scopes, cfg.kb_ids)) return undefined;
  const owners = cfg.scopes.filter(g => g.kb_ids.includes(kbId)).map(g => g.label.trim());
  if (!labels.length) return owners.length === 1 ? owners[0] : undefined;
  return owners.filter(name => labels.includes(name)).join('、') || undefined;
}
