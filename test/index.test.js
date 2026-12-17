import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  apply, normalizeConfig, normalizeBackupModels, classifyFailure, evaluateCard, isContentChunk,
  normalizeBypassModel, planCard, parseBypassAnswers, parseBypassFailure, redactSecrets, buildDialogContext,
} from '../index.js';

// Keep the suite independent from the live desktop profile's saved overrides.
process.env.DSH_PROFILE_DIR = path.join(os.tmpdir(), `dsh-auto-watch-unit-${process.pid}`);
let setupCounter = 0;

const finishError = (code, message = code) => ({ type: 'finish', reason: { kind: 'error', failure: { code, message } } });
const finishOk = () => ({ type: 'finish', reason: { kind: 'completed' } });
const text = (t) => ({ type: 'text-delta', text: t });

async function* gen(chunks) {
  for (const c of chunks) yield c;
}

async function collect(iterable) {
  const out = [];
  for await (const c of iterable) out.push(c);
  return out;
}

function baseConfig(over = {}) {
  return {
    enabled: true,
    autoAnswer: true,
    idleTimeoutMs: 500,
    sameModelRetries: 1,
    backupModels: [],
    loopRetries: 1,
    retryBackoffMs: 1,
    cooldownMs: 50,
    actionBudgetPerMinute: 20,
    maxAutoAnswersPerMinute: 3,
    auditFile: '',
    ...over,
  };
}

function setup(over = {}, adapterImpl) {
  // Every setup gets a clean profile directory: tests must not inherit
  // mode/overrides persisted by an earlier setup in the same process.
  process.env.DSH_PROFILE_DIR = path.join(os.tmpdir(), `dsh-auto-watch-unit-${process.pid}-${++setupCounter}`);
  const state = {
    handlers: new Map(),
    commands: new Map(),
    adapterCalls: [],
    logs: [],
    adapterImpl,
    selected: [],
  };
  const agent = {
    id: 's1',
    session: { id: 's1' },
    model: {
      current: () => ({ provider: 'p1', model: 'm1' }),
      select: (sel) => { state.selected.push(sel); },
    },
  };
  const ctx = {
    on(event, fn) { state.handlers.set(event, fn); return () => {}; },
    effect(fn) { const d = fn(); if (typeof d === 'function') state.disposers.push(d); },
    get(name) {
      if (name === 'commands') {
        return { register(def) { state.commands.set(def.name, def); return () => {}; } };
      }
      return undefined;
    },
    llm: {
      adapterStream(options) {
        state.adapterCalls.push(options);
        if (!state.adapterImpl) throw new Error('no adapterImpl configured');
        return state.adapterImpl(options);
      },
    },
    logger: { info: (m) => state.logs.push(m), warn: (m) => state.logs.push(`WARN ${m}`) },
    agents: { get: (id) => (id === 's1' ? agent : undefined) },
  };
  apply(ctx, baseConfig(over));
  return { state, agent, ctx };
}

function watchHandler(state) {
  const h = state.handlers.get('llm/stream');
  assert.equal(typeof h, 'function', 'llm/stream handler registered');
  return h;
}

function streamOptions(over = {}) {
  return {
    sessionId: 's1', provider: 'p1', model: 'm1', reasoningEffort: 'high',
    signal: new AbortController().signal, maxTokens: 1000, ...over,
  };
}

test('normalizeBackupModels trims, drops invalid entries, dedupes and keeps at most three in order', () => {
  const routes = normalizeBackupModels([
    { provider: ' p1 ', model: ' m1 ' },
    { provider: 'p2', model: 'org/model-x' },
    { provider: 'p1', model: 'm1' },
    { provider: '', model: 'x' },
    { provider: 'p', model: 42 },
    null,
    { provider: 'p3', model: 'm3' },
    { provider: 'p4', model: 'm4' },
  ]);
  assert.deepEqual(routes, [
    { provider: 'p1', model: 'm1' },
    { provider: 'p2', model: 'org/model-x' },
    { provider: 'p3', model: 'm3' },
  ]);
  assert.deepEqual(normalizeBackupModels('not-an-array'), []);
});

