'use strict';
/**
 * Agent Harness 核心
 *
 * 能力：
 *  - 规划（Plan）：把复杂任务拆成步骤
 *  - 执行（Execute）：ReAct 循环 —— 思考 → 调工具 → 观察 → 继续
 *  - 子代理（Subagent）：把子任务交给独立上下文执行
 *  - 检查点（Checkpoint）：可回滚的状态快照
 *  - 审批（Approval）：高风险动作前请求确认
 *  - 钩子（Hook）：全流程可拦截
 */
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const guard = require('./guard');

const uid = (p) => p + crypto.randomBytes(6).toString('hex');

/** 把工具输出包装成模型安全可见的字符串 */
function safeToolContent(name, output, maxChars) {
  const raw = typeof output === 'string' ? output : clipText(output, maxChars);
  if (guard.getPolicy().isolation === false) return raw;
  const { text, scan } = guard.isolate(raw, { source: 'tool', id: name, maxChars });
  if (scan.level !== 'none') {
    guard.recordScan(scan, { tool: name });
  }
  return text;
}

class AgentHarness extends EventEmitter {
  /**
   * @param {object} deps
   *   registry    ToolRegistry
   *   hooks       HookBus
   *   approval    ApprovalEngine
   *   callModel   async (messages, opts) => { content, toolCalls, usage, reasoning }
   *   workspace   工作目录（文件类工具的根）
   *   sessionId   会话 id（用于预算/审计归属）
   *   guardOff    true = 跳过 guard（仅测试用）
   */
  constructor(deps) {
    super();
    this.registry = deps.registry;
    this.hooks = deps.hooks;
    this.approval = deps.approval;
    this.callModel = deps.callModel;
    this.workspace = deps.workspace || process.cwd();
    this.checkpointDir = deps.checkpointDir || path.join(this.workspace, '.agent-checkpoints');
    this.maxSteps = deps.maxSteps ?? 20;
    this.maxToolRounds = deps.maxToolRounds ?? 6;
    this.approvalTimeoutMs = deps.approvalTimeoutMs ?? 120000;
    // 执行器默认全自动：跳过 ask 审批，但 deny 规则和钩子仍然生效
    this.autoApprove = deps.autoApprove ?? false;
    this.maxToolResultChars = deps.maxToolResultChars ?? 12000;
    this.maxDurationMs = deps.maxDurationMs ?? 0;
    this.toolRetries = deps.toolRetries ?? 1;
    this.sessionId = deps.sessionId || null;
    this.guardOff = !!deps.guardOff;
  }

