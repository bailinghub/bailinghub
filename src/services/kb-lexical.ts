import { setImmediate as yieldTurn } from 'node:timers/promises';

export interface LexicalIndex {
  /** Estimated resident bytes, for the caller's cross-library cache budget. */
  readonly weight: number;
  search(query: string, limit: number): Array<{ index: number; score: number }>;
}

// The lexical index is optional. Never publish a truncated index as a complete one.
export const KEYWORD_ROW_LIMIT = 20_000;
const MAX_CHARS = 10_000_000;
const MAX_ROW_CHARS = 4096;
const MAX_WEIGHT = 48 * 1024 * 1024;
const K1 = 1.2;
const B = 0.75;

function chineseWords(): Intl.Segmenter | undefined {
  // Minimal ICU builds can still match Han pairs and identifiers.
  try { return new Intl.Segmenter('zh-CN', { granularity: 'word' }); }
  catch { return undefined; }
}

function terms(text: string, segmenter: Intl.Segmenter | undefined): Map<string, number> {
  const bag = new Map<string, number>();
  const add = (word: string, weight = 1): void => { bag.set(word, (bag.get(word) ?? 0) + weight); };
  for (const [token] of text.matchAll(/\p{Script=Han}+|[a-z0-9]+(?:[_.-][a-z0-9]+)*/gu)) {
    if (/^[a-z0-9]/.test(token)) {
      add(token);
      // Preserve exact error codes and dotted names, but allow partial matches.
      const parts = token.split(/[_.-]/);
      if (parts.length > 1) for (const part of parts) if (part.length > 1) add(part, 0.5);
    } else {
      if (segmenter) {
        for (const { segment } of segmenter.segment(token)) if (segment.length > 1) add(segment);
      }
      // Iterate code points so a supplementary Han character never contributes half a pair.
      let previous = '';
      for (const character of token) {
        if (previous) add('~' + previous + character, 0.35);
        previous = character;
      }
    }
  }
  return bag;
}

interface Term { head: number; count: number }

// Shared pages avoid a separate JS object or resizable array for every (term, chunk).
const PAGE_SIZE = 4096;
class Page {
  readonly row = new Uint32Array(PAGE_SIZE);
  readonly next = new Int32Array(PAGE_SIZE);
  readonly frequency = new Float64Array(PAGE_SIZE);
}

class Bm25Index implements LexicalIndex {
  constructor(
    readonly weight: number,
    private readonly segmenter: Intl.Segmenter | undefined,
    private readonly dictionary: Map<string, Term>,
    private readonly pages: Page[],
    private readonly denominator: Float64Array,
  ) {}

  search(query: string, limit: number): Array<{ index: number; score: number }> {
    if (!Number.isInteger(limit) || limit < 1 || !this.dictionary.size) return [];
    const scores = new Float64Array(this.denominator.length);
    const text = query.slice(0, MAX_ROW_CHARS).normalize('NFKC').toLowerCase().slice(0, MAX_ROW_CHARS);
    for (const [word, weight] of terms(text, this.segmenter)) {
      const term = this.dictionary.get(word);
      if (!term) continue;
      const idf = Math.log(1 + (scores.length - term.count + 0.5) / (term.count + 0.5));
      const factor = idf * Math.min(weight, 1);
      let posting = term.head;
      while (posting !== -1) {
        const page = this.pages[Math.floor(posting / PAGE_SIZE)]!;
        const offset = posting % PAGE_SIZE;
        const i = page.row[offset]!;
        const tf = page.frequency[offset]!;
        scores[i] = scores[i]! + factor * tf * (K1 + 1) / (tf + this.denominator[i]!);
        posting = page.next[offset]!;
      }
    }
    const hits: Array<{ index: number; score: number }> = [];
    for (let index = 0; index < scores.length; index++) {
      const score = scores[index]!;
      if (score > 0) hits.push({ index, score });
    }
    return hits.sort((a, b) => b.score - a.score || a.index - b.index).slice(0, limit);
  }
}

/** Row numbers address the caller's exact chunk snapshot. A null result means use vector retrieval. */
export async function buildLexicalIndex(rows: readonly { title: string; content: string }[]): Promise<LexicalIndex | null> {
  if (rows.length > KEYWORD_ROW_LIMIT) return null;
  const segmenter = chineseWords();
  const dictionary = new Map<string, Term>();
  const pages: Page[] = [];
  const lengths = new Float64Array(rows.length);
  let weight = 1024 + lengths.byteLength;
  let count = 0, characters = 0, totalLength = 0;
  let lastYield = performance.now();
  for (const [index, row] of rows.entries()) {
    if (index && (index % 64 === 0 || performance.now() - lastYield >= 5)) {
      await yieldTurn();
      lastYield = performance.now();
    }
    if (row.title.length + row.content.length + 1 > MAX_ROW_CHARS) return null;
    const text = (row.title + '\n' + row.content).normalize('NFKC').toLowerCase();
    characters += text.length;
    if (text.length > MAX_ROW_CHARS || characters > MAX_CHARS) return null;
    // Sliced JS strings can retain the underlying text. Include it in the LRU estimate.
    weight += text.length * 2;
    if (weight > MAX_WEIGHT) return null;
    let length = 0;
    for (const [word, frequency] of terms(text, segmenter)) {
      let term = dictionary.get(word);
      if (!term) {
        term = { head: -1, count: 0 };
        dictionary.set(word, term);
        weight += 192 + word.length * 2;
      }
      const offset = count % PAGE_SIZE;
      if (!offset) {
        const page = new Page();
        pages.push(page);
        weight += 512 + page.row.byteLength + page.next.byteLength + page.frequency.byteLength;
      }
      if (weight > MAX_WEIGHT) return null;
      const page = pages[pages.length - 1]!;
      page.row[offset] = index;
      page.frequency[offset] = frequency;
      page.next[offset] = term.head;
      term.head = count++;
      term.count++;
      length += frequency;
    }
    lengths[index] = length;
    totalLength += length;
  }
  const average = totalLength / rows.length || 1;
  for (let i = 0; i < lengths.length; i++) lengths[i] = K1 * (1 - B + B * lengths[i]! / average);
  return new Bm25Index(weight, segmenter, dictionary, pages, lengths);
}