test('normalizeConfig bounds values and normalizes backup models', () => {
  const c = normalizeConfig({ enabled: false, autoAnswer: false, idleTimeoutMs: 1, sameModelRetries: 99, backupModels: [{ provider: 'p', model: 'm' }, { provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' }, { provider: 'p4', model: 'm4' }], maxAutoAnswersPerMinute: -5, loopRetries: -2 });
  assert.equal(c.enabled, false);
  assert.equal(c.autoAnswer, false);
  assert.equal(c.idleTimeoutMs, 10);
  assert.equal(c.sameModelRetries, 5);
  assert.equal(c.loopRetries, 0);
  assert.equal(c.maxAutoAnswersPerMinute, 0);
  assert.deepEqual(c.fallbackRoutes, [
    { provider: 'p', model: 'm' },
    { provider: 'p2', model: 'm2' },
    { provider: 'p3', model: 'm3' },
  ]);
  // Defaults: both switches on, no backups.
  const d = normalizeConfig({});
  assert.equal(d.enabled, true);
  assert.equal(d.autoAnswer, true);
  assert.deepEqual(d.fallbackRoutes, []);
});

test('classifyFailure is conservative', () => {
  assert.equal(classifyFailure('CONTENT_REFUSED', 'no'), 'never');
  assert.equal(classifyFailure('ABORTED', 'user cancelled'), 'never');
  assert.equal(classifyFailure('UNKNOWN', 'maximum context length exceeded'), 'never');
  assert.equal(classifyFailure('RATE_LIMIT', 'slow down'), 'transient');
  assert.equal(classifyFailure('CUSTOM', 'read ECONNRESET'), 'transient');
  assert.equal(classifyFailure('CUSTOM', 'request timed out'), 'transient');
  assert.equal(classifyFailure('AUTH', 'bad key'), 'switch');
  assert.equal(classifyFailure('CUSTOM', 'insufficient balance 余额不足'), 'switch');
  assert.equal(classifyFailure('CUSTOM', 'Insufficient Balance'), 'switch');
  assert.equal(classifyFailure('CUSTOM', '账户已欠费'), 'switch');
  assert.equal(classifyFailure('CUSTOM', '连接错误，请稍后重试'), 'transient');
  assert.equal(classifyFailure('CUSTOM', 'fetch failed'), 'transient');
  assert.equal(classifyFailure('SOMETHING_NEW', 'unexplained weirdness'), null);
});

test('isContentChunk mirrors DSH visibility: whitespace and protocol frames are not content', () => {
  // Real visible output.
  assert.equal(isContentChunk(text('hi')), true);
  assert.equal(isContentChunk({ type: 'reasoning-delta', text: 'hmm' }), true);
  assert.equal(isContentChunk({ type: 'block-end', index: 0, block: { type: 'text', text: 'answer' } }), true);
  assert.equal(isContentChunk({ type: 'block-end', index: 1, block: { type: 'reasoning', text: 'plan' } }), true);
  // Whitespace-only text/reasoning is provider noise (DSH sends a lone " "
  // before failures); it must never turn a retryable failure into "output".
  assert.equal(isContentChunk({ type: 'text-delta', text: '' }), false);
  assert.equal(isContentChunk({ type: 'text-delta', text: ' ' }), false);
  assert.equal(isContentChunk({ type: 'text-delta', text: ' \n\t ' }), false);
  assert.equal(isContentChunk({ type: 'reasoning-delta', text: ' \n' }), false);
  assert.equal(isContentChunk({ type: 'block-end', index: 0, block: { type: 'text', text: ' ' } }), false);
  assert.equal(isContentChunk({ type: 'block-end', index: 1, block: { type: 'reasoning', text: '\n' } }), false);
  assert.equal(isContentChunk({ type: 'block-end' }), false);
  // Protocol/control frames are not content.
  assert.equal(isContentChunk({ type: 'tool-call-delta', name: 'bash', argumentsDelta: '{}' }), false);
  assert.equal(isContentChunk({ type: 'block-start', index: 2, blockType: 'text' }), false);
  assert.equal(isContentChunk({ type: 'block-start', index: 2, blockType: 'reasoning' }), false);
  assert.equal(isContentChunk({ type: 'block-start', index: 2, blockType: 'tool-call' }), false);
  assert.equal(isContentChunk({ type: 'block-end', index: 2, block: { type: 'tool-call', id: 't1' } }), false);
  assert.equal(isContentChunk({ type: 'usage', tokens: 5 }), false);
  assert.equal(isContentChunk(finishOk()), false);
  assert.equal(isContentChunk({ type: 'some-new-frame' }), false);
  // Other content blocks are visible to the reader at their boundaries (DSH behavior).
  assert.equal(isContentChunk({ type: 'block-start', index: 3, blockType: 'image' }), true);
  assert.equal(isContentChunk({ type: 'block-end', index: 3, block: { type: 'image' } }), true);
});

test('evaluateCard picks the recommended option, otherwise the first option', () => {
  const cfg = normalizeConfig(baseConfig());
  const request = {
    questions: [
      { id: 'q1', question: '模型响应超时，是否重试？', options: [{ label: '取消' }, { label: '重试 (Recommended)' }, { label: '别的' }] },
      { id: 'q2', header: '下一步', question: '接下来怎么做？', options: [{ label: '继续' }, { label: '停止（推荐）' }] },
      { id: 'q3', question: '选一个', options: [{ label: '甲' }, { label: '乙', recommended: true }] },
      { id: 'q4', question: '没有推荐标记', options: [{ label: '第一项' }, { label: '第二项' }] },
    ],
  };
  assert.deepEqual(evaluateCard(request, cfg), {
    answers: [
      { id: 'q1', selected: ['重试 (Recommended)'] },
      { id: 'q2', selected: ['停止（推荐）'] },
      { id: 'q3', selected: ['乙'] },
      { id: 'q4', selected: ['第一项'] },
    ],
  });
});

test('evaluateCard skips risky, special, multi-select and free-text cards', () => {
  const cfg = normalizeConfig(baseConfig());
  assert.deepEqual(evaluateCard({ questions: [{ id: 'q', question: '是否删除该目录并继续？', options: [{ label: '继续' }, { label: '取消' }] }] }, cfg), { skip: 'risk-keyword' });
  assert.deepEqual(evaluateCard({ questions: [{ id: 'q', question: '继续？', intent: { kind: 'approval' }, options: [{ label: '继续' }, { label: '取消' }] }] }, cfg), { skip: 'special-intent' });
  assert.deepEqual(evaluateCard({ questions: [{ id: 'q', question: '继续？', multiSelect: true, options: [{ label: '继续' }] }] }, cfg), { skip: 'multi-select' });
  assert.deepEqual(evaluateCard({ questions: [{ id: 'q', question: '继续？' }] }, cfg), { skip: 'no-options' });
  assert.deepEqual(evaluateCard({ questions: [{ id: 'q', question: '继续？', options: [] }] }, cfg), { skip: 'no-options' });
  assert.deepEqual(evaluateCard({ questions: [null] }, cfg), { skip: 'bad-question' });
  assert.deepEqual(evaluateCard({}, cfg), { skip: 'no-questions' });
  // all-or-nothing: one unsafe question poisons the whole card
  assert.deepEqual(evaluateCard({ questions: [
    { id: 'a', question: '继续？', options: [{ label: '继续' }, { label: '取消' }] },
    { id: 'b', question: '确认付款吗？', options: [{ label: '继续' }, { label: '取消' }] },
  ] }, cfg), { skip: 'risk-keyword' });
});

test('same-model transient retry succeeds via direct adapter stream', async () => {
  let adapterCalls = 0;
  const { state } = setup({ sameModelRetries: 1, retryBackoffMs: 1 }, async function* () {
    adapterCalls++;
    yield text('recovered');
    yield finishOk();
  });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), () => gen([finishError('SERVER', 'upstream 500')])));
  assert.equal(adapterCalls, 1);
  assert.deepEqual(out.map((c) => c.type), ['text-delta', 'finish']);
  assert.equal(out[0].text, 'recovered');
  assert.equal(out[1].reason.kind, 'completed');
  assert.equal(state.adapterCalls[0].provider, 'p1');
  assert.equal(state.adapterCalls[0].model, 'm1');
  assert.equal(state.adapterCalls[0].reasoningEffort, 'high');
});

test('auth failure fails over immediately, strips reasoningEffort, persists model selection', async () => {
  const seen = [];
  const { state, agent } = setup({ sameModelRetries: 3, backupModels: [{ provider: 'p2', model: 'org/m-2' }, { provider: 'p3', model: 'm3' }] }, async function* (options) {
    seen.push(options);
    yield text('from fallback');
    yield finishOk();
  });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), () => gen([finishError('AUTH', 'invalid key')])));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].provider, 'p2');
  assert.equal(seen[0].model, 'org/m-2');
  assert.equal('reasoningEffort' in seen[0], false);
  assert.deepEqual(state.selected, [{ provider: 'p2', model: 'org/m-2' }]);
  assert.equal(out.at(-1).type, 'finish');
  assert.equal(out.at(-1).reason.kind, 'completed');
  const status = await state.commands.get('watch').handler({ rawInput: 'status', agent });
  assert.match(status.text, /模型切换|model-switch-persisted|运行中/);
  const log = await state.commands.get('watch').handler({ rawInput: 'log 20', agent });
  assert.match(log.text, /model-switch-persisted/);
  assert.match(log.text, /failover/);
});