  // ───────────────────────── 主循环 ─────────────────────────
  /**
   * 执行一次 Agent 任务
   * @param {object} req { prompt, tools, model, systemPrompt, maxSteps, onEvent }
   */
  async run(req) {
    const {
      prompt,
      tools = [],
      model,
      modelCfg, // 完整的模型配置（含 baseUrl / apiKey）
      systemPrompt = '',
      contextBlock = '',
      maxSteps = this.maxSteps,
      maxDurationMs = this.maxDurationMs,
      autoApprove = this.autoApprove,
      skipSessionHooks = false,
      onEvent = () => {},
    } = req;

    // 优先用请求里的完整配置
    if (modelCfg) this.modelCfg = modelCfg;
    else if (!this.modelCfg) throw new Error('缺少模型配置（modelCfg）');

    const runId = uid('run_');
    const started = Date.now();

    const state = {
      runId,
      prompt,
      model,
      messages: [],
      steps: [],
      stepLog: [],
      toolCalls: [],
      outputs: [],
      approvals: [],
      checkpoints: [],
      status: 'running',
      error: null,
      startedAt: started,
      modelCalls: 0,
      reasoning: '',
      usage: [],
    };

    const ensureActive = () => {
      if (req.signal?.aborted) {
        const e = new Error('任务已取消');
        e.name = 'AbortError';
        throw e;
      }
      if (maxDurationMs && Date.now() - started > maxDurationMs) {
        const e = new Error(`执行超时（>${Math.round(maxDurationMs / 1000)}s）`);
        e.code = 'ETIMEDOUT';
        throw e;
      }
    };

    const emit = (type, data = {}) => {
      const ev = { type, runId, at: Date.now(), ...data };
      onEvent(ev);
      this.emit('event', ev);
      return ev;
    };

    // ── 会话开始钩子 ──
    if (!skipSessionHooks) {
      const startHook = await this.hooks.emitPoint('session.start', { runId, prompt }, state);
      if (startHook.blocked) {
        state.status = 'blocked';
        state.error = startHook.reason;
        emit('blocked', { reason: startHook.reason });
        emit('run.end', { status: state.status, durationMs: Date.now() - started, steps: 0 });
        return state;
      }
    }

    emit('run.start', { prompt, model });

    // ── 组装 system prompt ──
    const toolDesc = this.registry.describe(req.perm || {});
    const sysParts = [];
    if (systemPrompt) sysParts.push(systemPrompt);
    if (contextBlock) sysParts.push('## 已知上下文\n' + contextBlock);
    if (toolDesc) {
      sysParts.push(
        [
          '## 可用工具',
          toolDesc,
          '',
          '## 工作方式',
          '需要外部信息或副作用时，调用工具获取真实结果，不要凭空假设。',
          '工具返回失败时，先读错误信息再决定下一步，不要重复同样的失败调用。',
          '信息足够时直接给出最终答案，不要调用无意义的工具。',
        ].join('\n')
      );
    }

    const messages = [];
    if (sysParts.length) messages.push({ role: 'system', content: sysParts.join('\n\n') });
    messages.push({ role: 'user', content: prompt });

    // ── 用户消息钩子 ──
    const userHook = await this.hooks.emitPoint('user.message', { prompt }, state);
    if (userHook.blocked) {
      state.status = 'blocked';
      state.error = userHook.reason;
      emit('blocked', { reason: userHook.reason });
      emit('run.end', { status: state.status, durationMs: Date.now() - started, steps: 0 });
      return state;
    }
    if (typeof userHook.modified === 'string' && userHook.modified.trim()) {
      messages[messages.length - 1].content = userHook.modified;
      state.prompt = userHook.modified;
    }

    let step = 0;
    let finalText = '';
    let answered = false;

    while (step < maxSteps) {
      ensureActive();
      step++;
      emit('step.start', { step, maxSteps });

      // ── 调模型 ──
      let res;
      try {
        state.modelCalls++;
        // Guard：预算
        if (!this.guardOff && this.sessionId) {
          const b = guard.consume(this.sessionId, { calls: 1 });
          if (!b.ok) {
            state.status = 'budget_exceeded';
            state.error = b.reason;
            emit('budget_exceeded', { reason: b.reason, usage: b.usage });
            break;
          }
        }
        res = await this.callModel(this.modelCfg, messages, {
          tools,
          model,
          signal: req.signal,
          onToken: (t) => emit('token', { text: t }),
        });
      } catch (e) {
        if (e?.name === 'AbortError' || req.signal?.aborted) {
          state.status = 'aborted';
          state.error = '任务已取消';
          emit('aborted', { step });
          break;
        }
        state.status = 'error';
        state.error = e.message;
        await this.hooks.emitPoint('error', { error: e.message, step }, state);
        emit('error', { error: e.message, step });
        break;
      }

      if (res?.reasoning) {
        state.reasoning += res.reasoning;
        emit('reasoning', { text: res.reasoning, step });
      }
      if (res?.usage) {
        state.usage.push(res.usage);
        if (!this.guardOff && this.sessionId) {
          guard.consume(this.sessionId, { tokens: (res.usage.prompt_tokens || 0) + (res.usage.completion_tokens || 0) });
        }
      }

      const text = (res?.content || '').trim();
      if (text) finalText = text;

      const toolCalls = res?.toolCalls || [];

      // 没有工具调用 → 结束
      if (!toolCalls.length) {
        messages.push({ role: 'assistant', content: res.content || '' });
        answered = true;
        state.stepLog.push({ step, final: true, at: Date.now() });
        emit('step.done', { step, text: text.slice(0, 200), final: true });
        break;
      }

      // ── 执行工具 ──
      messages.push({
        role: 'assistant',
        content: res.content || '',
        tool_calls: toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: c.function || { name: c.name, arguments: c.arguments || '{}' },
        })),
      });

      const roundResults = [];
      const roundRejected = [];

      for (const call of toolCalls) {
        ensureActive();
        const name = call.function?.name || call.name;
        let args = {};
        let parseError = null;
        try {
          const raw = call.function?.arguments ?? call.arguments ?? '{}';
          args = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (!args || typeof args !== 'object' || Array.isArray(args)) {
            throw new Error('参数必须是 JSON 对象');
          }
        } catch (e) {
          args = {};
          parseError = e.message;
        }

        const round = {
          id: call.id,
          name,
          args,
          status: 'pending',
          startedAt: Date.now(),
          attempts: 0,
        };
        state.toolCalls.push(round);
        emit('tool.call', { name, args, id: call.id, step });

        if (parseError) {
          round.status = 'error';
          round.error = `参数解析失败：${parseError}`;
          round.ms = 0;
          roundResults.push({ id: call.id, name, error: round.error });
          emit('tool.error', { name, error: round.error, id: call.id });
          messages.push({ role: 'tool', tool_call_id: call.id, content: `错误：${round.error}` });
          continue;
        }

        // 钩子：工具执行前
        const before = await this.hooks.emitPoint('tool.before', { name, args, id: call.id }, state);
        if (before.blocked) {
          round.status = 'blocked';
          round.error = before.reason;
          roundResults.push({ id: call.id, name, error: before.reason });
          emit('tool.blocked', { name, reason: before.reason, id: call.id });
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: `调用被阻止：${before.reason}`,
          });
          continue;
        }

        // 审批：deny 永远生效；autoApprove 只跳过 ask
        const verdict = this.approval.evaluate(name, {
          danger: this.registry.get(name)?.danger,
          path: args.path,
          command: args.command,
        });

        // ── Guard：注入防护 + 动作校验（strict 白名单 / 路径越界 / 危险命令 / SSRF）──
        if (!this.guardOff) {
          // strict 模式：工具白名单
          if (!guard.toolAllowed(name)) {
            const reason = `strict 模式：工具「${name}」不在白名单`;
            round.status = 'denied';
            round.error = reason;
            roundResults.push({ id: call.id, name, error: reason });
            emit('tool.denied', { name, reason, id: call.id, by: 'guard' });
            guard.recordBlock(name, args, { severity: 'high', reason }, { sessionId: this.sessionId });
            messages.push({ role: 'tool', tool_call_id: call.id, content: `操作被拒绝：${reason}` });
            continue;
          }
          // 实参校验
          const av = guard.checkAction(name, args, { workspace: this.workspace });
          if (!av.ok) {
            const reason = av.reason;
            round.status = 'denied';
            round.error = reason;
            roundResults.push({ id: call.id, name, error: reason });
            emit('tool.denied', { name, reason, id: call.id, by: 'guard' });
            guard.recordBlock(name, args, { severity: av.severity || 'high', reason }, { sessionId: this.sessionId });
            messages.push({ role: 'tool', tool_call_id: call.id, content: `操作被拒绝：${reason}` });
            continue;
          }
          // 参数里的注入（模型可能被诱导把注入文本作为参数传入）
          const argText = JSON.stringify(args);
          const argScan = guard.scan(argText, { source: 'tool' });
          if (guard.decide(argScan)) {
            const reason = `参数含疑似注入指令（${argScan.signals.join(', ')}）`;
            round.status = 'denied';
            round.error = reason;
            roundResults.push({ id: call.id, name, error: reason });
            emit('tool.denied', { name, reason, id: call.id, by: 'guard' });
            guard.recordScan(argScan, { tool: name, phase: 'args', sessionId: this.sessionId });
            messages.push({ role: 'tool', tool_call_id: call.id, content: `操作被拒绝：${reason}` });
            continue;
          }
        }

        if (verdict.action === 'deny') {
          round.status = 'denied';
          round.error = verdict.reason;
          roundResults.push({ id: call.id, name, error: `被策略拒绝：${verdict.reason}` });
          emit('tool.denied', { name, reason: verdict.reason, id: call.id });
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: `操作被拒绝：${verdict.reason}`,
          });
          continue;
        }
        if (verdict.action === 'ask' && autoApprove) {
          round.status = 'auto_approved';
          emit('approval.auto', { name, args, reason: verdict.reason, id: call.id });
        } else if (verdict.action === 'ask') {
          round.status = 'awaiting_approval';
          emit('approval.request', { name, args, reason: verdict.reason, id: call.id });
          const ans = await this.approval.request(name, { args, reason: verdict.reason }, this.approvalTimeoutMs);
          state.approvals.push({ name, args, ...ans, at: Date.now() });
          if (!ans.approved) {
            round.status = 'rejected';
            round.error = ans.reason || '用户拒绝';
            roundResults.push({ id: call.id, name, error: `用户拒绝：${round.error}` });
            roundRejected.push(name);
            emit('tool.rejected', { name, reason: round.error, id: call.id });
            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: `用户拒绝执行：${round.error}。不要再调用这个工具，请换一种方式回答。`,
            });
            continue;
          }
          emit('approval.granted', { name, id: call.id });
        }

        // 真正执行；瞬时错误重试一次
        let out;
        for (;;) {
          try {
            const tool = this.registry.get(name);
            if (!tool) throw new Error(`未知工具：${name}`);
            out = await tool.run(args, { state, emit, workspace: this.workspace });
            break;
          } catch (e) {
            const canRetry = round.attempts < this.toolRetries && retryableError(e);
            if (!canRetry) {
              round.status = 'error';
              round.error = e.message;
              round.ms = Date.now() - round.startedAt;
              roundResults.push({ id: call.id, name, error: e.message });
              emit('tool.error', { name, error: e.message, id: call.id });
              break;
            }
            round.attempts++;
            emit('tool.retry', { name, id: call.id, attempt: round.attempts, error: e.message });
            await new Promise((r) => setTimeout(r, 120 * round.attempts));
            ensureActive();
          }
        }

        if (round.status !== 'error') {
          round.status = 'ok';
          round.output = out;
          round.ms = Date.now() - round.startedAt;
          roundResults.push({ id: call.id, name, output: out });
          state.outputs.push({ name, output: out });
          emit('tool.result', { name, ok: true, ms: round.ms, output: preview(out), id: call.id });
        }

        // 钩子：工具执行后
        await this.hooks.emitPoint('tool.after', { name, args, id: call.id, round }, state);
      }

      // ── 防死循环：检测同一工具被反复调用 ──
      const sig = toolCalls
        .map((c) => {
          const n = c.function?.name || c.name;
          const a = c.function?.arguments ?? c.arguments ?? '{}';
          return `${n}:${String(a).slice(0, 120)}`;
        })
        .join('|');
      state.callSignatures = state.callSignatures || [];
      const repeatCount = state.callSignatures.filter((s) => s === sig).length;
      state.callSignatures.push(sig);

      if (repeatCount >= 1) {
        emit('loop_detected', { signature: sig, count: repeatCount + 1 });
        state.status = 'loop_detected';
        state.error = '检测到重复调用同一工具，已中止以避免死循环';
        // 把结果也喂回去，让模型能给出结论
        for (const r of roundResults) {
          messages.push({
            role: 'tool',
            tool_call_id: r.id,
            content:
              r.error !== undefined
                ? `错误：${r.error}`
                : safeToolContent(r.name, r.output, this.maxToolResultChars),
          });
        }
        messages.push({
          role: 'user',
          content: '不要再重复调用同一个工具。请基于已有信息给出最终答案。',
        });
        try {
          const fin = await this.callModel(this.modelCfg, messages, { tools: [], model, signal: req.signal });
          if (fin?.content) {
            finalText = fin.content;
            state.finalText = finalText;
          }
        } catch {
          /* 收尾失败不影响主流程 */
        }
        break;
      }

      // 把结果喂回模型
      for (const r of roundResults) {
        messages.push({
          role: 'tool',
          tool_call_id: r.id,
          content:
            r.error !== undefined
              ? `错误：${r.error}`
              : safeToolContent(r.name, r.output, this.maxToolResultChars),
        });
      }

      emit('step.done', { step, tools: roundResults.length });
      state.stepLog.push({ step, tools: roundResults.length, at: Date.now() });
      await this.hooks.emitPoint('task.step', { step, results: roundResults }, state);
    }

    if (step >= maxSteps && state.status === 'running' && !answered) {
      emit('max_steps', { maxSteps });
      // 步数耗尽但已经有工具结果：强制收尾，别把半成品丢给用户
      try {
        ensureActive();
        state.modelCalls++;
        const fin = await this.callModel(
          this.modelCfg,
          [
            ...messages,
            {
              role: 'user',
              content: '步骤预算已用完。请直接基于上面已经拿到的工具结果给出最终答案；信息不足就说明缺什么，不要再调用工具。',
            },
          ],
          { tools: [], model, signal: req.signal, noTools: true }
        );
        if (fin?.content?.trim()) {
          finalText = fin.content.trim();
          state.status = 'done';
        } else {
          state.status = 'max_steps';
        }
      } catch {
        state.status = 'max_steps';
      }
    } else if (state.status === 'running') {
      state.status = 'done';
    }

    state.messages = messages;
    state.steps = step;
    state.finalText = finalText;
    state.finishedAt = Date.now();
    state.durationMs = state.finishedAt - started;

    if (!skipSessionHooks) await this.hooks.emitPoint('session.end', { runId, status: state.status }, state);
    emit('run.end', { status: state.status, durationMs: state.durationMs, steps: step });

    return state;
  }

  // ───────────────────────── 规划器 ─────────────────────────
  /**
   * 让模型把任务拆成步骤
   */
  async plan(req) {
    const { prompt, model, modelCfg, signal } = req;
    const sys =
      '你是任务规划器。把用户目标拆成 3-8 个可执行步骤，每步一行，不要编号以外的解释。' +
      '步骤要具体可验证，避免"了解背景"这类空话。';

    if (modelCfg) this.modelCfg = modelCfg;

    const res = await this.callModel(
      this.modelCfg,
      [
        { role: 'system', content: sys },
        { role: 'user', content: prompt },
      ],
      { model, signal, noTools: true }
    );

    const steps = String(res?.content || '')
      .split('\n')
      .map((l) => l.replace(/^\s*[-*\d.)\s]+/, '').trim())
      .filter((l) => l.length > 1);

    return { steps, raw: res?.content || '' };
  }

  // ───────────────────────── 子代理 ─────────────────────────
  /**
   * 把子任务交给一个独立上下文的子代理执行
   * @param {object} req { task, model, tools, systemPrompt, parentState }
   */
  async spawnSubagent(req) {
    const { task, model, modelCfg, tools = [], systemPrompt = '', parentState, onEvent } = req;

    // 子代理继承父级的模型配置
    const childCfg = modelCfg || this.modelCfg;
    if (childCfg) this.modelCfg = childCfg;

    const child = new AgentHarness({
      registry: this.registry,
      hooks: this.hooks,
      approval: this.approval,
      callModel: this.callModel,
      workspace: this.workspace,
      maxSteps: req.maxSteps ?? 8,
    });

    const emit = (type, data = {}) => {
      const ev = { type, at: Date.now(), ...data };
      onEvent?.(ev);
    };

    const result = await child.run({
      prompt: task,
      tools,
      model,
      modelCfg: childCfg,
      systemPrompt:
        systemPrompt ||
        '你是子代理，负责完成一个明确的自包含子任务。完成后用一段话总结结论和产物路径。',
      onEvent: (ev) => emit('subagent.' + ev.type, ev),
    });

    emit('subagent.done', { status: result.status, ms: result.durationMs });
    return result;
  }

  /** 并行跑多个子代理 */
  async spawnParallel(tasks, req = {}) {
    const { model, modelCfg, tools = [], systemPrompt, onEvent } = req;
    const cfg = modelCfg || this.modelCfg;
    return Promise.all(
      tasks.map((t) =>
        this.spawnSubagent({
          task: typeof t === 'string' ? t : t.task,
          model,
          modelCfg: cfg,
          tools,
          systemPrompt,
          onEvent: (ev) => onEvent?.({ ...ev, task: t }),
        })
      )
    );
  }

  // ───────────────────────── 检查点 ─────────────────────────
  /**
   * 保存检查点（用于回滚）
   */
  async checkpoint(runId, label = '') {
    const id = uid('ck_');
    const dir = path.join(this.checkpointDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    const snap = {
      id,
      runId,
      label,
      at: Date.now(),
      files: this.snapshotWorkspace(),
    };
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(snap, null, 2), 'utf8');
    return snap;
  }

  /** 采集工作区文件清单（只记元信息，避免大文件） */
  snapshotWorkspace() {
    const out = [];
    const walk = (dir, depth = 0) => {
      if (depth > 4) return;
      let items;
      try {
        items = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const it of items) {
        if (it.name.startsWith('.') || it.name === 'node_modules') continue;
        const full = path.join(dir, it.name);
        if (it.isDirectory()) {
          walk(full, depth + 1);
        } else {
          try {
            const st = fs.statSync(full);
            out.push({ path: path.relative(this.workspace, full), size: st.size, mtime: st.mtimeMs });
          } catch {
            /* 忽略 */
          }
        }
      }
    };
    try {
      walk(this.workspace);
    } catch {
      /* 忽略 */
    }
    return out.slice(0, 2000);
  }

  /** 列出检查点 */
  listCheckpoints(runId) {
    const dir = path.join(this.checkpointDir, runId || '');
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
          try {
            return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }
}

function preview(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
  return s.length > 600 ? s.slice(0, 600) + '…' : s;
}

/** 工具结果给模型前截断，避免一次读大文件把上下文撑爆 */
function clipText(v, max = 12000) {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? null);
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n…（已截断，原长 ${s.length} 字符）`;
}

/** 只重试瞬时错误；参数错、未知工具不重试 */
function retryableError(e) {
  const msg = `${e?.code || ''} ${e?.message || e}`;
  return /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EPIPE|socket hang up|network|fetch failed|HTTP 429|HTTP 5\d\d/i.test(msg);
}

module.exports = { AgentHarness };

