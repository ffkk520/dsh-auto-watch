window.__ModuleLoader__.load({
  id: 'dsh-auto-watch',
  factory: (require) => {
    const React = require('react');
    let ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch (_) { ReactDOM = null; }

    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;
    const API = '/api/dsh-auto-watch';
    const NS = 'dsh-auto-watch';
    const SHIELD_ON = '#3fb950';
    const SHIELD_PAUSED = '#e3b341';
    const SHIELD_OFF = '#ffffff';
    const MODE_LABELS = { off: '关闭', rule: '规则值守', rule_bypass: '规则 + 旁路模型' };
    const MODE_ORDER = ['off', 'rule', 'rule_bypass'];
    const MODE_DESCRIPTIONS = {
      off: '自动值守已关闭，所有错误和卡片都交给你处理。',
      rule: '完全不调用模型。可恢复供应商/网络故障与模型静默超时，并在明确选项中选择首个安全项；权限、凭据、付款和破坏性决定始终等待人工。',
      rule_bypass: '规则先执行；规则拿不准的错误、选择题或自由文本，才交给旁路模型判断。权限、凭据、付款和破坏性决定始终等待人工。',
    };

    // Shown only as hover/focus help when the user turns on 「悬浮简介」.
    // The text button's own entry is always available so people can discover what it does.
    const HELP = {
      help: '点这里开启或关闭选项简介。开启后，把鼠标悬停在任意选项上即可查看它的简介；关闭时只有本开关仍可悬浮查看。状态不保存，重新打开面板会恢复关闭。',
      restoreProvider: '遇到限流、服务繁忙、请求超时或网络异常等供应商/网络故障时，按故障类型自动重试，必要时再按顺序切换备用模型。',
      restoreStalled: '模型长时间没有任何输出时判定为卡住，自动重试或恢复这一轮；等待多久由下面的「静默判定阈值」决定。',
      autoAnswer: '出现提问/选择卡片时，自动选择安全的选项；权限、凭据、付款、删除等敏感卡片，以及多选题、特殊意图卡片，仍留给你处理。',
      preferRecommended: '开启后，卡片有「推荐」项时直接选推荐项；关闭后不再参考推荐项。没有直接规则答案时：纯规则模式选第一个安全选项，规则 + 旁路模式交给旁路模型判断。',
      idleTimeout: '模型连续多久没有输出就判定为静默超时并尝试恢复，范围 30–1800 秒。只在「恢复模型静默超时」开启时生效。',
      backup1: '主模型欠费、额度用尽，或连接失败且重试无法恢复时，优先切换到这个备用模型。可留空；选项来自 DSH 当前会话的模型目录。',
      backup2: '备用 1 也失败时切换到备用 2；需要先设置备用 1。',
      backup3: '备用 1、备用 2 都失败时切换到备用 3；需要先设置前两个。',
      bypassProvider: '旁路模型的服务商，选项来自 DSH 当前会话的可用模型目录，与输入框右下角的模型选择同源。',
      bypassModel: '只有规则拿不准的错误或卡片才交给它判断；它出错、超时或给不出安全建议时，会直接把决定交还给你。',
      scanScope: '旁路模型判断时能读取的会话范围：仅最后一轮、最近消息，或完整会话。',
      recentMessages: '旁路阅读范围为「最近消息」时，最多附带最近多少条消息，范围 1–100 条。',
      pause: '只暂停当前会话的自动值守，其他会话不受影响；暂停后不会重试、切换模型或自动答题。再次点击可恢复。',
      pauseOff: '自动值守当前已关闭；把「值守模式」切到规则值守或规则 + 旁路模型后，才需要暂停会话。',
      pauseAll: '全部会话已暂停；请先在提示条点击「恢复全部」。',
    };

    const ACTION_LABELS = {
      'retry-same': '同模型重试',
      'failover': '切换备用模型',
      'retry-step': '整步重试',
      'model-switch-persisted': '已切换当前模型',
      'answer-card': '自动作答卡片',
      'skip-card': '卡片留给人处理',
      'bypass-classify': '旁路模型判定错误',
      'bypass-failed': '旁路模型不可用',
      'bypass-give-up': '旁路模型决定停止',
      'pass-through': '交还给人',
      'gave-up': '已停止处理，交还给人',
      'gave-up-after-output': '输出中断，交还给人',
      'budget-exhausted': '达到动作上限',
      'paused': '暂停此会话',
      'resumed': '恢复此会话',
      'paused-all': '暂停全部会话',
      'resumed-all': '恢复全部会话',
      'config-updated': '设置已更新',
    };

    const REASON_LABELS = {
      'risk-keyword': '含敏感操作',
      'answer-budget': '自动答题已达上限',
      'special-intent': '特殊卡片',
      'multi-select': '多选题',
      'no-options': '没有可选项',
      'no-questions': '没有题目',
      'bad-question': '题目格式不支持',
      'bypass-failed': '旁路模型调用失败，交还给人',
      'bypass-halt': '旁路模型建议停手',
      'no-bypass-model': '未配置旁路模型',
    };

    const CODE_LABELS = {
      'WATCHDOG_IDLE': '响应静默超时',
      'RATE_LIMIT': '上游限流',
      'OVERLOADED': '上游繁忙',
      'TIMEOUT': '请求超时',
      'SERVER_ERROR': '上游服务错误',
      'AUTHENTICATION': '认证失败',
      'MODEL_NOT_FOUND': '模型不可用',
    };

    const CSS = `
.dsw-aw-trigger{display:inline-flex;align-items:center;gap:5px;height:32px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1;cursor:pointer;white-space:nowrap;-webkit-tap-highlight-color:transparent}
.dsw-aw-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,#ffffff12)}
.dsw-aw-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4080ff);outline-offset:1px}
.dsw-aw-trigger[data-open="true"]{background:var(--dsw-alias-interactive-bg-active,#ffffff1c)}
.dsw-aw-shield{display:block;flex:none;filter:drop-shadow(0 0 .5px rgba(127,127,127,.55))}
.dsw-aw-pop{box-sizing:border-box;position:fixed;z-index:1000;display:flex;flex-direction:column;overflow-y:auto;overscroll-behavior:contain;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2,#ffffff24);border-radius:12px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base,#1b1b1d));color:var(--dsw-alias-label-primary,#e6e6e6);box-shadow:0 12px 32px rgba(0,0,0,.28);font:inherit;font-size:13px;line-height:1.5;text-align:left}
.dsw-aw-pop *,.dsw-aw-pop *::before,.dsw-aw-pop *::after{box-sizing:border-box}
.dsw-aw-head{display:flex;align-items:center;gap:6px;min-height:28px;margin-bottom:2px}
.dsw-aw-title{margin:0;flex:1;min-width:0;font-size:14px;font-weight:600;line-height:1.4}
.dsw-aw-close{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#9aa2ac);cursor:pointer;flex:none}
.dsw-aw-close:hover{background:var(--dsw-alias-interactive-bg-hover,#ffffff12);color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsw-aw-help-toggle{flex:none;display:inline-flex;align-items:center;height:24px;margin:0 2px 0 0;padding:0 5px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#9aa2ac);font:inherit;font-size:12px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;transition:background .15s,color .15s}
.dsw-aw-help-toggle:hover{background:var(--dsw-alias-interactive-bg-hover,#ffffff12);color:var(--dsw-alias-label-primary,#e6e6e6)}
.dsw-aw-help-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4080ff);outline-offset:1px}
.dsw-aw-help-toggle[aria-pressed="true"]{color:#3fb950;font-weight:600}
.dsw-aw-help-toggle[aria-pressed="true"]:hover{color:#56d364}
.dsw-aw-helpwrap{display:block;min-width:0}
.dsw-aw-tip{box-sizing:border-box;position:fixed;z-index:1200;padding:8px 10px;border:1px solid rgba(255,255,255,.18);border-radius:8px;background:#2b2f36;color:#f2f5f8;box-shadow:0 10px 28px rgba(0,0,0,.42);font:inherit;font-size:12px;font-weight:400;line-height:1.55;text-align:left;white-space:normal;overflow-wrap:anywhere;pointer-events:none}
.dsw-aw-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;border-top:1px solid var(--dsw-alias-separator-primary,#ffffff14)}
.dsw-aw-label{font-size:13px;font-weight:500;line-height:1.4}
.dsw-aw-hint{margin-top:1px;font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-tertiary,#8b949e);overflow-wrap:anywhere}
.dsw-aw-switch{display:inline-flex;align-items:center;justify-content:space-between;gap:6px;flex:none;min-width:66px;height:28px;padding:0 8px 0 10px;border:1px solid var(--dsw-alias-border-l2,#ffffff30);border-radius:999px;background:var(--dsw-alias-interactive-bg-active,rgba(140,140,140,.28));color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit;font-size:12px;font-weight:700;line-height:1;cursor:pointer;transition:background .15s,border-color .15s,color .15s}
.dsw-aw-switch[aria-checked="true"]{border-color:#2ea043;background:#2ea043;color:#ffffff}
.dsw-aw-switch-text{pointer-events:none;white-space:nowrap}
.dsw-aw-switch-knob{flex:none;width:10px;height:10px;border-radius:50%;background:currentColor;opacity:.9;pointer-events:none}
.dsw-aw-switch-compact{justify-content:flex-start;gap:0;min-width:0;width:38px;height:22px;padding:2px;border-color:var(--dsw-alias-border-l2,#ffffff2b);background:var(--dsw-alias-interactive-bg-active,rgba(140,140,140,.26));color:var(--dsw-alias-label-secondary,#9aa2ac)}
.dsw-aw-switch-compact[aria-checked="true"]{border-color:var(--dsw-alias-label-primary,#e6e6e6);background:var(--dsw-alias-label-primary,#e6e6e6);color:var(--dsw-alias-bg-base,#16171a)}
.dsw-aw-switch-compact .dsw-aw-switch-knob{width:14px;height:14px;opacity:1;transform:translateX(0);transition:transform .15s}
.dsw-aw-switch-compact[aria-checked="true"] .dsw-aw-switch-knob{transform:translateX(16px)}
.dsw-aw-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4080ff);outline-offset:2px}
.dsw-aw-switch:disabled{opacity:.45;cursor:default}
.dsw-aw-block{padding:8px 0;border-top:1px solid var(--dsw-alias-separator-primary,#ffffff14)}
.dsw-aw-block-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:5px}
.dsw-aw-block-title{font-size:13px;font-weight:500;line-height:1.4}
.dsw-aw-block-note{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary,#8b949e);white-space:nowrap}
.dsw-aw-slot{display:flex;align-items:center;gap:8px;margin-top:5px}
.dsw-aw-slot-label{flex:none;width:38px;font-size:11.5px;color:var(--dsw-alias-label-secondary,#9aa2ac)}
.dsw-aw-select{flex:1;min-width:0;width:100%;height:30px;margin:0;padding:3px 6px;border:1px solid var(--dsw-alias-border-l2,#ffffff26);border-radius:7px;background:var(--dsw-alias-bg-base,#151517);color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit;font-size:12.5px;line-height:1.4;outline:none}
.dsw-aw-select:focus{border-color:var(--dsw-alias-brand-primary,#4080ff)}
.dsw-aw-select:disabled{opacity:.45;cursor:default}
.dsw-aw-below{margin-top:4px}
.dsw-aw-btn{display:inline-flex;align-items:center;justify-content:center;width:100%;min-height:31px;margin-top:8px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,#ffffff26);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit;font-size:12.5px;font-weight:500;line-height:1.2;cursor:pointer}
.dsw-aw-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#ffffff10)}
.dsw-aw-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4080ff);outline-offset:1px}
.dsw-aw-btn:disabled{opacity:.45;cursor:default}
.dsw-aw-btn[data-paused="true"]{color:#e3b341;border-color:rgba(227,179,65,.45)}
.dsw-aw-banner{margin:0 0 4px;padding:6px 8px;border-radius:7px;background:rgba(227,179,65,.12);color:var(--dsw-alias-state-warn-primary,#e3b341);font-size:12px;line-height:1.45;overflow-wrap:anywhere}
.dsw-aw-banner[data-tone="err"]{background:rgba(248,81,73,.12);color:var(--dsw-alias-state-error-primary,#f85149)}
.dsw-aw-banner-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dsw-aw-inline{flex:none;padding:2px 8px;border:1px solid currentColor;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:11.5px;cursor:pointer}
.dsw-aw-inline:disabled{opacity:.5;cursor:default}
.dsw-aw-section{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:8px 0 5px;padding-top:8px;border-top:1px solid var(--dsw-alias-separator-primary,#ffffff14)}
.dsw-aw-section-title{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#9aa2ac)}
.dsw-aw-section-note{font-size:11px;color:var(--dsw-alias-label-tertiary,#8b949e)}
.dsw-aw-log{list-style:none;margin:0;padding:0;border:1px solid var(--dsw-alias-border-l1,#ffffff14);border-radius:8px;overflow:hidden}
.dsw-aw-log li{display:flex;flex-direction:column;gap:1px;padding:5px 8px;border-top:1px solid var(--dsw-alias-border-l1,#ffffff14);font-size:12px;min-width:0}
.dsw-aw-log li:first-child{border-top:0}
.dsw-aw-log-main{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
.dsw-aw-log-action{color:var(--dsw-alias-label-primary,#e6e6e6);overflow-wrap:anywhere}
.dsw-aw-log-time{flex:none;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8b949e);font-variant-numeric:tabular-nums}
.dsw-aw-log-detail{font-size:11.5px;color:var(--dsw-alias-label-secondary,#9aa2ac);overflow-wrap:anywhere}
.dsw-aw-empty{padding:9px 8px;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary,#8b949e)}
.dsw-aw-loading{padding:12px 0;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary,#8b949e)}
.dsw-aw-mode{margin:2px 0 2px}
.dsw-aw-mode-label{display:block;margin-bottom:4px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#9aa2ac)}
.dsw-aw-card{margin-top:8px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2,#ffffff24);border-radius:10px}
.dsw-aw-card .dsw-aw-row{padding:7px 0}
.dsw-aw-card .dsw-aw-row:first-child,.dsw-aw-card .dsw-aw-block-head + .dsw-aw-row{border-top:0}
.dsw-aw-card .dsw-aw-block-head{margin-bottom:2px}
.dsw-aw-number{display:flex;align-items:center;gap:6px;flex:none}
.dsw-aw-input{width:72px;height:28px;margin:0;padding:0 7px;border:1px solid var(--dsw-alias-border-l2,#ffffff26);border-radius:6px;background:var(--dsw-alias-bg-base,#151517);color:var(--dsw-alias-label-primary,#e6e6e6);font:inherit;font-size:12.5px;line-height:1.4;text-align:right;outline:none;font-variant-numeric:tabular-nums}
.dsw-aw-input:focus{border-color:var(--dsw-alias-brand-primary,#4080ff)}
.dsw-aw-input:disabled{opacity:.45;cursor:default}
.dsw-aw-unit{font-size:11.5px;color:var(--dsw-alias-label-secondary,#9aa2ac)}
.dsw-aw-select-compact{flex:0 0 auto;width:140px;max-width:58%}
.dsw-aw-warn{margin:6px 0 0;font-size:12px;line-height:1.4;color:var(--dsw-alias-state-warn-primary,#e3b341);overflow-wrap:anywhere}
.dsw-aw-hint-gap{margin-top:6px}
@media (max-width:420px){.dsw-aw-trigger{height:36px;padding:0 10px}}
@media (prefers-reduced-motion:reduce){.dsw-aw-switch,.dsw-aw-switch-compact .dsw-aw-switch-knob{transition:none}}
`;

    function errorText(err) {
      return err && err.message ? err.message : String(err);
    }

    function formatTime(iso) {
      try {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '';
        return d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
      } catch (_) {
        return '';
      }
    }

    function describeEntry(entry) {
      if (!entry || !entry.action) return '';
      const action = entry.action;
      if (action === 'config-updated') return '';
      if (action === 'failover' || action === 'model-switch-persisted') {
        return entry.from && entry.to ? `${entry.from} → ${entry.to}` : '';
      }
      if (action === 'retry-same') {
        return entry.attempt ? `第 ${entry.attempt}${entry.of ? `/${entry.of}` : ''} 次` : '';
      }
      if (action === 'retry-step') {
        const parts = [];
        if (entry.attempt) parts.push(`第 ${entry.attempt}${entry.of ? `/${entry.of}` : ''} 次`);
        if (entry.code) parts.push(CODE_LABELS[entry.code] || entry.code);
        return parts.join(' · ');
      }
      if (action === 'skip-card') {
        return entry.reason ? (REASON_LABELS[entry.reason] || entry.reason) : '';
      }
      if (action === 'answer-card') {
        const given = Array.isArray(entry.answers)
          ? entry.answers.map((a) => {
            if (a && Array.isArray(a.selected) && a.selected.length) return a.selected.join('、');
            if (a && typeof a.custom === 'string' && a.custom) return `“${a.custom}”`;
            return '';
          }).filter(Boolean)
          : [];
        return given.length ? `${entry.by === 'bypass' ? '旁路代答' : '已选'}：${given.join('；')}` : '';
      }
      const parts = [];
      if (entry.code) parts.push(CODE_LABELS[entry.code] || entry.code);
      if (entry.provider || entry.model) parts.push([entry.provider, entry.model].filter(Boolean).join('/'));
      if (entry.reason) parts.push(REASON_LABELS[entry.reason] || entry.reason);
      return parts.join(' · ');
    }

    function choiceValue(provider, model) {
      return JSON.stringify([provider, model]);
    }

    function parseChoice(value) {
      if (typeof value !== 'string' || !value) return null;
      try {
        const pair = JSON.parse(value);
        if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
          return { provider: pair[0], model: pair[1] };
        }
      } catch (_) { /* ignore */ }
      return null;
    }

    async function getState(sessionId) {
      const url = `${API}/state?sessionId=${encodeURIComponent(sessionId || '')}`;
      const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
      let body = null;
      try { body = await res.json(); } catch (_) { body = null; }
      if (!res.ok || !body || !body.ok) throw new Error((body && body.error) || `HTTP ${res.status}`);
      return body.value;
    }

    async function postJson(path, payload) {
      const res = await fetch(`${API}/${path}`, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let body = null;
      try { body = await res.json(); } catch (_) { body = null; }
      if (!res.ok || !body || !body.ok) throw new Error((body && body.error) || `HTTP ${res.status}`);
      return body.value;
    }

    function Shield(props) {
      const size = props.size || 15;
      return h('svg', {
        className: 'dsw-aw-shield',
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: props.color || 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { color: props.color || 'currentColor' },
      },
        h('path', { d: 'M12 2.8 4.8 5.9v5.4c0 4.4 3 8.1 7.2 9.9 4.2-1.8 7.2-5.5 7.2-9.9V5.9L12 2.8Z' }),
        h('path', { d: 'm8.8 12 2.2 2.2 4.2-4.4' }),
      );
    }

    function Switch(props) {
      const checked = Boolean(props.checked);
      const compact = Boolean(props.compact);
      return h('button', {
        type: 'button',
        role: 'switch',
        className: compact ? 'dsw-aw-switch dsw-aw-switch-compact' : 'dsw-aw-switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': props.label,
        disabled: Boolean(props.disabled),
        onClick: props.onToggle,
      },
      compact ? null : h('span', { className: 'dsw-aw-switch-text', 'aria-hidden': true }, checked ? '开启' : '关闭'),
      h('span', { className: 'dsw-aw-switch-knob', 'aria-hidden': true }));
    }

    // Local draft so 2.5s polling cannot overwrite a number while it is being
    // typed. Commits on blur/Enter, reverts on Escape or invalid input.
    function NumberSetting(props) {
      const { value, min, max, unit, label, ariaLabel, disabled, busy, onCommit, onInvalid } = props;
      const [draft, setDraft] = useState(String(value));
      const dirtyRef = useRef(false);
      useEffect(() => {
        if (!dirtyRef.current) setDraft(String(value));
      }, [value]);
      const reset = () => {
        dirtyRef.current = false;
        setDraft(String(value));
      };
      const commit = () => {
        const raw = String(draft).trim();
        const n = Number(raw);
        if (raw === '' || !Number.isInteger(n) || n < min || n > max) {
          onInvalid && onInvalid(`${label}需为 ${min}–${max}${unit ? ` ${unit}` : ''} 的整数`);
          reset();
          return;
        }
        dirtyRef.current = false;
        if (n !== value) {
          const pending = onCommit && onCommit(n);
          if (pending && typeof pending.then === 'function') {
            pending.then((ok) => { if (ok === false) reset(); });
          }
        } else {
          dirtyRef.current = false;
          setDraft(String(n));
        }
      };
      return h('div', { className: 'dsw-aw-number' },
        h('input', {
          type: 'number',
          className: 'dsw-aw-input',
          inputMode: 'numeric',
          min,
          max,
          step: 1,
          value: draft,
          'aria-label': ariaLabel || label,
          disabled: Boolean(disabled) || Boolean(busy),
          onChange: (ev) => { dirtyRef.current = true; setDraft(ev.target.value); },
          onFocus: () => { dirtyRef.current = true; },
          onBlur: commit,
          onKeyDown: (ev) => {
            if (ev.key === 'Enter') { ev.preventDefault(); ev.currentTarget.blur(); }
            if (ev.key === 'Escape') { ev.preventDefault(); reset(); ev.currentTarget.blur(); }
          },
        }),
        unit ? h('span', { className: 'dsw-aw-unit' }, unit) : null);
    }

    function AutoWatchAction(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const modelDirectories = props.modelDirectories;
      // useSession is optional; when present we hide the trigger while the session is not open.
      const openState = typeof props.useSession === 'function' ? props.useSession((s) => (s ? s.openState : undefined)) : 'open';
      const visible = openState === undefined || openState === null || openState === 'open';

      const [open, setOpen] = useState(false);
      const [data, setData] = useState(null);
      const [loadError, setLoadError] = useState('');
      const [busy, setBusy] = useState('');
      const [notice, setNotice] = useState(null);
      const [helpOn, setHelpOn] = useState(false);
      const [tip, setTip] = useState(null);
      const [pos, setPos] = useState({ left: 8, top: 60, width: 340, maxHeight: 560 });
      const [modelState, setModelState] = useState({ status: 'idle', groups: [], error: null });
      const triggerRef = useRef(null);
      const popRef = useRef(null);

      const refresh = useCallback(async () => {
        if (!sessionId) return;
        try {
          const value = await getState(sessionId);
          setData(value);
          setLoadError('');
        } catch (err) {
          setLoadError(errorText(err));
        }
      }, [sessionId]);

      // Status polling: fast while the panel is open, slow while only showing header color.
      useEffect(() => {
        if (!visible || !sessionId) return undefined;
        let cancelled = false;
        let timer = null;
        const tick = async () => {
          await refresh();
          if (!cancelled) timer = setTimeout(tick, open ? 2500 : 30000);
        };
        tick();
        return () => {
          cancelled = true;
          if (timer) clearTimeout(timer);
        };
      }, [visible, open, sessionId, refresh]);

      // Subscribe to the same per-session model directory as the composer's model picker.
      useEffect(() => {
        const service = modelDirectories;
        if (!service || typeof service.directoryFor !== 'function' || !sessionId) return undefined;
        let dir = null;
        try { dir = service.directoryFor(sessionId); } catch (err) {
          setModelState({ status: 'error', groups: [], error: errorText(err) });
          return undefined;
        }
        const store = dir && dir.store;
        if (!store || typeof store.getSnapshot !== 'function') return undefined;
        const sync = () => {
          try {
            const snap = store.getSnapshot();
            if (snap && typeof snap === 'object') setModelState(snap);
          } catch (_) { /* directory store not ready */ }
        };
        sync();
        const unsubscribe = typeof store.subscribe === 'function' ? store.subscribe(sync) : null;
        try {
          const loading = typeof dir.load === 'function' ? dir.load() : null;
          if (loading && typeof loading.catch === 'function') loading.catch(() => {});
        } catch (_) { /* failure is surfaced through the store */ }
        return () => {
          try { if (typeof unsubscribe === 'function') unsubscribe(); } catch (_) { /* ignore */ }
        };
      }, [sessionId, modelDirectories]);

      useEffect(() => {
        if (!visible) setOpen(false);
      }, [visible]);

      // Anchor the panel under the trigger and keep it inside the viewport.
      useEffect(() => {
        if (!open) return undefined;
        const place = () => {
          const el = triggerRef.current;
          if (!el) return;
          const r = el.getBoundingClientRect();
          const vw = window.innerWidth || 360;
          const vh = window.innerHeight || 640;
          const width = Math.min(344, vw - 16);
          const left = Math.max(8, Math.min(r.right - width, vw - width - 8));
          const top = Math.max(8, Math.min(r.bottom + 8, vh - 200));
          setPos({ left: Math.round(left), top: Math.round(top), width, maxHeight: Math.max(180, Math.round(vh - top - 10)) });
        };
        place();
        window.addEventListener('resize', place);
        window.addEventListener('scroll', place, true);
        return () => {
          window.removeEventListener('resize', place);
          window.removeEventListener('scroll', place, true);
        };
      }, [open]);

      // Close on outside pointer or Escape.
      useEffect(() => {
        if (!open) return undefined;
        const onDown = (ev) => {
          const target = ev.target;
          if (triggerRef.current && triggerRef.current.contains(target)) return;
          if (popRef.current && popRef.current.contains(target)) return;
          setOpen(false);
        };
        const onKey = (ev) => {
          if (ev.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('mousedown', onDown, true);
          document.removeEventListener('keydown', onKey);
        };
      }, [open]);

      // Keep this hook above the early return: hooks must run in the same order
      // on every render. Moving it below `if (!visible) return null` made React
      // throw "Rendered more hooks than during the previous render" when a
      // session switched from background to visible, which took the watch
      // button off the screen.
      useEffect(() => {
        if (!open || !helpOn) setTip(null);
      }, [open, helpOn]);

      if (!visible) return null;

      const statusTone = !data ? 'off' : (!data.enabled ? 'off' : (data.pausedAll || data.sessionPaused ? 'warn' : 'ok'));
      const shieldColor = statusTone === 'ok' ? SHIELD_ON : (statusTone === 'warn' ? SHIELD_PAUSED : SHIELD_OFF);
      const statusLabel = !data
        ? (loadError ? '未连接' : '读取中')
        : (!data.enabled ? '已关闭' : (data.pausedAll ? '全部暂停' : (data.sessionPaused ? '已暂停' : '值守中')));

      const config = (data && data.config) || {};
      const audit = Array.isArray(data && data.audit) ? data.audit : [];
      const recent = audit.slice(-4).reverse();
      const savedBackups = Array.isArray(config.backupModels) ? config.backupModels : [];
      const threeSlots = [0, 1, 2].map((i) => {
        const item = savedBackups[i];
        return item && typeof item.provider === 'string' && typeof item.model === 'string' ? { provider: item.provider, model: item.model } : null;
      });
      const savedBypass = config.bypassModel && typeof config.bypassModel.provider === 'string'
        && typeof config.bypassModel.model === 'string'
        ? { provider: config.bypassModel.provider, model: config.bypassModel.model }
        : null;
      const groups = Array.isArray(modelState.groups) ? modelState.groups : [];
      const modelsLoading = modelState.status === 'idle' || modelState.status === 'loading';
      const modelsError = modelState.status === 'error' && modelState.error ? String(modelState.error) : '';
      const availableGroups = groups
        .filter((g) => g && typeof g.id === 'string' && Array.isArray(g.models))
        .map((g) => ({ id: g.id, name: g.name || g.id, models: g.models.filter((m) => m && typeof m.id === 'string') }))
        .filter((g) => g.models.length > 0);
      const effectiveMode = (config.mode === 'off' || config.mode === 'rule' || config.mode === 'rule_bypass')
        ? config.mode
        : (data && data.enabled === false ? 'off' : (savedBypass ? 'rule_bypass' : 'rule'));
      const scanScope = (config.bypassScanScope === 'last_turn' || config.bypassScanScope === 'last_messages' || config.bypassScanScope === 'full_session')
        ? config.bypassScanScope
        : 'last_messages';

      const control = async (action) => {
        setBusy(action);
        setNotice(null);
        try {
          const value = await postJson('control', { action, sessionId });
          setData(value);
        } catch (err) {
          setNotice({ tone: 'err', text: `操作失败：${errorText(err)}` });
        } finally {
          setBusy('');
        }
      };

      const saveConfig = async (patch, marker) => {
        if (busy) return false;
        setBusy(marker);
        setNotice(null);
        try {
          const value = await postJson('config', { config: patch, sessionId });
          setData(value);
          return true;
        } catch (err) {
          setNotice({ tone: 'err', text: `保存失败：${errorText(err)}` });
          return false;
        } finally {
          setBusy('');
        }
      };

      const chooseBackup = (index, raw) => {
        const next = threeSlots.map((item, i) => (i === index ? parseChoice(raw) : item));
        saveConfig({ backupModels: next.filter(Boolean) }, `backup-${index}`);
      };

      // Bypass provider/model are two linked selects fed by the same DSH model
      // directory as the composer. Picking a provider auto-selects its first
      // model; clearing the provider clears the bypass selection.
      const chooseBypassProvider = (providerId) => {
        if (!providerId) { saveConfig({ bypassModel: null }, 'bypass-provider'); return; }
        const group = availableGroups.find((g) => g.id === providerId);
        const first = group ? group.models.find((m) => m && typeof m.id === 'string') : null;
        if (!first) {
          setNotice({ tone: 'err', text: '该服务商没有可用于旁路决策的聊天模型。' });
          return;
        }
        if (savedBypass && savedBypass.provider === providerId) return;
        saveConfig({ bypassModel: { provider: providerId, model: first.id } }, 'bypass-provider');
      };
      const chooseBypassModel = (modelId) => {
        if (!modelId || !savedBypass || !savedBypass.provider) return;
        if (savedBypass.model === modelId) return;
        saveConfig({ bypassModel: { provider: savedBypass.provider, model: modelId } }, 'bypass-model');
      };

      // The explanatory hover cards are opt-in: with 「悬浮简介」 off no hover
      // handler is attached to the other controls. The intro switch itself
      // passes force=true so its own explanation is always discoverable.
      const showTipFor = (text, el, force) => {
        if ((!helpOn && !force) || !text || !el || typeof el.getBoundingClientRect !== 'function') return;
        const r = el.getBoundingClientRect();
        const vw = window.innerWidth || 360;
        const vh = window.innerHeight || 640;
        const width = Math.min(300, vw - 16);
        const left = Math.max(8, Math.min(r.left, vw - width - 8));
        const estimated = 116;
        let top = r.bottom + 6;
        if (top + estimated > vh) top = Math.max(8, r.top - estimated - 6);
        top = Math.max(8, Math.min(top, Math.max(8, vh - 60)));
        setTip({ text, left: Math.round(left), top: Math.round(top), width });
      };
      const helpProps = (text, always) => {
        if (!text || (!helpOn && !always)) return {};
        const show = (ev) => showTipFor(text, ev.currentTarget, always);
        return {
          onMouseEnter: show,
          onMouseLeave: () => setTip(null),
          onFocusCapture: show,
          onBlurCapture: () => setTip(null),
        };
      };
      const toggleHelp = () => {
        if (helpOn) setTip(null);
        setHelpOn(!helpOn);
      };

      const children = [];

      // Header: shield + full name, no status dot. 「悬浮简介」 text is itself the
      // switch (gray = off, green = on), local to this panel session and off on
      // every fresh open. Its own hover help is always attached, even while off.
      children.push(h('div', { className: 'dsw-aw-head', key: 'head' },
        h(Shield, { color: shieldColor, size: 16 }),
        h('h3', { className: 'dsw-aw-title' }, '自动值守'),
        h('button', {
          type: 'button', className: 'dsw-aw-help-toggle',
          'aria-pressed': helpOn, ...helpProps(HELP.help, true), onClick: toggleHelp,
        }, '悬浮简介'),
        h('button', {
          type: 'button', className: 'dsw-aw-close', 'aria-label': '关闭',
          onClick: () => setOpen(false),
        }, h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', 'aria-hidden': true },
          h('path', { d: 'M6 6l12 12M18 6 6 18' }))),
      ));

      if (loadError) {
        children.push(h('div', { className: 'dsw-aw-banner', 'data-tone': 'err', key: 'loaderr' },
          `无法连接值守服务：${loadError}`));
      }
      if (notice) {
        children.push(h('div', { className: 'dsw-aw-banner', 'data-tone': notice.tone, role: 'status', key: 'notice' }, notice.text));
      }

      if (!data) {
        children.push(h('div', { className: 'dsw-aw-loading', key: 'loading' }, loadError ? '暂时读不到值守状态' : '正在读取值守状态…'));
      } else {
        if (data.pausedAll) {
          children.push(h('div', { className: 'dsw-aw-banner', key: 'pausedall' },
            h('div', { className: 'dsw-aw-banner-row' },
              h('span', null, '全部会话已暂停'),
              h('button', {
                type: 'button', className: 'dsw-aw-inline', disabled: Boolean(busy),
                onClick: () => control('resume-all'),
              }, busy === 'resume-all' ? '处理中…' : '恢复全部'))));
        }

        // Mode selector: off / rule only / rule + bypass model.
        children.push(h('div', { className: 'dsw-aw-mode', key: 'mode', ...helpProps(MODE_DESCRIPTIONS[effectiveMode] || '') },
          h('label', { className: 'dsw-aw-mode-label', htmlFor: 'dsw-aw-mode-select' }, '值守模式'),
          h('select', {
            id: 'dsw-aw-mode-select',
            className: 'dsw-aw-select',
            'aria-label': '值守模式',
            value: effectiveMode,
            disabled: Boolean(busy),
            onChange: (ev) => {
              const next = ev.target.value;
              if (next === effectiveMode) return;
              saveConfig({ mode: next }, 'mode');
            },
          }, MODE_ORDER.map((value) => h('option', { key: value, value }, MODE_LABELS[value]))),
        ));

        if (effectiveMode !== 'off') {
          const ruleProviderOn = config.recoverProviderFailures !== false;
          const ruleStalledOn = config.recoverStalledTurns !== false;
          const ruleAutoAnswerOn = config.autoAnswer !== false;
          const rulePreferOn = config.preferRecommended !== false;
          const thresholdSeconds = Math.max(1, Math.round(Number(config.idleTimeoutMs) / 1000) || 90);

          // Rule settings: all four switches default on and can be turned off
          // independently. The threshold only applies to stalled-turn recovery.
          children.push(h('section', { className: 'dsw-aw-card', key: 'rules', 'aria-label': '规则值守设置' },
            h('div', { className: 'dsw-aw-block-head' },
              h('span', { className: 'dsw-aw-block-title' }, '规则值守')),
            h('div', { className: 'dsw-aw-row', ...helpProps(HELP.restoreProvider) },
              h('div', { className: 'dsw-aw-label' }, '恢复供应商/网络故障'),
              h(Switch, {
                checked: ruleProviderOn,
                label: '恢复供应商/网络故障',
                compact: true,
                disabled: Boolean(busy),
                onToggle: () => saveConfig({ recoverProviderFailures: !ruleProviderOn }, 'recoverProviderFailures'),
              })),
            h('div', { className: 'dsw-aw-row', ...helpProps(HELP.restoreStalled) },
              h('div', { className: 'dsw-aw-label' }, '恢复模型静默超时'),
              h(Switch, {
                checked: ruleStalledOn,
                label: '恢复模型静默超时',
                compact: true,
                disabled: Boolean(busy),
                onToggle: () => saveConfig({ recoverStalledTurns: !ruleStalledOn }, 'recoverStalledTurns'),
              })),
            h('div', { className: 'dsw-aw-row', ...helpProps(HELP.autoAnswer) },
              h('div', { className: 'dsw-aw-label' }, '自动选择安全选项'),
              h(Switch, {
                checked: ruleAutoAnswerOn,
                label: '自动选择安全选项',
                compact: true,
                disabled: Boolean(busy),
                onToggle: () => saveConfig({ autoAnswer: !ruleAutoAnswerOn }, 'autoAnswer'),
              })),
            h('div', { className: 'dsw-aw-row', ...helpProps(HELP.preferRecommended) },
              h('div', { className: 'dsw-aw-label' }, '优先推荐项'),
              h(Switch, {
                checked: rulePreferOn,
                label: '优先推荐项',
                compact: true,
                disabled: Boolean(busy),
                onToggle: () => saveConfig({ preferRecommended: !rulePreferOn }, 'preferRecommended'),
              })),
            h('div', { className: 'dsw-aw-row', ...helpProps(HELP.idleTimeout) },
              h('div', { className: 'dsw-aw-label' }, '静默判定阈值'),
              h(NumberSetting, {
                label: '静默判定阈值',
                ariaLabel: '静默判定阈值（秒）',
                value: thresholdSeconds,
                min: 30,
                max: 1800,
                unit: '秒',
                busy: Boolean(busy),
                onCommit: (seconds) => saveConfig({ idleTimeoutMs: seconds * 1000 }, 'idleTimeoutMs'),
                onInvalid: (text) => setNotice({ tone: 'err', text }),
              })),
          ));

          // Bypass model card: NomiFun-style two-step provider/model picker
          // plus the reading knobs. It only exists in "规则 + 旁路模型" mode.
          let bypassCard = null;
          if (effectiveMode === 'rule_bypass') {
            const bypassProvider = savedBypass ? savedBypass.provider : '';
            const bypassModel = savedBypass ? savedBypass.model : '';
            const providerGroup = availableGroups.find((g) => g.id === bypassProvider) || null;
            const providerModels = providerGroup ? providerGroup.models : [];
            const providerKnown = Boolean(providerGroup);
            const modelKnown = Boolean(bypassModel) && providerModels.some((m) => m.id === bypassModel);
            const providerOptions = [h('option', { key: '__placeholder', value: '' }, '选择服务商')];
            if (savedBypass && !providerKnown) {
              providerOptions.push(h('option', { key: '__missing_provider', value: savedBypass.provider }, `${savedBypass.provider}（当前不可用）`));
            }
            for (const g of availableGroups) {
              providerOptions.push(h('option', { key: `p:${g.id}`, value: g.id }, g.name || g.id));
            }
            const modelOptions = [h('option', { key: '__placeholder', value: '' }, bypassProvider ? '选择模型' : '先选择服务商')];
            if (savedBypass && !modelKnown) {
              modelOptions.push(h('option', { key: '__missing_model', value: savedBypass.model }, `${savedBypass.model}（当前不可用）`));
            }
            for (const m of providerModels) modelOptions.push(h('option', { key: `m:${m.id}`, value: m.id }, m.name || m.id));
            const providerDisabled = Boolean(busy) || (availableGroups.length === 0 && !savedBypass);
            const modelDisabled = Boolean(busy) || !savedBypass || providerModels.length === 0;
            const bypassHint = modelsLoading
              ? '正在读取 DSH 模型目录…'
              : modelsError
                ? `DSH 模型目录读取失败：${modelsError}`
                : availableGroups.length === 0
                  ? '没有可用于旁路决策的聊天模型'
                  : null;

            bypassCard = h('section', { className: 'dsw-aw-card', key: 'bypass', 'aria-label': '旁路模型设置' },
              h('div', { className: 'dsw-aw-block-head' },
                h('span', { className: 'dsw-aw-block-title' }, '旁路模型')),
              h('div', { className: 'dsw-aw-helpwrap', ...helpProps(HELP.bypassProvider) },
                h('select', {
                  className: 'dsw-aw-select',
                  'aria-label': '选择服务商',
                  value: bypassProvider,
                  disabled: providerDisabled,
                  onChange: (ev) => chooseBypassProvider(ev.target.value),
                }, providerOptions)),
              h('div', { className: 'dsw-aw-helpwrap dsw-aw-hint-gap', ...helpProps(HELP.bypassModel) },
                h('select', {
                  className: 'dsw-aw-select',
                  'aria-label': '选择模型',
                  value: savedBypass ? bypassModel : '',
                  disabled: modelDisabled,
                  onChange: (ev) => chooseBypassModel(ev.target.value),
                }, modelOptions)),
              bypassHint ? h('div', { className: 'dsw-aw-hint dsw-aw-below' }, bypassHint) : null,
              !savedBypass ? h('div', { className: 'dsw-aw-warn', role: 'alert' }, '请先选择旁路模型') : null,
              h('div', { className: 'dsw-aw-row dsw-aw-hint-gap', ...helpProps(HELP.scanScope) },
                h('div', { className: 'dsw-aw-label' }, '旁路阅读范围'),
                h('select', {
                  className: 'dsw-aw-select dsw-aw-select-compact',
                  'aria-label': '旁路阅读范围',
                  value: scanScope,
                  disabled: Boolean(busy),
                  onChange: (ev) => saveConfig({ bypassScanScope: ev.target.value }, 'bypassScanScope'),
                }, [
                  ['last_turn', '仅最后一轮'],
                  ['last_messages', '最近消息'],
                  ['full_session', '完整会话'],
                ].map(([value, label]) => h('option', { key: value, value }, label)))),
              scanScope === 'last_messages' ? h('div', { className: 'dsw-aw-row', ...helpProps(HELP.recentMessages) },
                h('div', { className: 'dsw-aw-label' }, '最近消息数'),
                h(NumberSetting, {
                  label: '最近消息数',
                  ariaLabel: '最近消息数',
                  value: Math.max(1, Math.round(Number(config.bypassRecentMessages) || 12)),
                  min: 1,
                  max: 100,
                  unit: '条',
                  busy: Boolean(busy),
                  onCommit: (count) => saveConfig({ bypassRecentMessages: count }, 'bypassRecentMessages'),
                  onInvalid: (text) => setNotice({ tone: 'err', text }),
                })) : null,
            );
          }

          // Backup models: up to three, picked from DSH's model directory.
          const backupRows = [0, 1, 2].map((i) => {
            const item = threeSlots[i];
            const value = item ? choiceValue(item.provider, item.model) : '';
            const exists = !item || groups.some((g) => g && g.id === item.provider && Array.isArray(g.models) && g.models.some((m) => m && m.id === item.model));
            const disabled = Boolean(busy) || (i > 0 && !threeSlots[i - 1]);
            const optionChildren = [h('option', { key: '__none', value: '' }, i === 0 ? '不设置（不使用备用模型）' : '不设置')];
            if (item && !exists) {
              optionChildren.push(h('option', { key: '__missing', value }, `${item.provider}/${item.model}（当前不可用）`));
            }
            for (const g of groups) {
              if (!g || !Array.isArray(g.models)) continue;
              const opts = g.models
                .filter((m) => m && typeof m.id === 'string')
                .map((m) => {
                  // A model can only sit in one slot. Hide values already used
                  // by another backup slot so two slots never collapse into one.
                  const otherSlot = threeSlots.findIndex((slot, j) => j !== i && slot && slot.provider === g.id && slot.model === m.id);
                  const label = m.name || m.id;
                  return h('option', {
                    key: `${g.id}/${m.id}`,
                    value: choiceValue(g.id, m.id),
                    disabled: otherSlot >= 0,
                  }, otherSlot >= 0 ? `${label}（已选为备用 ${otherSlot + 1}）` : label);
                });
              if (opts.length) optionChildren.push(h('optgroup', { key: `g:${g.id}`, label: g.name || g.id }, opts));
            }
            return h('div', {
              className: 'dsw-aw-slot',
              key: `slot-${i}`,
              ...helpProps(i === 0 ? HELP.backup1 : i === 1 ? HELP.backup2 : HELP.backup3),
            },
              h('span', { className: 'dsw-aw-slot-label' }, `备用 ${i + 1}`),
              h('select', {
                className: 'dsw-aw-select',
                'aria-label': `备用模型 ${i + 1}`,
                value,
                disabled,
                onChange: (ev) => chooseBackup(i, ev.target.value),
              }, optionChildren));
          });

          let modelsHint = null;
          if (modelsLoading) modelsHint = '正在读取 DSH 模型目录…';
          else if (modelsError) modelsHint = `DSH 模型目录读取失败：${modelsError}`;
          else if (!groups.some((g) => g && Array.isArray(g.models) && g.models.length > 0)) modelsHint = 'DSH 当前没有可用的模型目录。';

          children.push(h('section', { className: 'dsw-aw-card', key: 'backups', 'aria-label': '备用模型设置' },
            h('div', { className: 'dsw-aw-block-head' },
              h('span', { className: 'dsw-aw-block-title' }, '备用模型')),
            backupRows,
            modelsHint ? h('div', { className: 'dsw-aw-hint dsw-aw-below' }, modelsHint) : null,
          ));
          // Required order: rule settings -> backup models -> bypass model.
          if (bypassCard) children.push(bypassCard);
        }

        // Pause / resume this session.
        const pausedHere = Boolean(data.sessionPaused) || Boolean(data.pausedAll);
        const canPause = data.enabled !== false && !data.pausedAll;
        children.push(h('div', {
          key: 'pause',
          className: 'dsw-aw-helpwrap',
          ...helpProps(data.enabled === false ? HELP.pauseOff : data.pausedAll ? HELP.pauseAll : HELP.pause),
        },
        h('button', {
          type: 'button',
          className: 'dsw-aw-btn',
          'data-paused': pausedHere ? 'true' : 'false',
          disabled: Boolean(busy) || !canPause,
          onClick: () => control(data.sessionPaused ? 'resume-session' : 'pause-session'),
        }, busy === 'pause-session' || busy === 'resume-session'
          ? '处理中…'
          : (data.sessionPaused ? '恢复此会话' : '暂停此会话'))));

        // Recent activity.
        children.push(h('div', { className: 'dsw-aw-section', key: 'audit-head' },
          h('span', { className: 'dsw-aw-section-title' }, '最近记录'),
          h('span', { className: 'dsw-aw-section-note' }, '本机审计')));
        if (recent.length === 0) {
          children.push(h('div', { className: 'dsw-aw-log', key: 'log' }, h('div', { className: 'dsw-aw-empty' }, '还没有自动值守记录')));
        } else {
          children.push(h('ul', { className: 'dsw-aw-log', key: 'log' },
            recent.map((entry, i) => {
              const detail = describeEntry(entry);
              return h('li', { key: `${entry.at || ''}-${i}` },
                h('div', { className: 'dsw-aw-log-main' },
                  h('span', { className: 'dsw-aw-log-action' }, ACTION_LABELS[entry.action] || entry.action),
                  h('span', { className: 'dsw-aw-log-time' }, formatTime(entry.at)),
                ),
                detail ? h('div', { className: 'dsw-aw-log-detail' }, detail) : null,
              );
            })));
        }
      }

      const popover = h('div', {
        ref: popRef,
        className: 'dsw-aw-pop',
        role: 'dialog',
        'aria-label': '自动值守',
        style: { left: pos.left, top: pos.top, width: pos.width, maxHeight: pos.maxHeight },
        onScroll: () => { if (tip) setTip(null); },
      }, children);

      const button = h('button', {
        ref: triggerRef,
        type: 'button',
        className: 'dsw-aw-trigger',
        'data-open': open ? 'true' : 'false',
        'aria-haspopup': 'dialog',
        'aria-expanded': open ? 'true' : 'false',
        'aria-label': `自动值守：${statusLabel}`,
        onClick: () => { setOpen((v) => !v); setNotice(null); },
      },
      h(Shield, { color: shieldColor, size: 15 }),
      h('span', null, '自动值守'));

      let floating = null;
      if (open) {
        const tipNode = tip
          ? h('div', {
            className: 'dsw-aw-tip',
            role: 'tooltip',
            style: { left: `${tip.left}px`, top: `${tip.top}px`, width: `${tip.width}px` },
          }, tip.text)
          : null;
        const layer = h(React.Fragment, null, popover, tipNode);
        try {
          floating = ReactDOM && typeof ReactDOM.createPortal === 'function'
            ? ReactDOM.createPortal(layer, document.body)
            : layer;
        } catch (_) {
          floating = layer;
        }
      }

      return h(React.Fragment, null, h('style', { 'data-dsh-auto-watch': '1' }, CSS), button, floating);
    }

    function apply(ctx) {
      ctx.inject(['slots', 'modelDirectories'], (scope) => {
        const service = scope.modelDirectories;
        scope.slots.inject('conversation.session.header.utilities', () => scope.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'dsh-auto-watch',
          order: -3,
          inject: (sessionId) => ({ sessionId, modelDirectories: service }),
        }, AutoWatchAction));
      });
    }

    return { name: NS, inject: ['slots'], apply };
  },
});
