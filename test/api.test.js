import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

const API = '/api/dsh-auto-watch';

function setup(config = {}, profileDir) {
  if (profileDir) process.env.DSH_PROFILE_DIR = profileDir;
  const state = { handlers: new Map(), routes: [], adapterCalls: [], disposers: [], logs: [], commands: new Map(), injections: [] };
  const webServer = {
    register(route) {
      state.routes.push(route);
      return () => {};
    },
  };
  const ctx = {
    on(event, fn) { state.handlers.set(event, fn); return () => {}; },
    effect(fn) { const d = fn(); if (typeof d === 'function') state.disposers.push(d); },
    inject(names, callback) {
      state.injections.push([...names]);
      if (names.includes('webServer')) callback(ctx);
      return { dispose() {} };
    },
    get(name) {
      if (name === 'webServer') return webServer;
      if (name === 'commands') {
        return { register(def) { state.commands.set(def.name, def); return () => {}; } };
      }
      return undefined;
    },
    llm: {
      adapterStream(options) {
        state.adapterCalls.push(options);
        throw new Error('should not be called in these tests');
      },
    },
    logger: { info: (m) => state.logs.push(m), warn: (m) => state.logs.push(`WARN ${m}`) },
    agents: { get: () => undefined },
  };
  apply(ctx, { enabled: true, idleTimeoutMs: 500, sameModelRetries: 0, loopRetries: 0, retryBackoffMs: 1, ...config });
  return state;
}

async function call(state, method, pathAndQuery, body) {
  const route = state.routes.find((r) => pathAndQuery.startsWith(r.path));
  assert.ok(route, `route registered for ${pathAndQuery}`);
  const req = {
    method,
    url: pathAndQuery,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    },
  };
  let status = 0;
  let headers = {};
  let payload = '';
  const res = {
    writeHead(code, hdrs) { status = code; headers = hdrs || {}; },
    end(data) { if (data !== undefined) payload += String(data); },
  };
  await route.handler(req, res);
  let json = null;
  try { json = JSON.parse(payload); } catch (_) { json = null; }
  return { status, headers, json, route: route.path };
}

