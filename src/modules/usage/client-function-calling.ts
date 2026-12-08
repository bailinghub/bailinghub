import type { UsageModelRequest } from './provider';
import type { UsageServiceConfig } from './contracts';
import { usageAssert } from './errors';
import { assertKnownFields, integer } from './validation';

const choiceModes = ['auto', 'none', 'required', 'named'] as const;
type ChoiceMode = typeof choiceModes[number];

export interface ClientFunctionCalling {
  maxTools: number;
  toolChoices: ChoiceMode[];
  parallelToolCalls: boolean;
}

export function validateClientFunctionConfig(config: UsageServiceConfig) {
  const policy = config.clientFunctionCalling;
  if (policy === undefined) return;
  assertKnownFields(policy, ['maxTools', 'toolChoices', 'parallelToolCalls'], 'clientFunctionCalling');
  usageAssert(config.purpose !== 'tool', 'USAGE_INVALID_INPUT', '客户端函数声明仅适用于对话服务。', 400);
  integer(policy.maxTools, 'clientFunctionCalling.maxTools', 1, 128);
  usageAssert(Array.isArray(policy.toolChoices) && policy.toolChoices.includes('auto')
    && policy.toolChoices.every(mode => choiceModes.includes(mode))
    && new Set(policy.toolChoices).size === policy.toolChoices.length
    && typeof policy.parallelToolCalls === 'boolean',
    'USAGE_INVALID_INPUT', '请提供已验证的工具选择模式、自动模式及并行参数能力。', 400);
}

/** Legacy employee transports pass function declarations through without a verified service profile. */
export function clientFunctionDescriptor(policy: ClientFunctionCalling | undefined, organization: boolean) {
  if (!organization) return undefined;
  return {
    supported: Boolean(policy),
    max_tools: policy?.maxTools ?? 0,
    tool_choice_modes: policy?.toolChoices ?? [],
    parallel_tool_calls: policy?.parallelToolCalls ?? false,
  };
}

export function checkClientFunctionRequest(input: UsageModelRequest, policy: ClientFunctionCalling | undefined, organization: boolean) {
  if (!organization) return;
  const parallel = input.provider_options?.parallel_tool_calls;
  if (!policy) {
    usageAssert(input.tools === undefined && input.tool_choice === undefined && parallel === undefined
      && input.messages.every(message => message.role !== 'tool' && message.tool_calls === undefined && message.tool_call_id === undefined),
      'USAGE_FORBIDDEN', '此组织凭据所选模型未启用客户端函数调用。', 403);
    return;
  }
  const tools = input.tools ?? [];
  usageAssert(tools.length <= policy.maxTools, 'USAGE_UNSUPPORTED_INPUT', '函数声明超过此模型的数量上限。', 400);
  if (parallel !== undefined) {
    usageAssert(typeof parallel === 'boolean', 'USAGE_INVALID_INPUT', 'parallel_tool_calls 应为布尔值。', 400);
    usageAssert(policy.parallelToolCalls, 'USAGE_UNSUPPORTED_INPUT', '此模型不支持 parallel_tool_calls 参数。', 400);
  }
  // Input shape (including function name and schema) is validated at the HTTP boundary.
  if (input.tool_choice === undefined) return;
  const named = typeof input.tool_choice === 'object' && input.tool_choice !== null;
  const mode = named ? 'named' : input.tool_choice as ChoiceMode;
  usageAssert(policy.toolChoices.includes(mode), 'USAGE_UNSUPPORTED_INPUT', '此模型不支持请求的工具选择模式。', 400);
  if (mode === 'required' || named) {
    usageAssert(tools.length > 0, 'USAGE_INVALID_INPUT', '要求调用函数时须随请求声明函数。', 400);
  }
  if (named) {
    const name = (input.tool_choice as { function: { name: string } }).function.name;
    usageAssert(tools.some(tool => (tool.function as { name: string }).name === name),
      'USAGE_INVALID_INPUT', '指定函数须包含在本轮的函数声明中。', 400);
  }
}
