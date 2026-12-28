import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config/config';
import type { Route } from '../contracts/types';
import type { TargetAdapter } from '../targets/adapter';
import { KNOWLEDGE_ANSWER_POLICIES, type RouteKnowledgeConfig } from '../config/route-config';
import type { KnowledgeScopePlan } from '../config/knowledge-scope';
import { permissionPreamble, sanitizeUserInput } from './context-runtime';
import { injectLlmRuntimeCredentials, type CredentialStoreLike } from './credential-resolver';
import { knowledgeCitations } from './knowledge-citations';
import { composeKnowledgeContext } from './knowledge-runtime';
import type { KnowledgeSelection } from './knowledge-selection';

export interface AnswerPreviewDeps {
  cfg: AppConfig;
  credentials: CredentialStoreLike;
  adapter: TargetAdapter;
  isPaused: () => boolean;
}

/** One retrieved set, three independent single-turn runs. No job, visitor, tools, media, delivery or end-user billing context. */
export async function previewKnowledgeAnswers(
  deps: AnswerPreviewDeps, route: Route, kn: RouteKnowledgeConfig, plan: KnowledgeScopePlan,
  selected: KnowledgeSelection, query: string, check: () => Promise<void>,
) {
  const raw = route.target_config ?? {};
  const credential = typeof raw.credential === 'string' ? raw.credential.trim() : '';
  if (!credential || deps.isPaused()) throw new Error('preview unavailable');
  const target = await injectLlmRuntimeCredentials({
    credential, model: raw.model, system_prompt: raw.system_prompt, temperature: raw.temperature,
  }, deps.cfg, deps.credentials);
  if (!target._credential_source) throw new Error('preview unavailable');
  const question = sanitizeUserInput(query);
  const preamble = permissionPreamble(route.permission);
  const started = performance.now();
  await check();
  const answers = await Promise.all(KNOWLEDGE_ANSWER_POLICIES.map(async policy => {
    const context = composeKnowledgeContext({ dispatchInput: question }, { ...kn, answer_policy: policy }, plan, selected, true);
    const start = performance.now();
    let diagnostic: Record<string, unknown> | undefined;
    try {
      const result = await deps.adapter.run({
        requestId: randomUUID(), input: [preamble, context.dispatchInput].filter(Boolean).join('\n\n'),
        userQuery: question, answerEvidence: context.answerEvidence, metadata: {}, route: null, source: 'admin:knowledge-preview',
        targetConfig: { ...target, _timeout_ms: Math.min(45_000, Number(raw.timeout_ms) || 45_000) },
        session: { sessionId: randomUUID(), isContinue: false }, profileName: deps.cfg.defaultProfile,
        projectPath: null, cfg: deps.cfg, audit(event, detail) { if (event === 'kb_answer') diagnostic = detail; },
      });
      const text = result.output.text;
      if (!result.ok || typeof text !== 'string' || !text.trim() || text.length > 64_000) throw new Error('empty answer');
      return {
        policy, ok: true as const, text, elapsed_ms: Math.round(performance.now() - start),
        model: typeof result.output.model === 'string' ? result.output.model : undefined,
        tokens: result.usage?.tokens, cost_usd: result.usage?.cost_usd,
        ...knowledgeCitations(text, context.kbRefs ?? []),
        ...(diagnostic?.local_clarification === true ? { local_clarification: true } : {}),
        ...(diagnostic && policy === 'strict' ? { gap: diagnostic.gap, accepted: diagnostic.accepted, rejected: diagnostic.rejected } : {}),
      };
    } catch {
      // Provider errors can echo the complete prompt and secrets.
      return { policy, ok: false as const, elapsed_ms: Math.round(performance.now() - start) };
    }
  }));
  await check();
  return { answers, answer_ms: Math.round(performance.now() - started) };
}