test('never retries after any content was already yielded', async () => {
  let called = 0;
  const { state } = setup({ sameModelRetries: 3, backupModels: [{ provider: 'p2', model: 'm2' }] }, async function* () {
    called++;
    yield text('should not happen');
  });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), () => gen([text('partial answer'), finishError('SERVER', 'cut mid-stream')])));
  assert.equal(called, 0);
  assert.equal(out.filter((c) => c.type === 'text-delta').length, 1);
  assert.equal(out.at(-1).reason.kind, 'error');
  assert.equal(out.at(-1).reason.failure.code, 'SERVER');
});

test('overloaded failure after only whitespace output retries, then fails over and persists the backup', async () => {
  const overloaded = () => gen([
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: ' ' },
    { type: 'block-end', index: 0, block: { type: 'text', text: ' ' } },
    { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
    finishError('PI_AI_ERROR', 'server_error: Our servers are currently overloaded. Please try again later.'),
  ]);
  const { state, agent } = setup({
    sameModelRetries: 1,
    retryBackoffMs: 1,
    cooldownMs: 5000,
    backupModels: [{ provider: 'backup-provider', model: 'gpt-6.3-astra' }, { provider: 'p3', model: 'm3' }],
  }, async function* (options) {
    if (options.provider === 'backup-provider') {
      yield text('backup answered');
      yield finishOk();
      return;
    }
    yield finishError('PI_AI_ERROR', 'server_error: Our servers are currently overloaded. Please try again later.');
  });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), overloaded));

  // Initial host attempt + one same-model retry + the first backup route.
  assert.deepEqual(state.adapterCalls.map((c) => `${c.provider}/${c.model}`), ['p1/m1', 'backup-provider/gpt-6.3-astra']);
  assert.equal(state.adapterCalls[0].reasoningEffort, 'high');
  assert.equal('reasoningEffort' in state.adapterCalls[1], false);
  assert.deepEqual(state.selected, [{ provider: 'backup-provider', model: 'gpt-6.3-astra' }]);
  assert.equal(out.filter((c) => c.type === 'text-delta' && c.text.trim()).map((c) => c.text).join(''), 'backup answered');
  assert.equal(out.at(-1).reason.kind, 'completed');
  const log = await state.commands.get('watch').handler({ rawInput: 'log 20', agent });
  assert.match(log.text, /retry-same/);
  assert.match(log.text, /failover/);
  assert.match(log.text, /model-switch-persisted/);
  assert.doesNotMatch(log.text, /gave-up-after-output/);
});

test('content error passes through and never classifies further', async () => {
  let called = 0;
  const { state } = setup({ sameModelRetries: 3, backupModels: [{ provider: 'p2', model: 'm2' }] }, async function* () {
    called++;
  });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), () => gen([finishError('CONTENT_REFUSED', 'policy')])));
  assert.equal(called, 0);
  assert.equal(out.length, 1);
  assert.equal(out[0].reason.failure.code, 'CONTENT_REFUSED');
});

test('watchdog turns a silent stream into a retryable failure', async () => {
  let adapterCalls = 0;
  const { state } = setup({ idleTimeoutMs: 30, sameModelRetries: 1, retryBackoffMs: 1 }, async function* () {
    adapterCalls++;
    yield text('fast retry');
    yield finishOk();
  });
  const h = watchHandler(state);
  const primary = (async function* () {
    // never yields; simulates a hung stream
    await new Promise(() => {});
  })();
  const out = await collect(h(streamOptions(), () => primary));
  assert.equal(adapterCalls, 1);
  assert.equal(out[0].text, 'fast retry');
  assert.equal(out.at(-1).reason.kind, 'completed');
});

test('watchdog after whitespace-only frames still retries the same model', async () => {
  let adapterCalls = 0;
  const { state, agent } = setup({ idleTimeoutMs: 30, sameModelRetries: 1, retryBackoffMs: 1 }, async function* () {
    adapterCalls++;
    yield text('recovered after stall');
    yield finishOk();
  });
  const h = watchHandler(state);
  const primary = (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: ' ' };
    // Then hang without a finish chunk. The lone space above is not output,
    // so the watchdog must still retry the same model.
    await new Promise(() => {});
  })();
  const out = await collect(h(streamOptions(), () => primary));
  assert.equal(adapterCalls, 1);
  assert.equal(state.adapterCalls[0].provider, 'p1');
  assert.equal(out.find((c) => c.type === 'text-delta' && c.text.includes('recovered')).text, 'recovered after stall');
  assert.equal(out.at(-1).reason.kind, 'completed');
  const log = await state.commands.get('watch').handler({ rawInput: 'log 20', agent });
  assert.match(log.text, /WATCHDOG_IDLE/);
  assert.match(log.text, /retry-same/);
  assert.doesNotMatch(log.text, /gave-up-after-output/);
});