test('client hooks stay above the visibility early return', () => {
  const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const start = src.indexOf('function AutoWatchAction(');
  const end = src.indexOf('const children = [];', start);
  const body = src.slice(start, end);
  const marker = body.indexOf('if (!visible) return null;');
  assert.ok(marker > 0, 'AutoWatchAction early return is present');
  assert.match(body.slice(0, marker), /if \(!open \|\| !helpOn\) setTip\(null\)/);
  // React identifies hooks by call order. A hook after this early return made
  // the watch button crash with error #310 when a session became visible.
  assert.doesNotMatch(
    body.slice(marker),
    /\buse(?:State|Effect|Ref|Callback|Memo|Reducer|Context|LayoutEffect)\s*\(/,
  );
});

test('header UI API: state, validated config, per-session/all pause and persistence', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-watch-api-'));
  const state = setup({}, dir);
  assert.deepEqual(state.routes.map((r) => `${r.kind}:${r.path}`).sort(), [
    `exact:${API}/config`,
    `exact:${API}/control`,
    `exact:${API}/state`,
  ]);

  let r = await call(state, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.value.enabled, true);
  assert.equal(r.json.value.sessionPaused, false);
  assert.equal(r.json.value.pausedAll, false);
  assert.deepEqual(r.json.value.config, {
    mode: 'rule',
    enabled: true,
    autoAnswer: true,
    preferRecommended: true,
    recoverProviderFailures: true,
    recoverStalledTurns: true,
    idleTimeoutMs: 500,
    bypassModel: null,
    bypassScanScope: 'last_messages',
    bypassRecentMessages: 12,
    backupModels: [],
  });
  assert.deepEqual(r.json.value.audit, []);

  assert.equal((await call(state, 'GET', `${API}/control`)).status, 405);

  // Validation: booleans, at most three backup models, malformed bodies.
  for (const bad of [
    { enabled: 'yes' },
    { enabled: 1 },
    { autoAnswer: 'yes' },
    { backupModels: 'p/m' },
    { backupModels: [{ provider: 'p' }] },
    { backupModels: [{ provider: '', model: 'm' }] },
    { backupModels: [{ provider: 'p', model: '   ' }] },
    { backupModels: [{ provider: 1, model: 'm' }] },
    { backupModels: [{ provider: 'p', model: 'm' }, 5] },
    { backupModels: Array.from({ length: 4 }, () => ({ provider: 'p', model: 'm' })) },
    { bypassModel: 'p/m' },
    { bypassModel: { provider: 'p' } },
    { bypassModel: { provider: '', model: 'm' } },
    { bypassModel: { provider: 'p', model: 5 } },
    null,
    [1, 2],
  ]) {
    const res = await call(state, 'POST', `${API}/config`, { config: bad });
    assert.equal(res.status, 400, `rejects ${JSON.stringify(bad)}`);
    assert.equal(res.json.ok, false);
  }
  assert.equal((await call(state, 'POST', `${API}/config`, '{bad json')).status, 400);
  assert.equal((await call(state, 'POST', `${API}/control`, { action: 'nope' })).status, 400);
  assert.equal((await call(state, 'POST', `${API}/control`, { action: 'pause-session' })).status, 400);

  // Valid update: trims, dedupes and keeps at most three backup models in order.
  r = await call(state, 'POST', `${API}/config`, {
    sessionId: 's1',
    config: {
      autoAnswer: false,
      bypassModel: { provider: ' side ', model: ' flash ' },
      backupModels: [
        { provider: ' p ', model: ' m ' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p', model: 'm' },
      ],
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.value.config.autoAnswer, false);
  assert.deepEqual(r.json.value.config.bypassModel, { provider: 'side', model: 'flash' });
  assert.deepEqual(r.json.value.config.backupModels, [
    { provider: 'p', model: 'm' },
    { provider: 'p2', model: 'm2' },
  ]);
  assert.ok(r.json.value.audit.some((e) => e.action === 'config-updated'));

  const saved = JSON.parse(readFileSync(path.join(dir, 'auto-watch-state.json'), 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.overrides.autoAnswer, false);
  assert.deepEqual(saved.overrides.bypassModel, { provider: 'side', model: 'flash' });
  assert.equal(saved.overrides.backupModels.length, 2);

  r = await call(state, 'POST', `${API}/config`, { config: { enabled: true, autoAnswer: true } });
  assert.equal(r.status, 200);
  assert.equal(r.json.value.enabled, true);
  assert.equal(r.json.value.config.autoAnswer, true);
  // Merging a later patch keeps the earlier backup list.
  assert.equal(r.json.value.config.backupModels.length, 2);

  // Per-session pause is isolated.
  r = await call(state, 'POST', `${API}/control`, { action: 'pause-session', sessionId: 's1' });
  assert.equal(r.status, 200);
  assert.equal(r.json.value.sessionPaused, true);
  assert.equal((await call(state, 'GET', `${API}/state?sessionId=s2`)).json.value.sessionPaused, false);
  assert.equal((await call(state, 'GET', `${API}/state?sessionId=s1`)).json.value.sessionPaused, true);

  // pause-all blocks toggling a single session, but individual flags are kept.
  r = await call(state, 'POST', `${API}/control`, { action: 'pause-all', sessionId: 's1' });
  assert.equal(r.json.value.pausedAll, true);
  assert.equal(r.json.value.sessionPaused, true);
  r = await call(state, 'POST', `${API}/control`, { action: 'resume-all', sessionId: 's1' });
  assert.equal(r.json.value.pausedAll, false);
  assert.equal(r.json.value.sessionPaused, true);

  r = await call(state, 'POST', `${API}/control`, { action: 'pause-session', sessionId: 's2' });
  assert.equal(r.json.value.sessionPaused, true);

  // A fresh plugin instance on the same profile directory reloads state and overrides.
  const reloaded = setup({ autoAnswer: false, backupModels: [{ provider: 'should', model: 'lose' }] }, dir);
  r = await call(reloaded, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.json.value.config.autoAnswer, true);
  assert.deepEqual(r.json.value.config.backupModels, [
    { provider: 'p', model: 'm' },
    { provider: 'p2', model: 'm2' },
  ]);
  assert.equal(r.json.value.sessionPaused, true);
  r = await call(reloaded, 'GET', `${API}/state?sessionId=s2`);
  assert.equal(r.json.value.sessionPaused, true);
  r = await call(reloaded, 'GET', `${API}/state?sessionId=s3`);
  assert.equal(r.json.value.sessionPaused, false);

  r = await call(reloaded, 'POST', `${API}/control`, { action: 'resume-session', sessionId: 's1' });
  assert.equal(r.json.value.sessionPaused, false);
  const reloadedAgain = setup({}, dir);
  r = await call(reloadedAgain, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.json.value.sessionPaused, false);
  r = await call(reloadedAgain, 'GET', `${API}/state?sessionId=s2`);
  assert.equal(r.json.value.sessionPaused, true);
});

test('header UI API waits for webServer via scoped inject (DSH rc.3 strict service lookup)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-watch-api-'));
  const state = setup({}, dir);
  assert.ok(
    state.injections.some((names) => names.includes('webServer')),
    'API routes must be mounted from ctx.inject(["webServer"], ...), not one synchronous lookup',
  );
  assert.equal(state.routes.length, 3);
});

async function collect(iterable) {
  const out = [];
  for await (const c of iterable) out.push(c);
  return out;
}

test('disabled config and global pause bypass the stream guard without touching the adapter', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-watch-api-'));
  const disabled = setup({ enabled: false }, dir);
  const streamHandler = disabled.handlers.get('llm/stream');
  assert.equal(typeof streamHandler, 'function');
  let nextCalls = 0;
  const next = async function* () {
    nextCalls += 1;
    yield { type: 'text-delta', text: 'from-next' };
  };
  const opts = { sessionId: 's1', provider: 'p', model: 'm', purpose: undefined, signal: new AbortController().signal };
  let out = await collect(streamHandler(opts, () => next()));
  assert.deepEqual(out, [{ type: 'text-delta', text: 'from-next' }]);
  assert.equal(nextCalls, 1);
  assert.equal(disabled.adapterCalls.length, 0);

  const enabled = setup({ enabled: true }, dir);
  const h2 = enabled.handlers.get('llm/stream');
  let r = await call(enabled, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.json.value.enabled, true);
  await call(enabled, 'POST', `${API}/control`, { action: 'pause-all' });
  out = await collect(h2(opts, () => next()));
  assert.deepEqual(out, [{ type: 'text-delta', text: 'from-next' }]);
  assert.equal(nextCalls, 2);
  assert.equal(enabled.adapterCalls.length, 0);
  await call(enabled, 'POST', `${API}/control`, { action: 'resume-all' });
  // Resuming only un-pauses; it must not itself fire an adapter call.
  assert.equal(enabled.adapterCalls.length, 0);
});

