import type { KnowledgeReference } from '../contracts/types';

/** Parse only the numbered markers in prose. Preserve code, escapes, image descriptions and links. */
function mapMarkers(text: string, visit: (marker: string, numbers: number[]) => string): string {
  let fence = '';
  return text.split('\n').map(line => {
    if (fence) {
      if (line.trim().startsWith(fence)) fence = '';
      return line;
    }
    const start = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (start) { fence = start[1]!; return line; }
    return line.replace(/`+[^`\n]*`+|(?<![!\\])\[(\d{1,6}(?:[ \t]*[,，、][ \t]*\d{1,6}){0,19})\](?!\(|:)/gu,
      (marker: string, body: string | undefined) => body === undefined ? marker : visit(marker, body.split(/[,，、]/u).map(Number)));
  }).join('\n');
}

export function neutralizeKnowledgeMarkers(text: string): string {
  return mapMarkers(text, marker => '［' + marker.slice(1, -1) + '］');
}

export function withoutHistoricalCitations(text: string): string {
  return mapMarkers(text, () => '');
}

/** A marker is evidence of a citation, not a claim that the cited document entails the answer. */
export function knowledgeCitations(text: string, refs: readonly Pick<KnowledgeReference, 'seq'>[]): { cited: number[]; invalid: number[] } {
  const counts = new Map<number, number>();
  for (const ref of refs) counts.set(ref.seq, (counts.get(ref.seq) ?? 0) + 1);
  const cited = new Set<number>();
  const invalid = new Set<number>();
  mapMarkers(text, (marker, numbers) => {
    for (const seq of numbers) {
      if (seq > 0 && counts.get(seq) === 1) cited.add(seq);
      else if (invalid.size < 20) invalid.add(seq);
    }
    return marker;
  });
  return { cited: [...cited], invalid: [...invalid] };
}

export function chatKnowledgeReferences(text: string, refs: KnowledgeReference[] | undefined, history = false) {
  if (!refs?.length) return {};
  const { cited, invalid } = knowledgeCitations(text, refs);
  return {
    references: refs.map(r => ({
      seq: r.seq, title: r.title, score: r.score, cited: cited.includes(r.seq),
      ...(r.source_label ? { source_label: r.source_label } : {}),
      ...(!history ? { snippet: r.snippet } : {}),
    })),
    ...(invalid.length ? { invalid_citations: invalid } : {}),
  };
}