test('watchdog failure is surfaced when no retry remains', async () => {
  const { state } = setup({ idleTimeoutMs: 25, sameModelRetries: 0, backupModels: [] });
  const h = watchHandler(state);
  const primary = (async function* () { await new Promise(() => {}); })();
  const out = await collect(h(streamOptions(), () => primary));
  assert.equal(out.length, 1);
  assert.equal(out[0].reason.failure.code, 'WATCHDOG_IDLE');
});

test('budget stops the chain before exhausting more candidates', async () => {
  const { state, agent } = setup({ sameModelRetries: 0, backupModels: [{ provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' }], actionBudgetPerMinute: 1 }, async function* () {
    yield finishError('QUOTA', '余额不足');
  });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), () => gen([finishError('RATE_LIMIT', '429')])));
  assert.equal(state.adapterCalls.length, 1);
  assert.equal(out.at(-1).reason.failure.code, 'QUOTA');
  const log = await state.commands.get('watch').handler({ rawInput: 'log 20', agent });
  assert.match(log.text, /budget-exhausted/);
});

test('all candidates exhausted returns the last error chunk', async () => {
  let n = 0;
  const { state } = setup({ sameModelRetries: 0, backupModels: [{ provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' }] }, async function* (options) {
    n++;
    yield finishError('SERVER', `down ${options.provider}`);
  });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), () => gen([finishError('SERVER', 'down p1')])));
  assert.equal(n, 2);
  assert.equal(out.at(-1).reason.failure.code, 'SERVER');
  assert.equal(out.at(-1).reason.failure.message, 'down p3');
});

test('cooldown skips a recently failed fallback candidate', async () => {
  const seen = [];
  let first = true;
  const { state } = setup({ sameModelRetries: 0, backupModels: [{ provider: 'p2', model: 'm2' }, { provider: 'p3', model: 'm3' }], cooldownMs: 5000 }, async function* (options) {
    seen.push(`${options.provider}`);
    if (options.provider === 'p2') yield finishError('SERVER', 'p2 down');
    else { yield text('ok'); yield finishOk(); }
  });
  const h = watchHandler(state);
  await collect(h(streamOptions(), () => gen([finishError('SERVER', 'p1 down')])));
  assert.deepEqual(seen, ['p2', 'p3']);
  seen.length = 0;
  await collect(h(streamOptions(), () => gen([finishError('SERVER', 'p1 down')])));
  assert.deepEqual(seen, ['p3']);
});

test('aborted parent signal returns an aborted finish without retry', async () => {
  let adapterCalls = 0;
  const { state } = setup({ sameModelRetries: 2 }, async function* () { adapterCalls++; yield text('x'); });
  const h = watchHandler(state);
  const ac = new AbortController();
  ac.abort();
  const out = await collect(h(streamOptions({ signal: ac.signal }), () => gen([finishError('SERVER', 'x')])));
  assert.equal(adapterCalls, 0);
  assert.equal(out.length, 1);
  assert.equal(out[0].reason.failure.code, 'ABORTED');
});

test('question cards auto-answer only when the switch is on and budget permits', async () => {
  const { state, agent } = setup({ autoAnswer: true, maxAutoAnswersPerMinute: 1 });
  const h = state.handlers.get('user-questions/request');
  const safe = { agent, questions: [{ id: 'q1', question: '请求超时，是否重试？', options: [{ label: '取消' }, { label: '重试 (Recommended)' }] }] };
  let nextCalls = 0;
  const next = async () => { nextCalls++; return { sentinel: 'human' }; };
  assert.deepEqual(await h(safe, next), { answers: [{ id: 'q1', selected: ['重试 (Recommended)'] }] });
  assert.equal(nextCalls, 0);
  // second safe card in the same minute exceeds maxAutoAnswersPerMinute=1
  assert.deepEqual(await h(safe, next), { sentinel: 'human' });
  assert.equal(nextCalls, 1);
  // risky card always passes through
  const risky = { agent, questions: [{ id: 'q2', question: '允许删除所有文件吗？', options: [{ label: '继续' }] }] };
  assert.deepEqual(await h(risky, next), { sentinel: 'human' });
  // approval intent passes through
  const approval = { agent, questions: [{ id: 'q3', question: '继续？', intent: { kind: 'plan-review' }, options: [{ label: '继续' }] }] };
  assert.deepEqual(await h(approval, next), { sentinel: 'human' });
});

test('autoAnswer off passes every card through', async () => {
  const { state, agent } = setup({ autoAnswer: false });
  const h = state.handlers.get('user-questions/request');
  let nextCalls = 0;
  const out = await h({ agent, questions: [{ id: 'q', question: '重试？', options: [{ label: '重试' }] }] }, async () => { nextCalls++; return { sentinel: 'human' }; });
  assert.deepEqual(out, { sentinel: 'human' });
  assert.equal(nextCalls, 1);
});

test('disabled master switch passes every card through', async () => {
  const { state, agent } = setup({ enabled: false, autoAnswer: true });
  const h = state.handlers.get('user-questions/request');
  let nextCalls = 0;
  const out = await h({ agent, questions: [{ id: 'q', question: '重试？', options: [{ label: '重试', recommended: true }] }] }, async () => { nextCalls++; return { sentinel: 'human' }; });
  assert.deepEqual(out, { sentinel: 'human' });
  assert.equal(nextCalls, 1);
});

