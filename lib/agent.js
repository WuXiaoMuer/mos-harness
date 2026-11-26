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

const uid = (p) => p + crypto.randomBytes(6).toString('hex');

class AgentHarness extends EventEmitter {
  /**
   * @param {object} deps
   *   registry    ToolRegistry
   *   hooks       HookBus
   *   approval    ApprovalEngine
   *   callModel   async (messages, opts) => { content, toolCalls, usage, reasoning }
   *   workspace   工作目录（文件类工具的根）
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
      maxSteps = this.maxSteps,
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
      toolCalls: [],
      outputs: [],
      approvals: [],
      checkpoints: [],
      status: 'running',
      error: null,
      startedAt: started,
    };

    const emit = (type, data = {}) => {
      const ev = { type, runId, at: Date.now(), ...data };
      onEvent(ev);
      this.emit('event', ev);
      return ev;
    };

    // ── 会话开始钩子 ──
    const startHook = await this.hooks.emitPoint('session.start', { runId, prompt }, state);
    if (startHook.blocked) {
      state.status = 'blocked';
      state.error = startHook.reason;
      emit('blocked', { reason: startHook.reason });
      return state;
    }

    emit('run.start', { prompt, model });

    // ── 组装 system prompt ──
    const toolDesc = this.registry.describe(req.perm || {});
    const sysParts = [];
    if (systemPrompt) sysParts.push(systemPrompt);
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
      return state;
    }

    let step = 0;
    let finalText = '';

    while (step < maxSteps) {
      step++;
      emit('step.start', { step, maxSteps });

      // ── 调模型 ──
      let res;
      try {
        res = await this.callModel(this.modelCfg, messages, {
          tools,
          model,
          signal: req.signal,
          onToken: (t) => emit('token', { text: t }),
        });
      } catch (e) {
        state.status = 'error';
        state.error = e.message;
        await this.hooks.emitPoint('error', { error: e.message, step }, state);
        emit('error', { error: e.message, step });
        break;
      }

      if (res?.reasoning) {
        messages.push({ role: 'assistant', content: res.reasoning });
      }

      const text = (res?.content || '').trim();
      if (text) finalText = text;

      const toolCalls = res?.toolCalls || [];

      // 没有工具调用 → 结束
      if (!toolCalls.length) {
        messages.push({ role: 'assistant', content: res.content || '' });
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
        const name = call.function?.name || call.name;
        let args = {};
        try {
          const raw = call.function?.arguments ?? call.arguments ?? '{}';
          args = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
          args = {};
        }

        const round = {
          id: call.id,
          name,
          args,
          status: 'pending',
          startedAt: Date.now(),
        };
        state.toolCalls.push(round);
        emit('tool.call', { name, args, id: call.id, step });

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

        // 审批
        const verdict = this.approval.evaluate(name, {
          danger: this.registry.get(name)?.danger,
          path: args.path,
          command: args.command,
        });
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
        if (verdict.action === 'ask') {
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

        // 真正执行
        try {
          const tool = this.registry.get(name);
          if (!tool) throw new Error(`未知工具：${name}`);
          const out = await tool.run(args, { state, emit, workspace: this.workspace });
          round.status = 'ok';
          round.output = out;
          round.ms = Date.now() - round.startedAt;
          roundResults.push({ id: call.id, name, output: out });
          state.outputs.push({ name, output: out });
          emit('tool.result', { name, ok: true, ms: round.ms, output: preview(out), id: call.id });
        } catch (e) {
          round.status = 'error';
          round.error = e.message;
          round.ms = Date.now() - round.startedAt;
          roundResults.push({ id: call.id, name, error: e.message });
          emit('tool.error', { name, error: e.message, id: call.id });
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
                : typeof r.output === 'string'
                  ? r.output
                  : JSON.stringify(r.output ?? null).slice(0, 6000),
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
              : typeof r.output === 'string'
                ? r.output
                : JSON.stringify(r.output ?? null).slice(0, 6000),
        });
      }

      emit('step.done', { step, tools: roundResults.length });
      await this.hooks.emitPoint('task.step', { step, results: roundResults }, state);
    }

    if (step >= maxSteps && state.status === 'running') {
      state.status = 'max_steps';
      emit('max_steps', { maxSteps });
    } else if (state.status === 'running') {
      state.status = 'done';
    }

    state.messages = messages;
    state.steps = step;
    state.finalText = finalText;
    state.finishedAt = Date.now();
    state.durationMs = state.finishedAt - started;

    await this.hooks.emitPoint('session.end', { runId, status: state.status }, state);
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

module.exports = { AgentHarness };
