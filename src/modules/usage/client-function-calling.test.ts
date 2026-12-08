import assert from 'node:assert/strict';
import test from 'node:test';
import type { UsageServiceConfig } from './contracts';
import { checkClientFunctionRequest, clientFunctionDescriptor, validateClientFunctionConfig } from './client-function-calling';
import { normalizeModelRequest } from './provider';

const policy = { maxTools: 1, toolChoices: ['auto' as const], parallelToolCalls: false };
const config: UsageServiceConfig = { model: 'synthetic', credential: 'test', providerScope: 'test', maxInputBytes: 4096,
  maxOutputTokens: 256, timeoutMs: 5000, purpose: 'chat', clientFunctionCalling: policy };
const fn = { type: 'function', function: { name: 'read_sample' } };
const prompt = { operation_id: 'test', messages: [{role: 'user', content: 'Read sample.'}] };

test('organization function configuration validates quantity, capability modes and service purpose', () => {
  validateClientFunctionConfig(config);
  validateClientFunctionConfig({ ...config, clientFunctionCalling: undefined });
  for (const invalid of [null, {}, { ...policy, maxTools: 0 }, { ...policy, maxTools: 129 }, { ...policy, maxTools: 1.5 },
    { ...policy, toolChoices: ['none'] }, { ...policy, toolChoices: ['auto', 'unexpected'] },
    { ...policy, toolChoices: ['auto', 'auto'] }, { ...policy, parallelToolCalls: 1 }, { ...policy, unknown: true }]) {
    assert.throws(() => validateClientFunctionConfig({ ...config, clientFunctionCalling: invalid } as UsageServiceConfig), {code:'USAGE_INVALID_INPUT'});
  }
  assert.throws(() => validateClientFunctionConfig({ ...config, purpose:'tool' }), {code:'USAGE_INVALID_INPUT'});
});

test('the configured organization limit preserves the existing employee transport on the same service', () => {
  const input = normalizeModelRequest({...prompt, tools:[fn, { type:'function', function:{name:'second'} }], tool_choice:'required'});
  assert.equal(clientFunctionDescriptor(policy, false), undefined);
  assert.doesNotThrow(() => checkClientFunctionRequest(input, policy, false));
  assert.throws(() => checkClientFunctionRequest(input, policy, true), {code:'USAGE_UNSUPPORTED_INPUT'});
});

test('OpenAI client may omit content on a tool-only assistant message and omit parameters on a parameterless function', () => {
  const call = { id: 'a', type:'function', function:{name:'read_sample', arguments:'{}'} };
  const input = normalizeModelRequest({...prompt, tools:[fn], messages:[...prompt.messages,
    {role:'assistant', tool_calls:[call]}, {role:'tool', tool_call_id:'a', content:'sample'}]});
  checkClientFunctionRequest(input, policy, true);
  for (const index of [-1, '0', 0.5]) {
    assert.throws(() => normalizeModelRequest({...prompt, messages: [
      { role: 'assistant', content: null, tool_calls: [{ ...call, index }] },
    ]}), {code:'USAGE_INVALID_INPUT'});
  }
  assert.throws(() => normalizeModelRequest({...prompt, tool_choice:['auto']}), {code:'USAGE_UNSUPPORTED_INPUT'});
});