test('API: mode drives the UI, rule switches and bypass reader settings are persisted and validated', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-watch-api-'));
  const state = setup({}, dir);
  let r = await call(state, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.json.value.config.mode, 'rule');
  assert.equal(r.json.value.enabled, true);
  assert.equal(r.json.value.config.preferRecommended, true);

  r = await call(state, 'POST', `${API}/config`, {
    sessionId: 's1',
    config: {
      mode: 'rule_bypass',
      bypassModel: { provider: 'bp', model: 'judge' },
      bypassScanScope: 'full_session',
      bypassRecentMessages: 25,
      preferRecommended: false,
      recoverProviderFailures: false,
      recoverStalledTurns: false,
      idleTimeoutMs: 120000,
    },
  });
  assert.equal(r.status, 200);
  let c = r.json.value.config;
  assert.equal(c.mode, 'rule_bypass');
  assert.equal(c.enabled, true);
  assert.deepEqual(c.bypassModel, { provider: 'bp', model: 'judge' });
  assert.equal(c.bypassScanScope, 'full_session');
  assert.equal(c.bypassRecentMessages, 25);
  assert.equal(c.preferRecommended, false);
  assert.equal(c.recoverProviderFailures, false);
  assert.equal(c.recoverStalledTurns, false);
  assert.equal(c.idleTimeoutMs, 120000);

  for (const bad of [
    { mode: 'auto' },
    { mode: true },
    { idleTimeoutMs: 29999 },
    { idleTimeoutMs: 1800001 },
    { idleTimeoutMs: '120' },
    { preferRecommended: 'no' },
    { recoverProviderFailures: 1 },
    { recoverStalledTurns: 0 },
    { bypassScanScope: 'all' },
    { bypassRecentMessages: 0 },
    { bypassRecentMessages: 101 },
    { bypassRecentMessages: 2.5 },
    { bypassRecentMessages: '12' },
  ]) {
    const res = await call(state, 'POST', `${API}/config`, { config: bad });
    assert.equal(res.status, 400, `rejects ${JSON.stringify(bad)}`);
    assert.equal(res.json.ok, false);
  }
  // Rejected patches must not have changed the saved state.
  r = await call(state, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.json.value.config.mode, 'rule_bypass');
  assert.equal(r.json.value.config.idleTimeoutMs, 120000);

  // Switching the mode back to rule keeps the saved bypass selection and
  // reader settings so that rule_bypass can be resumed without reconfiguring.
  r = await call(state, 'POST', `${API}/config`, { config: { mode: 'rule' } });
  assert.equal(r.status, 200);
  c = r.json.value.config;
  assert.equal(c.mode, 'rule');
  assert.equal(c.enabled, true);
  assert.deepEqual(c.bypassModel, { provider: 'bp', model: 'judge' });
  assert.equal(c.bypassScanScope, 'full_session');
  assert.equal(c.bypassRecentMessages, 25);

  // rule_bypass without a chosen model is allowed (the UI warns and rules
  // still run); rule/off are reachable via both mode and legacy enabled.
  r = await call(state, 'POST', `${API}/config`, { config: { mode: 'rule_bypass', bypassModel: null } });
  assert.equal(r.status, 200);
  assert.equal(r.json.value.config.mode, 'rule_bypass');
  assert.equal(r.json.value.config.bypassModel, null);

  r = await call(state, 'POST', `${API}/config`, { config: { mode: 'off' } });
  assert.equal(r.json.value.config.mode, 'off');
  assert.equal(r.json.value.enabled, false);
  r = await call(state, 'POST', `${API}/config`, { config: { enabled: true } });
  assert.equal(r.json.value.config.mode, 'rule');
  assert.equal(r.json.value.config.enabled, true);
  r = await call(state, 'POST', `${API}/config`, { config: { enabled: false } });
  assert.equal(r.json.value.config.mode, 'off');

  // Bounds are inclusive.
  r = await call(state, 'POST', `${API}/config`, { config: { idleTimeoutMs: 30000 } });
  assert.equal(r.status, 200);
  r = await call(state, 'POST', `${API}/config`, { config: { idleTimeoutMs: 1800000 } });
  assert.equal(r.status, 200);

  // Everything above is persisted; a fresh instance ignores a lower bundle
  // priority mode but retains the full saved policy.
  const reloaded = setup({ mode: 'off', preferRecommended: true }, dir);
  r = await call(reloaded, 'GET', `${API}/state?sessionId=s1`);
  c = r.json.value.config;
  assert.equal(c.mode, 'off'); // last explicit save above was enabled:false
  assert.equal(c.preferRecommended, false);
  assert.equal(c.recoverProviderFailures, false);
  assert.equal(c.recoverStalledTurns, false);
  assert.equal(c.bypassScanScope, 'full_session');
  assert.equal(c.bypassRecentMessages, 25);
  assert.equal(c.idleTimeoutMs, 1800000);
  assert.equal(c.bypassModel, null); // cleared by the rule_bypass + null save
});