test('agent/request-error retries a bounded number of times and honors native retry', async () => {
  const { state, agent } = setup({ loopRetries: 1, actionBudgetPerMinute: 20 });
  const h = state.handlers.get('agent/request-error');
  const payload = { agent, failure: { code: 'SERVER', message: 'upstream down' }, turn: 1, step: 2, provider: 'p1' };
  const undefinedNext = async () => undefined;
  assert.deepEqual(await h(payload, undefinedNext), { kind: 'retry' });
  assert.equal(await h(payload, undefinedNext), undefined);
  // native retry choice is respected untouched and consumes no budget
  const nativeRetry = async () => ({ kind: 'retry' });
  assert.deepEqual(await h({ ...payload, turn: 2 }, nativeRetry), { kind: 'retry' });
  // never class
  assert.equal(await h({ ...payload, failure: { code: 'CONTENT_REFUSED', message: 'policy' } }, undefinedNext), undefined);
});

test('/watch pause stops guard for that session; resume restarts it', async () => {
  let adapterCalls = 0;
  const { state, agent } = setup({ sameModelRetries: 1, retryBackoffMs: 1 }, async function* () {
    adapterCalls++;
    yield text('ok');
    yield finishOk();
  });
  const cmd = state.commands.get('watch');
  assert.match((await cmd.handler({ rawInput: 'pause', agent })).text, /暂停/);
  const h = watchHandler(state);
  // paused: direct passthrough of the primary generator, no guard retry
  let out = await collect(h(streamOptions(), () => gen([finishError('SERVER', 'down')])));
  assert.equal(adapterCalls, 0);
  assert.equal(out.at(-1).reason.failure.code, 'SERVER');
  assert.match((await cmd.handler({ rawInput: 'resume', agent })).text, /恢复/);
  out = await collect(h(streamOptions(), () => gen([finishError('SERVER', 'down')])));
  assert.equal(adapterCalls, 1);
  assert.equal(out.at(-1).reason.kind, 'completed');
  const status = await cmd.handler({ rawInput: 'status', agent });
  assert.match(status.text, /自动值守 auto-watch/);
  assert.match(status.text, /运行中/);
  const help = await cmd.handler({ rawInput: 'help', agent });
  assert.match(help.text, /\/watch log/);
});

test('purpose-scoped utility streams are passed through untouched', async () => {
  let adapterCalls = 0;
  const { state } = setup({ sameModelRetries: 2 }, async function* () { adapterCalls++; });
  const h = watchHandler(state);
  const primary = gen([finishError('SERVER', 'down')]);
  const result = h(streamOptions({ purpose: 'title' }), () => primary);
  assert.equal(result, primary);
  assert.equal(adapterCalls, 0);
});

test('normalizeBypassModel requires a non-empty provider/model pair', () => {
  assert.equal(normalizeBypassModel(null), null);
  assert.deepEqual(normalizeBypassModel({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' });
  assert.deepEqual(normalizeBypassModel({ provider: ' p ', model: ' m ' }), { provider: 'p', model: 'm' });
  assert.equal(normalizeBypassModel({ provider: '', model: 'm' }), null);
  assert.equal(normalizeBypassModel({ provider: 'p' }), null);
  assert.equal(normalizeBypassModel(['p/m']), null);
});

test('planCard keeps recommended answers as rules and asks the bypass only for the rest', () => {
  const bp = { provider: 'bp', model: 'judge' };
  assert.equal(planCard({ questions: [] }, {}).skip, 'no-questions');
  assert.equal(planCard({ questions: [{ id: 'q', question: '允许删除所有文件吗？', options: [{ label: '允许' }] }] }, { bypassModel: bp }).skip, 'risk-keyword');
  assert.equal(planCard({ questions: [{ id: 'q', question: '选哪个？', intent: { kind: 'plan-review' }, options: [{ label: '继续' }] }] }, { bypassModel: bp }).skip, 'special-intent');
  assert.equal(planCard({ questions: [{ id: 'q', question: '选哪些？', multiSelect: true, options: [{ label: 'A' }] }] }, { bypassModel: bp }).skip, 'multi-select');

  // Without a bypass model: recommended wins, otherwise first option; free text passes through.
  const ruleOnly = planCard({ questions: [
    { id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙', recommended: true }] },
    { id: 'q2', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] },
  ] }, {});
  assert.deepEqual(ruleOnly, { answers: [{ id: 'q1', selected: ['乙'] }, { id: 'q2', selected: ['A'] }] });
  assert.equal(planCard({ questions: [{ id: 'q3', question: '请输入名称', options: [] }] }, {}).skip, 'no-options');

  // With a bypass model: the recommended question is still answered by rules and not sent.
  const mixed = planCard({ questions: [
    { id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙', recommended: true }] },
    { id: 'q2', question: '选哪个？', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] },
    { id: 'q3', question: '请输入分支名', options: [] },
  ] }, { bypassModel: bp });
  assert.equal(mixed.needsBypass, true);
  assert.deepEqual(mixed.ruleAnswers, [{ order: 0, id: 'q1', idKey: 'q1', selected: ['乙'] }]);
  assert.deepEqual(mixed.ask.map((q) => [q.id, q.kind, q.options.length]), [['q2', 'options', 2], ['q3', 'text', 0]]);
});

test('parseBypassAnswers merges rule answers, uses strict option indices and rejects bad output', () => {
  const plan = {
    ruleAnswers: [{ order: 0, id: 'q1', idKey: 'q1', selected: ['乙'] }],
    ask: [
      { order: 1, id: 'q2', idKey: 'q2', kind: 'options', options: [{ label: 'A' }, { label: 'B' }] },
      { order: 2, id: 'q3', idKey: 'q3', kind: 'text', options: [] },
    ],
  };
  const good = parseBypassAnswers(JSON.stringify({ answers: [
    { id: 'q2', action: 'select', option: 1, reason: 'B 更稳妥' },
    { id: 'q3', action: 'text', text: 'feature/watch', reason: '用户没指定' },
  ] }), plan);
  assert.equal(good.ok, true);
  assert.deepEqual(good.answers, [
    { id: 'q1', selected: ['乙'] },
    { id: 'q2', selected: ['B'] },
    { id: 'q3', selected: [], custom: 'feature/watch' },
  ]);
  assert.equal(good.reasons[0].reason, 'rule');
  assert.equal(parseBypassAnswers('```json\n{"answers":[]}\n```', plan).error, 'answer-count');
  const oneOptionPlan = { ruleAnswers: [], ask: [plan.ask[0]] };
  assert.equal(parseBypassAnswers('{"answers":[{"id":"q2","action":"select","option":2}]}', oneOptionPlan).error, 'bad-option');
  assert.equal(parseBypassAnswers('{"answers":[{"id":"q2","action":"select","option":"1"}]}', oneOptionPlan).error, 'bad-option');
  assert.equal(parseBypassAnswers('{"answers":[{"id":"q2","action":"select","option":0},{"id":"q2","action":"select","option":1}]}', plan).error, 'bad-id');
  assert.equal(parseBypassAnswers('{"answers":[{"id":"q2","action":"select","option":0,"reason":"x"},{"id":"q3","action":"text","text":"密码是 abc","reason":"x"}]}', plan).error, 'unsafe-text');
  assert.equal(parseBypassAnswers('not json', plan).error, 'invalid-json');
  assert.deepEqual(parseBypassAnswers('{"halt":true,"reason":"不确定"}', plan), { ok: true, halt: true, reason: '不确定' });
});

test('parseBypassFailure only accepts the three recovery actions', () => {
  assert.deepEqual(parseBypassFailure('{"action":"switch_model","reason":"额度用尽"}'), { ok: true, action: 'switch_model', reason: '额度用尽' });
  assert.deepEqual(parseBypassFailure('{"action":"retry_same"}'), { ok: true, action: 'retry_same', reason: 'retry_same' });
  assert.deepEqual(parseBypassFailure('{"halt":true,"reason":"看不懂"}'), { ok: true, action: 'give_up', reason: '看不懂' });
  assert.equal(parseBypassFailure('{"action":"approve_all"}').ok, false);
});

test('context excerpt skips injected runtime messages, redacts credentials and survives an empty session', () => {
  const agent = { session: {
    id: 's1',
    snapshotEvents: () => [
      { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请检查 密码: hunter2 这个问题' }] } },
      { type: 'user/message', data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'SKIPPED CONTEXT' }] } },
      { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'api_key=sk-abcdefghijklmnop1234' }] } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT REPLY' }] } } },
    ],
  } };
  const ctx = buildDialogContext(agent);
  assert.match(ctx, /USER: 请检查 密码: \[REDACTED\] 这个问题/);
  assert.match(ctx, /USER: api_key=\[REDACTED\]/);
  assert.match(ctx, /ASSISTANT: ASSISTANT REPLY/);
  assert.doesNotMatch(ctx, /SKIPPED CONTEXT/);
  assert.doesNotMatch(ctx, /sk-abcdefghijklmnop1234/);
  assert.equal(buildDialogContext({ session: {} }), '');
  assert.doesNotMatch(redactSecrets('Authorization: Bearer abcdefghijklmnop'), /abcdefghijklmnop/);
  assert.match(redactSecrets('Authorization: Bearer abcdefghijklmnop'), /^Authorization: \[REDACTED\]/);
});

test('unknown failure with bypass: switch_model fails over to the backup and persists it', async () => {
  const calls = [];
  const { state, agent } = setup({ bypassModel: { provider: 'bp', model: 'judge' }, backupModels: [{ provider: 'p2', model: 'm2' }] }, async function* (options) {
    calls.push(options);
    if (options.provider === 'bp') {
      assert.equal(options.model, 'judge');
      assert.equal('sessionId' in options, false);
      yield text('{"action":"switch_model","reason":"额度已耗尽"}');
      yield finishOk();
      return;
    }
    yield text('backup answer');
    yield finishOk();
  });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), () => gen([finishError('MYSTERY_BILLING', 'upstream says: out of credits')])));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].provider, 'bp');
  assert.equal(calls[1].provider, 'p2');
  assert.deepEqual(state.selected, [{ provider: 'p2', model: 'm2' }]);
  assert.equal(out.at(-1).reason.kind, 'completed');
  assert.equal(out.find((c) => c.type === 'text-delta').text, 'backup answer');
  const log = await state.commands.get('watch').handler({ rawInput: 'log 20', agent });
  assert.match(log.text, /bypass-classify/);
  assert.match(log.text, /reason=额度已耗尽/);
});

test('unknown failure with bypass: retry_same retries the primary, give_up/invalid output does not', async () => {
  const modes = ['retry_same', 'give_up', 'invalid'];
  for (const mode of modes) {
    const calls = [];
    const { state } = setup({ bypassModel: { provider: 'bp', model: 'judge' }, backupModels: [{ provider: 'p2', model: 'm2' }] }, async function* (options) {
      calls.push(options.provider);
      if (options.provider === 'bp') {
        yield text(mode === 'invalid' ? 'I am not JSON' : JSON.stringify({ action: mode, reason: 'r' }));
        yield finishOk();
        return;
      }
      yield text('primary recovered');
      yield finishOk();
    });
    const h = watchHandler(state);
    const out = await collect(h(streamOptions(), () => gen([finishError('MYSTERY', '???')])));
    if (mode === 'retry_same') {
      assert.deepEqual(calls, ['bp', 'p1']);
      assert.equal(out.at(-1).reason.kind, 'completed');
    } else {
      assert.deepEqual(calls, ['bp']);
      assert.equal(out.at(-1).reason.failure.code, 'MYSTERY');
    }
  }
});

test('unknown failure without a bypass model is never retried', async () => {
  let adapterCalls = 0;
  const { state } = setup({ backupModels: [{ provider: 'p2', model: 'm2' }] }, async function* () { adapterCalls++; });
  const h = watchHandler(state);
  const out = await collect(h(streamOptions(), () => gen([finishError('MYSTERY', '???')])));
  assert.equal(adapterCalls, 0);
  assert.equal(out.at(-1).reason.failure.code, 'MYSTERY');
});