test('API: pre-mode v0.5 state files migrate to mode/rule settings', async () => {
  const writeLegacy = (overrides) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'auto-watch-legacy-'));
    writeFileSync(path.join(dir, 'auto-watch-state.json'), JSON.stringify({
      version: 1,
      savedAt: '2026-12-15T00:00:00.000Z',
      pausedAll: false,
      pausedSessions: [],
      overrides,
    }));
    return dir;
  };

  // Old enabled:true + saved bypass model meant "bypass active".
  let dir = writeLegacy({ enabled: true, bypassModel: { provider: 'bp', model: 'judge' }, autoAnswer: true, backupModels: [] });
  let state = setup({}, dir);
  let r = await call(state, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.json.value.config.mode, 'rule_bypass');
  assert.equal(r.json.value.enabled, true);
  assert.deepEqual(r.json.value.config.bypassModel, { provider: 'bp', model: 'judge' });

  // Old enabled:false always means off, even with a saved bypass model.
  dir = writeLegacy({ enabled: false, bypassModel: { provider: 'bp', model: 'judge' }, autoAnswer: true, backupModels: [] });
  state = setup({}, dir);
  r = await call(state, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.json.value.config.mode, 'off');
  assert.equal(r.json.value.enabled, false);

  // Old enabled:true without a bypass model means plain rule mode.
  dir = writeLegacy({ enabled: true, autoAnswer: false, bypassModel: null, backupModels: [] });
  state = setup({}, dir);
  r = await call(state, 'GET', `${API}/state?sessionId=s1`);
  assert.equal(r.json.value.config.mode, 'rule');
  assert.equal(r.json.value.config.autoAnswer, false);
  // Once any config is saved, the derived mode is written explicitly.
  r = await call(state, 'POST', `${API}/config`, { config: { preferRecommended: false } });
  assert.equal(r.status, 200);
  const saved = JSON.parse(readFileSync(path.join(dir, 'auto-watch-state.json'), 'utf8'));
  assert.equal(saved.overrides.mode, 'rule');
  assert.equal(saved.overrides.preferRecommended, false);
  assert.equal('enabled' in saved.overrides, false);
});