test('question card: rules answer recommended items, bypass answers the rest, context is redacted', async () => {
  const calls = [];
  const { state, agent } = setup({ autoAnswer: true, bypassModel: { provider: 'bp', model: 'judge' } }, async function* (options) {
    calls.push(options);
    yield text(JSON.stringify({ answers: [
      { id: 'q2', action: 'select', option: 1, reason: 'B 是稳妥的默认值' },
      { id: 'q3', action: 'text', text: 'feature/watch', reason: '采用常见分支名' },
    ] }));
    yield finishOk();
  });
  agent.session.snapshotEvents = () => [
    { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续前请确认 api_key=sk-abcdefghijklmnop1234' }] } },
  ];
  const h = state.handlers.get('user-questions/request');
  let nextCalls = 0;
  const request = { agent, questions: [
    { id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙', recommended: true }] },
    { id: 'q2', question: '界面主题选哪个？', options: [{ label: '浅色' }, { label: '深色' }] },
    { id: 'q3', question: '请输入新分支名' },
  ] };
  const result = await h(request, async () => { nextCalls++; return { sentinel: 'human' }; });
  assert.equal(nextCalls, 0);
  assert.deepEqual(result, { answers: [
    { id: 'q1', selected: ['乙'] },
    { id: 'q2', selected: ['深色'] },
    { id: 'q3', selected: [], custom: 'feature/watch' },
  ] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, 'bp');
  assert.equal(calls[0].model, 'judge');
  assert.equal('sessionId' in calls[0], false);
  const payload = JSON.parse(calls[0].messages[0].content[0].text);
  assert.equal(payload.mode, 'card');
  assert.deepEqual(payload.questions.map((q) => q.id), ['q2', 'q3']);
  assert.doesNotMatch(payload.context, /sk-abcdefghijklmnop1234/);
  assert.match(payload.context, /api_key=\[REDACTED\]/);
  assert.equal(payload.questions[0].options[0].index, 0);
  assert.equal(payload.questions[0].options[1].label, '深色');
});

test('question card: bypass halt or invalid output passes the card to the human', async () => {
  for (const reply of ['{"halt":true,"reason":"题意不清"}', 'not json', '{"answers":[{"id":"q1","action":"select","option":9,"reason":"?"}]}']) {
    let adapterCalls = 0;
    const { state, agent } = setup({ autoAnswer: true, bypassModel: { provider: 'bp', model: 'judge' } }, async function* () {
      adapterCalls++;
      yield text(reply);
      yield finishOk();
    });
    const h = state.handlers.get('user-questions/request');
    let nextCalls = 0;
    const out = await h({ agent, questions: [{ id: 'q1', question: '选一个', options: [{ label: 'A' }, { label: 'B' }] }] }, async () => { nextCalls++; return { sentinel: 'human' }; });
    assert.deepEqual(out, { sentinel: 'human' });
    assert.equal(adapterCalls, 1);
    assert.equal(nextCalls, 1);
  }
});

test('mode is the single source of truth; legacy enabled/bypassModel are still understood', () => {
  const d = normalizeConfig({});
  assert.equal(d.mode, 'rule');
  assert.equal(d.idleTimeoutMs, 90000);
  assert.equal(d.preferRecommended, true);
  assert.equal(d.recoverProviderFailures, true);
  assert.equal(d.recoverStalledTurns, true);
  assert.equal(d.bypassScanScope, 'last_messages');
  assert.equal(d.bypassRecentMessages, 12);

  const off = normalizeConfig({ mode: 'off', enabled: true, bypassModel: { provider: 'bp', model: 'judge' } });
  assert.equal(off.mode, 'off');
  assert.equal(off.enabled, false);
  assert.equal(off.bypassModel, null);
  assert.deepEqual(off.bypassSelection, { provider: 'bp', model: 'judge' });

  const rule = normalizeConfig({ mode: 'rule', bypassModel: { provider: 'bp', model: 'judge' } });
  assert.equal(rule.enabled, true);
  assert.equal(rule.bypassModel, null);
  assert.deepEqual(rule.bypassSelection, { provider: 'bp', model: 'judge' });

  const rb = normalizeConfig({ mode: 'rule_bypass', bypassModel: { provider: 'bp', model: 'judge' } });
  assert.deepEqual(rb.bypassModel, { provider: 'bp', model: 'judge' });
  // Selecting the mode before choosing a model must not activate bypass.
  assert.equal(normalizeConfig({ mode: 'rule_bypass' }).bypassModel, null);

  const legacy = normalizeConfig({ enabled: true, bypassModel: { provider: 'bp', model: 'judge' } });
  assert.equal(legacy.mode, 'rule_bypass');
  assert.deepEqual(legacy.bypassModel, { provider: 'bp', model: 'judge' });
  assert.equal(normalizeConfig({ enabled: false, bypassModel: { provider: 'bp', model: 'judge' } }).mode, 'off');

  const tuned = normalizeConfig({
    mode: 'rule_bypass',
    preferRecommended: false,
    recoverProviderFailures: false,
    recoverStalledTurns: false,
    bypassScanScope: 'full_session',
    bypassRecentMessages: 5000,
  });
  assert.equal(tuned.preferRecommended, false);
  assert.equal(tuned.recoverProviderFailures, false);
  assert.equal(tuned.recoverStalledTurns, false);
  assert.equal(tuned.bypassScanScope, 'full_session');
  assert.equal(tuned.bypassRecentMessages, 100);
});

test('planCard honors preferRecommended=false and only uses bypass when one is active', () => {
  const questions = [
    { id: 'q1', question: '选哪个？', options: [{ label: '甲' }, { label: '乙', recommended: true }] },
    { id: 'q2', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q3', question: '请输入名称', options: [] },
  ];
  // Without a bypass model a free-text question has no safe rule answer, so
  // only the two option questions are considered here.
  const rules = planCard({ questions: questions.slice(0, 2) }, { preferRecommended: false });
  assert.deepEqual(rules, { answers: [{ id: 'q1', selected: ['甲'] }, { id: 'q2', selected: ['A'] }] });
  assert.equal(planCard({ questions }, { preferRecommended: false }).skip, 'no-options');

  const withBypass = planCard({ questions }, { preferRecommended: false, bypassModel: { provider: 'bp', model: 'judge' } });
  assert.equal(withBypass.needsBypass, true);
  assert.equal(withBypass.ruleAnswers.length, 0);
  assert.deepEqual(withBypass.ask.map((q) => q.id), ['q1', 'q2', 'q3']);

  const preferOn = planCard({ questions }, { preferRecommended: true, bypassModel: { provider: 'bp', model: 'judge' } });
  assert.deepEqual(preferOn.ruleAnswers.map((a) => a.id), ['q1']);
  assert.deepEqual(preferOn.ask.map((q) => q.id), ['q2', 'q3']);
});

test('bypass context scope: last turn, last N messages, or the full session', () => {
  const u = (t) => ({ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: t }] } });
  const a = (t) => ({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: t }] } } });
  const agent = { session: {
    id: 's1',
    snapshotEvents: () => [u('turn one'), a('ans one'), u('turn two'), a('ans two'), u('turn three'), a('ans three')],
  } };
  const lastTurn = buildDialogContext(agent, { scope: 'last_turn', maxMessages: 12 });
  assert.match(lastTurn, /turn three/);
  assert.match(lastTurn, /ans three/);
  assert.doesNotMatch(lastTurn, /turn two/);
  assert.doesNotMatch(lastTurn, /turn one/);

  const lastFour = buildDialogContext(agent, { scope: 'last_messages', maxMessages: 4 });
  assert.match(lastFour, /turn two/);
  assert.doesNotMatch(lastFour, /turn one/);
  const lastTwo = buildDialogContext(agent, { scope: 'last_messages', maxMessages: 2 });
  assert.match(lastTwo, /turn three/);
  assert.doesNotMatch(lastTwo, /turn two/);

  const full = buildDialogContext(agent, { scope: 'full_session', maxMessages: 12 });
  assert.match(full, /turn one/);
  assert.match(full, /turn three/);
  // Backwards-compatible positional call still means "last N".
  const legacy = buildDialogContext(agent, 8000, 2);
  assert.match(legacy, /turn three/);
  assert.doesNotMatch(legacy, /turn two/);
});

test('recovery switches gate provider failures and the stall watchdog independently', async () => {
  let providerRetries = 0;
  const providerOff = setup({ recoverProviderFailures: false, recoverStalledTurns: true, sameModelRetries: 3, backupModels: [{ provider: 'p2', model: 'm2' }] }, async function* () {
    providerRetries++;
    yield text('should not');
    yield finishOk();
  });
  let out = await collect(watchHandler(providerOff.state)(streamOptions(), () => gen([finishError('RATE_LIMIT', '429 slow down')])));
  assert.equal(providerRetries, 0);
  assert.equal(out.at(-1).reason.failure.code, 'RATE_LIMIT');

  let stallRetries = 0;
  const stallOff = setup({ recoverStalledTurns: false, idleTimeoutMs: 30, sameModelRetries: 3, backupModels: [] }, async function* () {
    stallRetries++;
    yield text('should not');
    yield finishOk();
  });
  const late = (async function* () {
    await new Promise((r) => setTimeout(r, 100));
    yield text('late answer');
    yield finishOk();
  })();
  out = await collect(watchHandler(stallOff.state)(streamOptions(), () => late));
  assert.equal(stallRetries, 0);
  assert.equal(out.find((c) => c.type === 'text-delta').text, 'late answer');

  // Provider recovery off does not disable watchdog recovery; the reverse was
  // covered by the first assertion above.
  let watchdogRetries = 0;
  const providerOffStallOn = setup({ recoverProviderFailures: false, recoverStalledTurns: true, idleTimeoutMs: 30, sameModelRetries: 1, retryBackoffMs: 1 }, async function* () {
    watchdogRetries++;
    yield text('watchdog recovered');
    yield finishOk();
  });
  const hung = (async function* () { await new Promise(() => {}); })();
  out = await collect(watchHandler(providerOffStallOn.state)(streamOptions(), () => hung));
  assert.equal(watchdogRetries, 1);
  assert.equal(out.find((c) => c.type === 'text-delta').text, 'watchdog recovered');
});

test('rule mode never invokes the bypass model even when a bypass route is saved', async () => {
  let adapterCalls = 0;
  const { state, agent } = setup({ mode: 'rule', bypassModel: { provider: 'bp', model: 'judge' }, backupModels: [{ provider: 'p2', model: 'm2' }] }, async function* () {
    adapterCalls++;
    yield text('{}');
    yield finishOk();
  });
  // XYZZY / "unexplained weirdness" matches no rule, so a bypass model — if it
  // were active — would be consulted. A backup route exists, but failover is
  // only for classified switch failures, not unknown errors.
  let out = await collect(watchHandler(state)(streamOptions(), () => gen([finishError('XYZZY', 'unexplained weirdness')])));
  assert.equal(adapterCalls, 0);
  assert.equal(out.at(-1).reason.failure.code, 'XYZZY');

  // Also no sidecar call for a question card with no safe rule answer.
  const h = state.handlers.get('user-questions/request');
  let nextCalls = 0;
  const result = await h({ agent, questions: [{ id: 'q1', question: '选哪个？', options: [{ label: 'A' }, { label: 'B', recommended: true }] }] }, async () => {
    nextCalls++;
    return { sentinel: 'human' };
  });
  assert.deepEqual(result, { answers: [{ id: 'q1', selected: ['B'] }] });
  assert.equal(nextCalls, 0);
  assert.equal(adapterCalls, 0);
});
