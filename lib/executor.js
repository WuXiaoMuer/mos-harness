'use strict';
/**
 * MOS 魔思 · 任务图执行器
 *
 * 设计目标：在现有 Harness（Registry / Hooks / Approval / ReAct）之上，
 * 加一层「目标 → 计划 → 调度 → 校验 → 汇总」的执行器，而不是再写一套工具系统。
 *
 * 核心流程：
 *   目标
 *    ├─ 上下文召回（长期记忆 + 知识库）
 *    ├─ 规划器：把目标拆成 DAG（节点 + 依赖）
 *    ├─ 调度器：依赖满足的节点并行跑，每个节点是一个独立 ReAct 循环
 *    ├─ 校验器：检查节点输出是否完成目标，不通过就带修正意见重试
 *    ├─ 汇总器：把所有节点结果合成最终回答
 *    └─ 持久化：每个节点结束落盘，可从中断处恢复
 *
 * 理论对应：
 *   - ReAct：节点内部的 思考 → 工具 → 观察 循环
 *   - Plan-and-Execute：先规划后执行，规划结果可检查
 *   - Reflexion：节点失败/校验不通过时带反思重试
 *   - DAG orchestration：只让依赖满足的节点开始，独立节点并行
 *   - Durable execution：状态落盘，支持 resume
 *   - Context engineering：规划前召回记忆/知识库，节点只带必要上下文
 */
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const guard = require('./guard');
const policylib = require('./policy');
const previewlib = require('./preview');
const reportlib = require('./report');
const { AgentHarness } = require('./agent');

const uid = (p) => p + crypto.randomBytes(6).toString('hex');
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const safeRunId = (id) => {
  const s = String(id || '').trim();
  return RUN_ID_RE.test(s) ? s : '';
};

const MAX_CONTEXT_CHARS = 6000;

function clip(text, max = 4000) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, max) + `\n…（截断，原长 ${s.length} 字）`;
}

/**
 * 把工具返回值压成一段给校验器看的摘要。
 * 校验器需要知道「工具到底返回了什么」才能判断节点结论是否有依据，
 * 但不能把整份原始输出（可能是几 MB 的文件内容）塞进上下文。
 */
function summarizeToolOutput(output, max = 400) {
  if (output === null || output === undefined) return '';
  let s;
  if (typeof output === 'string') {
    s = output;
  } else {
    try {
      s = JSON.stringify(output);
    } catch {
      return '（无法序列化）';
    }
  }
  if (s === undefined) return '';
  // 单行化，避免占满上下文
  s = s.replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : s.slice(0, max) + `…（共 ${s.length} 字）`;
}

/** 从模型输出里尽量抠出 JSON（允许 ```json 包裹、前后有解释） */
function parseJsonLoose(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function hasCycle(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const mark = new Map(); // 0 未访问 1 访问中 2 完成
  const visit = (id) => {
    const m = mark.get(id) || 0;
    if (m === 1) return true;
    if (m === 2) return false;
    mark.set(id, 1);
    const n = byId.get(id);
    for (const d of n?.deps || []) {
      if (!byId.has(d)) continue;
      if (visit(d)) return true;
    }
    mark.set(id, 2);
    return false;
  };
  return nodes.some((n) => visit(n.id));
}

/** 规范化规划器输出；非法就退回单节点 */
function normalizePlan(raw, fallbackGoal, maxNodes = 8) {
  const list = Array.isArray(raw?.nodes) ? raw.nodes : [];
  const nodes = [];
  const seen = new Set();

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    let id = String(item.id || '').trim().replace(/[^A-Za-z0-9_-]/g, '');
    if (!id || seen.has(id)) id = `n${nodes.length + 1}`;
    if (seen.has(id)) continue;

    const goal = String(item.goal || item.task || item.title || '').trim();
    if (!goal) continue;

    const deps = Array.isArray(item.deps)
      ? item.deps.map((d) => String(d).trim()).filter((d) => d && d !== id)
      : [];
    const tools = Array.isArray(item.tools)
      ? item.tools.map((t) => String(t).trim()).filter(Boolean)
      : [];

    seen.add(id);
    nodes.push({
      id,
      title: String(item.title || goal).slice(0, 80),
      goal: goal.slice(0, 4000),
      deps: [...new Set(deps)],
      tools: [...new Set(tools)],
      verify: typeof item.verify === 'string' ? item.verify.slice(0, 500) : '',
      maxSteps: Number(item.maxSteps) > 0 ? Math.min(Number(item.maxSteps), 20) : 0,
    });
    if (nodes.length >= maxNodes) break;
  }

  // deps 里可能有前向引用；先按有效 id 过滤，再检查环
  const valid = new Set(nodes.map((n) => n.id));
  for (const n of nodes) n.deps = n.deps.filter((d) => valid.has(d));

  if (!nodes.length) {
    return {
      nodes: [{ id: 'n1', title: '直接执行', goal: fallbackGoal, deps: [], tools: [], verify: '', maxSteps: 0 }],
      final: '',
      source: 'fallback',
      raw: raw ? JSON.stringify(raw).slice(0, 1000) : '',
    };
  }

  if (hasCycle(nodes)) {
    return {
      nodes: [{ id: 'n1', title: '直接执行', goal: fallbackGoal, deps: [], tools: [], verify: '', maxSteps: 0 }],
      final: '',
      source: 'fallback',
      raw: '规划结果存在循环依赖，已退回单节点',
    };
  }

  return {
    nodes,
    final: String(raw?.final || '').slice(0, 2000),
    source: raw?.source || 'model',
    raw: '',
  };
}

/** 拓扑顺序；有环时按原顺序 */
function topoOrder(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = [];
  const mark = new Map();
  const visit = (n) => {
    const m = mark.get(n.id) || 0;
    if (m) return;
    mark.set(n.id, 1);
    for (const d of n.deps || []) {
      const dep = byId.get(d);
      if (dep) visit(dep);
    }
    mark.set(n.id, 2);
    out.push(n);
  };
  for (const n of nodes) visit(n);
  return out;
}

class AgentExecutor extends EventEmitter {
  constructor(deps) {
    super();
    this.registry = deps.registry;
    this.hooks = deps.hooks;
    this.approval = deps.approval;
    this.callModel = deps.callModel;
    // token 统计：原来执行器完全不记用量，汇报卡里 tokens 恒为 0。
    // 这里包一层，把每次模型调用返回的 usage 累加到一个可变计数器上，
    // 由 run() 在收尾时写进 state.budget。
    const rawCallModel = deps.callModel;
    this._usage = { tokens: 0, promptTokens: 0, completionTokens: 0, calls: 0 };
    this.callModel = async (cfg, messages, opts) => {
      const r = await rawCallModel(cfg, messages, opts);
      const u = r && r.usage;
      if (u && typeof u === 'object') {
        const total = Number(u.total_tokens)
          || (Number(u.prompt_tokens) || 0) + (Number(u.completion_tokens) || 0);
        this._usage.tokens += Number.isFinite(total) ? total : 0;
        this._usage.promptTokens += Number(u.prompt_tokens) || 0;
        this._usage.completionTokens += Number(u.completion_tokens) || 0;
      }
      this._usage.calls++;
      return r;
    };
    this.workspace = deps.workspace || process.cwd();
    this.dataDir = deps.dataDir || path.join(this.workspace, 'data');
    this.runsDir = path.join(this.dataDir, 'runs');
    this.contextProvider = deps.contextProvider || null;

    // 策略：能力开关 + 预算统一来源。旧的扁平 deps.* 仍兼容（映射到 budget），
    // 但显式传入的 policy 优先级更高。
    const explicit = deps.policy || {};
    const legacy = {
      concurrency: deps.concurrency,
      maxNodes: deps.maxNodes,
      nodeMaxSteps: deps.nodeMaxSteps,
      maxDurationMs: deps.maxDurationMs,
      maxModelCalls: deps.maxModelCalls,
      maxRetries: deps.maxRetries,
    };
    this.policy = policylib.resolve({
      ...(deps.verifyByDefault === false && explicit.verify === undefined ? { verify: false } : {}),
      ...explicit,
      budget: { ...legacy, ...(explicit.budget || {}) },
    });
    this.maxToolResultChars = deps.maxToolResultChars ?? 12000;
    this.autoApprove = deps.autoApprove ?? true;
  }
  get concurrency() { return this.policy.budget.concurrency; }
  get maxNodes() { return this.policy.budget.maxNodes; }
  get nodeMaxSteps() { return this.policy.budget.nodeMaxSteps; }
  get maxDurationMs() { return this.policy.budget.maxDurationMs; }
  get maxModelCalls() { return this.policy.budget.maxModelCalls; }
  get maxRetries() { return this.policy.budget.maxRetries; }
  get verifyByDefault() { return this.policy.verify; }

  /** 运行时切换策略（来自 /api/policy）。返回生效后的策略与代价估算。 */
  setPolicy(input) {
    this.policy = policylib.resolve({ ...input, budget: { ...this.policy.budget, ...(input?.budget || {}) } });
    return { policy: this.policy, ...policylib.describe(this.policy) };
  }

  // ───────────────────────── 对外入口 ─────────────────────────
  async run(req) {
    const prompt = String(req.prompt || '').trim();
    if (!prompt) throw new Error('任务目标不能为空');
    if (!req.modelCfg) throw new Error('缺少模型配置（modelCfg）');

    // 每次运行重置用量计数
    this._usage = { tokens: 0, promptTokens: 0, completionTokens: 0, calls: 0 };

    const state = {
      id: safeRunId(req.runId) || uid('run_'),
      goal: prompt,
      configId: req.configId || req.modelCfg.id || '',
      model: req.model || req.modelCfg.model || '',
      systemPrompt: String(req.systemPrompt || ''),
      concurrency: Number(req.concurrency) > 0 ? Math.min(Number(req.concurrency), 8) : this.concurrency,
      status: 'running',
      plan: null,
      nodes: [],
      nodeResults: {},
      finalText: '',
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: 0,
      resumed: false,
      budget: { modelCalls: 0, maxModelCalls: this.maxModelCalls },
      events: [],   // 事件累积，任务结束时生成汇报
    };

    return this._drive(state, req, { resume: false });
  }

  async resume(runId, req) {
    const saved = await this.getRun(runId);
    if (!saved) throw new Error('找不到这次运行：' + runId);
    if (saved.status === 'done' && !req.force) return saved;
    if (!req.modelCfg) throw new Error('缺少模型配置（modelCfg）');

    const rid = safeRunId(saved.id) || safeRunId(runId) || uid('run_');
    const state = {
      id: rid,
      goal: saved.goal,
      configId: req.configId || saved.configId || '',
      model: req.model || saved.model || '',
      systemPrompt: String(req.systemPrompt || ''),
      concurrency: Number(req.concurrency) > 0 ? Math.min(Number(req.concurrency), 8) : this.concurrency,
      status: 'running',
      plan: saved.plan || null,
      nodes: (saved.nodes || []).map((n) => ({
        ...n,
        status: n.status === 'done' ? 'done' : 'pending',
        error: null,
      })),
      nodeResults: saved.nodeResults || {},
      finalText: '',
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
      durationMs: 0,
      resumed: true,
      budget: { modelCalls: 0, maxModelCalls: this.maxModelCalls },
    };

    return this._drive(state, req, { resume: true });
  }

  // ───────────────────────── 主流程 ─────────────────────────
  async _drive(state, req, { resume }) {
    const emit = (type, data = {}) => {
      const ev = { type, runId: state.id, at: Date.now(), ...data };
      // 累积到 state.events，供任务结束时生成汇报
      if (Array.isArray(state.events) && state.events.length < 2000) state.events.push(ev);
      try {
        req.onEvent?.(ev);
      } catch {
        /* 前端回调异常不能影响执行 */
      }
      this.emit('event', ev);
      return ev;
    };

    // 本次运行的策略：全局策略 + 请求级覆盖（不改全局）
    const runPolicy = req.policy ? policylib.resolve({ ...this.policy, ...req.policy, budget: { ...this.policy.budget, ...(req.policy.budget || {}) } }) : this.policy;
    const ctx = {
      modelCfg: req.modelCfg,
      model: req.model || req.modelCfg.model,
      systemPrompt: state.systemPrompt || '',
      tools: req.tools || this.registry.schemas(req.perm || {}),
      contextText: '',
      policy: runPolicy,
      verify: req.verify ?? runPolicy.verify,
      autoApprove: req.autoApprove !== false,
      modelCalls: 0,
      debateCalls: 0,   // 辩论单独计数，受 maxDebateCalls 约束
      signal: req.signal,
    };

    try {
      state.status = 'running';
      state.error = null;

      if (!resume) {
        const startHook = await this.hooks.emitPoint(
          'session.start',
          { runId: state.id, prompt: state.goal, engine: 'executor' },
          state
        );
        if (startHook.blocked) {
          state.status = 'blocked';
          state.error = startHook.reason;
          emit('blocked', { reason: startHook.reason });
          throw Object.assign(new Error(startHook.reason), { code: 'EBLOCKED' });
        }
        const userHook = await this.hooks.emitPoint('user.message', { prompt: state.goal }, state);
        if (userHook.blocked) {
          state.status = 'blocked';
          state.error = userHook.reason;
          emit('blocked', { reason: userHook.reason });
          throw Object.assign(new Error(userHook.reason), { code: 'EBLOCKED' });
        }
        if (typeof userHook.modified === 'string' && userHook.modified.trim()) {
          state.goal = userHook.modified.trim();
        }

        emit('run.start', { goal: state.goal, model: ctx.model, engine: 'executor', resumed: false });

        ctx.contextText = await this._recall(state.goal, req, emit);
        if (ctx.contextText) emit('context.ready', { chars: ctx.contextText.length });

        this._checkBudget(state, ctx);
        state.plan = await this.plan({
          prompt: state.goal,
          modelCfg: ctx.modelCfg,
          model: ctx.model,
          signal: ctx.signal,
          contextText: ctx.contextText,
          maxNodes: req.maxNodes || this.maxNodes,
          tools: ctx.tools,
          emit,
        });
        ctx.modelCalls++;
        state.budget.modelCalls = ctx.modelCalls;
      } else {
        emit('run.start', { goal: state.goal, model: ctx.model, engine: 'executor', resumed: true });
        if (!state.plan) {
          state.plan = normalizePlan(null, state.goal, this.maxNodes);
        }
      }

      state.nodes = state.plan.nodes.map((n) => ({
        ...n,
        status: state.nodeResults[n.id]?.status === 'done' ? 'done' : 'pending',
        attempts: 0,
        ms: 0,
        error: null,
        verified: state.nodeResults[n.id]?.verified ?? null,
        finalText: state.nodeResults[n.id]?.finalText || '',
      }));

      emit('plan.created', {
        nodes: publicNodes(state.nodes),
        source: state.plan.source || (resume ? 'resume' : 'model'),
      });
      await this._save(state);

      await this._executePlan(state, ctx, emit);

      if (state.status === 'running') {
        await this._synthesize(state, ctx, emit);
        if (state.status === 'running') {
          state.status = state.nodes.every((n) => n.status === 'done') ? 'done' : 'partial';
        }
      }

      emit('run.result', {
        ok: state.status === 'done',
        status: state.status,
        finalText: state.finalText,
        nodes: state.nodes.length,
        durationMs: Date.now() - state.startedAt,
      });
    } catch (e) {
      if (e?.code === 'EBLOCKED') {
        /* 钩子已设置状态 */
      } else if (e?.name === 'AbortError' || req.signal?.aborted) {
        state.status = 'aborted';
        state.error = '任务已取消';
        emit('aborted', { error: state.error });
      } else {
        state.status = 'error';
        state.error = e.message;
        emit('error', { error: e.message });
      }
      if (!state.finalText) state.finalText = fallbackSummary(state);
      emit('run.result', {
        ok: false,
        status: state.status,
        finalText: state.finalText,
        error: state.error,
        nodes: state.nodes.length,
        durationMs: Date.now() - state.startedAt,
      });
    } finally {
      state.finishedAt = Date.now();
      state.durationMs = state.finishedAt - state.startedAt;
      state.budget.modelCalls = ctx.modelCalls;
      // 把累计的 token 用量落到 state 和事件流里，供汇报卡与前端统计使用
      state.usage = {
        tokens: this._usage.tokens,
        promptTokens: this._usage.promptTokens,
        completionTokens: this._usage.completionTokens,
        calls: this._usage.calls,
      };
      emit('usage', { usage: { total_tokens: this._usage.tokens, prompt_tokens: this._usage.promptTokens, completion_tokens: this._usage.completionTokens } });
      try {
        await this.hooks.emitPoint('session.end', { runId: state.id, status: state.status }, state);
      } catch {
        /* 钩子异常不影响收尾 */
      }
      await this._save(state).catch(() => {});
      // 生成工作汇报：做了什么、产出了什么、有什么问题、下一步
      let report = null;
      try {
        report = reportlib.build(state.events || [], {
          goal: state.goal,
          startedAt: state.startedAt,
          endedAt: state.endedAt || Date.now(),
        });
        emit('run.report', { report });
      } catch (e) {
        // 汇报失败不能影响任务本身
        emit('run.report', { error: e.message });
      }
      emit('run.end', {
        status: state.status,
        durationMs: state.durationMs,
        nodes: state.nodes.length,
        modelCalls: ctx.modelCalls,
        hasReport: !!report,
      });

      // 每次跑完顺手清一遍历史运行记录，避免 runs/ 无限增长。
      // 失败不影响任务结果。
      try { await this._pruneRuns(); } catch { /* ignore */ }
    }

    return state;
  }

  // ───────────────────────── 规划 ─────────────────────────
  async plan({ prompt, modelCfg, model, signal, contextText = '', maxNodes = this.maxNodes, tools, emit = () => {} }) {
    // 真实可用的工具名，写进提示词约束规划器，避免它编造不存在的工具
    const toolNames = (Array.isArray(tools) ? tools : [])
      .map((t) => t?.function?.name || t?.name)
      .filter(Boolean);
    const sys = [
      '你是 MOS 魔思 的任务规划器。',
      '把用户目标拆成 1-8 个可执行节点，节点之间用 deps 表示依赖。',
      '只输出严格 JSON，不要 markdown 代码块，不要解释。',
      '格式：',
      '{"nodes":[{"id":"n1","title":"短标题","goal":"这个节点要完成什么，具体可验证","deps":[],"tools":["fs_read"],"verify":"怎么判断完成"}],"final":"最终要交付什么"}',
      '规则：',
      '1. 节点要具体，禁止“了解背景”“分析需求”这类空话。',
      '2. 能并行的读操作不要互相依赖；有写操作时按真实先后顺序加 deps。',
      '3. deps 只能引用前面已经出现的节点 id。',
      '4. 简单任务就输出 1 个节点，不要硬拆。',
      '5. 节点 goal 要自包含，执行节点看不到完整对话。',
      // 关键：把真实可用的工具名写进提示词。
      // 原来不给，规划器会自己编 shell / grep / list_dir，
      // 执行时按名字过滤后一个工具都不剩，节点只能空转。
      toolNames.length
        ? `6. tools 只能从这个清单里选（写别的名字无效）：${toolNames.join('、')}。`
        : '6. tools 留空数组即可。',
    ].join('\n');

    const user = [
      '用户目标：',
      prompt,
      contextText ? '\n可用上下文（规划时参考，不要编造）：\n' + clip(contextText, 3000) : '',
      '\n请输出 JSON 计划。',
    ].join('\n');

    try {
      const res = await this.callModel(
        modelCfg,
        [
          { role: 'system', content: sys },
          { role: 'user', content: user },
        ],
        { model, signal, tools: [], noTools: true }
      );
      const parsed = parseJsonLoose(res?.content || '');
      const plan = normalizePlan(parsed, prompt, maxNodes);
      plan.raw = clip(res?.content || '', 1500);
      return plan;
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      const plan = normalizePlan(null, prompt, maxNodes);
      plan.error = e.message;
      return plan;
    }
  }

  // ───────────────────────── 调度 ─────────────────────────
  async _executePlan(state, ctx, emit) {
    const pending = new Map();
    for (const n of state.nodes) {
      if (n.status !== 'done') pending.set(n.id, n);
    }

    const running = new Map();

    const markBlocked = (n, reason) => {
      n.status = 'blocked';
      n.error = reason;
      n.ms = 0;
      pending.delete(n.id);
      state.nodeResults[n.id] = { id: n.id, status: 'blocked', finalText: '', error: reason, ms: 0 };
      emit('node.done', { nodeId: n.id, status: 'blocked', error: reason, ms: 0 });
    };

    while (pending.size || running.size) {
      this._checkBudget(state, ctx);

      // 依赖失败/被阻断的节点直接标记，避免永远等下去
      let changed = true;
      while (changed) {
        changed = false;
        for (const n of [...pending.values()]) {
          for (const d of n.deps || []) {
            if (pending.has(d)) continue; // 依赖节点还要重试，先别判死
            const r = state.nodeResults[d];
            if (r && (r.status === 'failed' || r.status === 'blocked' || r.status === 'skipped')) {
              markBlocked(n, `依赖节点 ${d} 未成功`);
              changed = true;
              break;
            }
          }
        }
      }

      const ready = [...pending.values()]
        .filter((n) => (n.deps || []).every((d) => state.nodeResults[d]?.status === 'done'))
        .sort((a, b) => state.nodes.indexOf(a) - state.nodes.indexOf(b));

      for (const n of ready) {
        if (running.size >= (state.concurrency || this.concurrency)) break;
        pending.delete(n.id);
        n.status = 'running';
        n.startedAt = Date.now();
        emit('node.start', {
          nodeId: n.id,
          title: n.title,
          attempt: n.attempts + 1,
          total: state.nodes.length,
        });

        const p = (async () => {
          try {
            const result = await this._runNodeWithRetry(n, state, ctx, emit);
            state.nodeResults[n.id] = result;
            n.status = result.status;
            n.finalText = result.finalText || '';
            n.error = result.error || null;
            n.verified = result.verified ?? null;
            n.ms = result.ms || 0;
            n.attempts = result.attempts || 0;
            emit('node.done', {
              nodeId: n.id,
              status: n.status,
              ms: n.ms,
              chars: (n.finalText || '').length,
              verified: n.verified,
              error: n.error,
            });
          } catch (e) {
            n.status = e?.name === 'AbortError' ? 'aborted' : 'failed';
            n.error = e.message;
            n.ms = Date.now() - (n.startedAt || Date.now());
            if (e?.name === 'AbortError' || ctx.signal?.aborted) state.status = 'aborted';
            state.nodeResults[n.id] = {
              id: n.id,
              status: n.status,
              finalText: '',
              error: e.message,
              ms: n.ms,
            };
            emit('node.failed', { nodeId: n.id, error: e.message });
          } finally {
            running.delete(n.id);
            await this._save(state).catch(() => {});
          }
        })();

        running.set(n.id, p);
      }

      if (!running.size) {
        if (pending.size) {
          for (const n of pending.values()) markBlocked(n, '依赖关系无法满足（可能存在环）');
        }
        break;
      }

      await Promise.race(running.values());
    }
  }

  async _runNodeWithRetry(node, state, ctx, emit) {
    // 策略要提到循环之前：第 608 行重试判断会用到它。
    // 原来声明在 626 行（辩论分支里），const 的 TDZ 会让任何失败节点
    // 抛 ReferenceError: Cannot access 'pol' before initialization，
    // 导致 maxRetries 永久失效、重试形同虚设。
    const pol = ctx.policy || this.policy;
    let attempt = 0;
    let fix = '';

    for (;;) {
      this._checkBudget(state, ctx);
      const res = await this._runNode(node, state, ctx, fix, emit);

      if (res.status !== 'done') {
        if (attempt < (pol?.budget?.maxRetries ?? this.maxRetries)) {
          attempt++;
          fix = `上次执行未完成：${res.error || res.status}。请修正后重试。`;
          emit('node.retry', { nodeId: node.id, attempt, reason: fix });
          continue;
        }
        return { ...res, attempts: attempt };
      }

      if (!ctx.verify || node.verify === false) return { ...res, attempts: attempt, verified: null };

      const v = await this._verifyNode(node, res, state, ctx);
      emit('verify.result', { nodeId: node.id, pass: v.pass, reason: v.reason });
      if (v.pass) return { ...res, attempts: attempt, verified: true };

      // ── 多智能体辩论：单个校验器说不通过时，让多个评审独立看一遍 ──
      // 理论：Multi-Agent Debate。实践价值：降低单一校验器的误判/漏判，
      // 代价是每个争议节点多 (reviewers + judge) 次调用。
      const deg = policylib.degradeFor(pol, { calls: ctx.modelCalls });
      if (pol.debate.enabled && deg.debate && ctx.debateCalls < pol.budget.maxDebateCalls) {
        const d = await this._debate(node, res, v, state, ctx, emit);
        if (d.verdict === 'pass') {
          emit('debate.result', { nodeId: node.id, verdict: 'pass', overturn: true, votes: d.votes });
          return { ...res, attempts: attempt, verified: true, debated: true };
        }
        fix = `多方评审仍未通过（${d.votes.pass}:${d.votes.fail}）。${d.fix || v.fix || '请按评审意见修正。'}`;
        emit('debate.result', { nodeId: node.id, verdict: 'fail', votes: d.votes, fix: d.fix });
      } else if (pol.debate.enabled && !deg.debate) {
        emit('debate.skipped', { nodeId: node.id, reason: deg.reason });
      }

      if (attempt < (pol?.budget?.maxRetries ?? this.maxRetries)) {
        attempt++;
        fix = fix || `校验未通过：${v.reason || '输出没有完成节点目标'}。${v.fix || '请补全缺失信息后重试。'}`;
        emit('node.retry', { nodeId: node.id, attempt, reason: fix });
        continue;
      }

      return { ...res, attempts: attempt, verified: false, verifyReason: v.reason || '' };
    }
  }

  /**
   * 多智能体辩论：reviewers 个评审独立判断 → 裁判综合（或多数票）。
   * 每个评审拿到相同材料，但用不同的"关注点"提示，避免同质化。
   */
  async _debate(node, res, firstVerdict, state, ctx, emit) {
    const p = (ctx.policy || this.policy).debate;
    const lenses = [
      '你关注事实是否有工具结果支撑，不接受没有证据的断言。',
      '你关注输出是否真正完成了节点目标，而不是绕开问题。',
      '你关注是否有遗漏的边界情况、错误处理或未说明的假设。',
      '你关注输出是否与依赖节点的结果一致，有无矛盾。',
      '你关注可操作性：用户能否直接使用这个产出。',
      '你关注简洁与准确，冗余和含糊都算缺陷。',
      '你关注安全：是否有可能造成数据丢失或越权的建议。',
    ];
    const evidence = (res.toolCalls || [])
      .map((t) => {
        const head = `- ${t.name}: ${t.ok ? 'ok' : 'error'}`;
        return t.output ? `${head}\n  返回：${t.output}` : head;
      })
      .join('\n')
      .slice(0, 4000);
    const material = [
      `总目标：${state.goal}`,
      `节点：${node.title}`,
      `节点目标：${node.goal}`,
      `验收标准：${node.verify || '输出要直接完成节点目标，事实要有依据'}`,
      evidence ? `工具证据：\n${evidence}` : '工具证据：无（纯推理节点可接受，但必须标明推断）',
      `节点输出：\n${clip(res.finalText, 5000)}`,
      `第一轮校验意见：${firstVerdict.reason || '不通过'}`,
    ].join('\n\n');

    emit('debate.start', { nodeId: node.id, reviewers: p.reviewers, judge: p.judge });

    // 评审并行
    const reviews = await Promise.all(lenses.slice(0, p.reviewers).map(async (lens, i) => {
      this._checkBudget(state, ctx);
      if (ctx.modelCalls >= this.maxModelCalls) return { pass: null, reason: '预算耗尽' };
      ctx.modelCalls++; ctx.debateCalls++;
      try {
        const r = await this.callModel(ctx.modelCfg, [
          { role: 'system', content: `你是第 ${i + 1} 位独立评审。${lens}只输出严格 JSON：{"pass":true|false,"reason":"依据","fix":"修正建议"}` },
          { role: 'user', content: material },
        ], { model: ctx.model, signal: ctx.signal, tools: [], noTools: true });
        const j = parseJsonLoose(r?.content || '');
        return (j && typeof j.pass === 'boolean') ? { pass: j.pass, reason: String(j.reason || ''), fix: String(j.fix || '') } : { pass: null, reason: '无法解析' };
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        return { pass: null, reason: '调用失败：' + e.message };
      }
    }));

    const valid = reviews.filter((r) => r.pass !== null);
    const votes = { pass: valid.filter((r) => r.pass).length, fail: valid.filter((r) => !r.pass).length, abstain: reviews.length - valid.length };
    const fixes = valid.map((r) => r.fix).filter(Boolean);

    // 无裁判：多数票（平票视为不通过，保守）
    if (!p.judge) {
      return { verdict: votes.pass > votes.fail ? 'pass' : 'fail', votes, fix: fixes[0] || '' };
    }

    // 有裁判：综合所有意见给出最终裁决
    this._checkBudget(state, ctx);
    if (ctx.modelCalls >= this.maxModelCalls) return { verdict: votes.pass > votes.fail ? 'pass' : 'fail', votes, fix: fixes[0] || '' };
    ctx.modelCalls++; ctx.debateCalls++;
    try {
      const r = await this.callModel(ctx.modelCfg, [
        { role: 'system', content: '你是裁判。综合各评审意见给出最终裁决。评审人数不等于正确，关键看理由是否成立。只输出严格 JSON：{"pass":true|false,"reason":"裁决依据","fix":"给执行者的具体修正要求"}' },
        { role: 'user', content: material + '\n\n各评审意见：\n' + reviews.map((x, i) => `${i + 1}. ${x.pass === null ? '弃权' : x.pass ? '通过' : '不通过'} — ${x.reason}${x.fix ? '（建议：' + x.fix + '）' : ''}`).join('\n') },
      ], { model: ctx.model, signal: ctx.signal, tools: [], noTools: true });
      const j = parseJsonLoose(r?.content || '');
      if (j && typeof j.pass === 'boolean') return { verdict: j.pass ? 'pass' : 'fail', votes, fix: String(j.fix || fixes[0] || ''), reason: String(j.reason || '') };
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
    }
    return { verdict: votes.pass > votes.fail ? 'pass' : 'fail', votes, fix: fixes[0] || '' };
  }

  async _runNode(node, state, ctx, fix = '', emit = () => {}) {
    const depsText = (node.deps || [])
      .map((d) => {
        const dep = state.nodes.find((x) => x.id === d);
        const r = state.nodeResults[d];
        if (!r?.finalText) return '';
        return `【${d} · ${dep?.title || ''}】\n${clip(r.finalText, 2500)}`;
      })
      .filter(Boolean)
      .join('\n\n');

    const prompt = [
      `总目标：${state.goal}`,
      '',
      `当前节点：${node.id} · ${node.title}`,
      `节点目标：${node.goal}`,
      depsText ? `\n已完成的前置结果：\n${depsText}` : '',
      fix ? `\n上次的问题：\n${fix}` : '',
      '',
      '要求：',
      '1. 只完成当前节点，不要重复前置节点已经做完的事。',
      '2. 需要事实、文件内容或外部信息时，调用工具拿真实结果，不要凭空假设。',
      '3. 完成后用一段话给出结论；有文件产物就写清路径。',
      '4. 信息不足时明确说明缺什么，不要编造。',
    ]
      .filter(Boolean)
      .join('\n');

    const tools = this._toolsForNode(node, ctx.tools);
    const agent = new AgentHarness({
      registry: this.registry,
      hooks: this.hooks,
      approval: this.approval,
      callModel: this.callModel,
      workspace: this.workspace,
      autoApprove: ctx.autoApprove !== false,
      maxToolResultChars: this.maxToolResultChars,
      maxDurationMs: this._remainingMs(state),
      sessionId: `${state.id}:${node.id}`,
    });

    const onEvent = (ev) => {
      if (ev.type === 'token') {
        emit('node.token', { nodeId: node.id, text: ev.text });
        return;
      }
      if (ev.type === 'tool.call') {
        emit('node.tool', { nodeId: node.id, phase: 'call', name: ev.name, args: ev.args, id: ev.id });
        return;
      }
      if (ev.type === 'tool.result') {
        emit('node.tool', {
          nodeId: node.id,
          phase: 'result',
          name: ev.name,
          ok: true,
          ms: ev.ms,
          output: ev.output,
          preview: this._previewOf(ev.name, ev.output),
          id: ev.id,
        });
        return;
      }
      if (ev.type === 'tool.error' || ev.type === 'tool.denied' || ev.type === 'tool.blocked' || ev.type === 'tool.rejected') {
        emit('node.tool', { nodeId: node.id, phase: 'error', name: ev.name, error: ev.error || ev.reason, id: ev.id });
        return;
      }
      if (ev.type === 'approval.auto') {
        emit('node.approval', { nodeId: node.id, mode: 'auto', name: ev.name, reason: ev.reason });
        return;
      }
      if (ev.type === 'error') {
        emit('node.error', { nodeId: node.id, error: ev.error });
      }
    };

    const st = await agent.run({
      prompt,
      tools,
      model: ctx.model,
      modelCfg: ctx.modelCfg,
      systemPrompt: [
        ctx.systemPrompt || '',
        '你是 MOS 魔思 的任务执行节点。',
        '你只负责当前节点，做完就停，不要越权处理其他节点。',
        '工具结果是唯一事实来源；没有工具结果支撑的内容必须标明是推断。',
      ]
        .filter(Boolean)
        .join('\n'),
      contextBlock: ctx.contextText,
      maxSteps: node.maxSteps || this.nodeMaxSteps,
      maxDurationMs: this._remainingMs(state),
      autoApprove: ctx.autoApprove !== false,
      skipSessionHooks: true,
      signal: ctx.signal,
      onEvent,
    });

    ctx.modelCalls += st.modelCalls || 0;

    const finalText = st.finalText || '';
    const status =
      st.status === 'done' && !finalText ? 'failed' : st.status === 'done' ? 'done' : st.status === 'aborted' ? 'aborted' : 'failed';

    return {
      id: node.id,
      status,
      finalText,
      error:
        st.error ||
        (status === 'done' ? null : st.status === 'done' ? '节点没有产出正文' : `节点状态：${st.status}`),
      ms: st.durationMs || 0,
      steps: st.steps || 0,
      toolCalls: (st.toolCalls || []).map((t) => ({
        name: t.name,
        status: t.status,
        ms: t.ms || 0,
        error: t.error || null,
        // 带上工具实际返回的摘要：校验器原来只看得到工具名和状态，
        // 无法核实「节点结论是否真有工具结果支撑」，等于只能凭空判断。
        // 摘要已截断，不会把校验上下文撑爆。
        output: summarizeToolOutput(t.output),
      })),
      usage: st.usage || [],
    };
  }

  /**
   * 给工具输出生成预览结构。
   * 前端据此画表格 / 代码块 / 图片，而不是把一坨文本塞进气泡。
   */
  _previewOf(toolName, output) {
    try {
      return previewlib.build(output, { toolName });
    } catch {
      return null;
    }
  }

  _toolsForNode(node, allTools) {
    const all = allTools || [];
    const names = Array.isArray(node.tools) ? node.tools.filter(Boolean) : [];
    if (!names.length) return all;
    const set = new Set(names.map((x) => String(x).trim()).filter(Boolean));

    const matched = all.filter((t) => {
      const n = t?.function?.name || t?.name;
      if (!n) return false;
      for (const want of set) {
        // 精确匹配
        if (want === n) return true;
        // 通配：fs_* / fs
        if (want.endsWith('*') && n.startsWith(want.slice(0, -1))) return true;
        // 组名前缀简写：fs 匹配 fs_list / fs_read ...
        if (!want.includes('_') && n.startsWith(want + '_')) return true;
      }
      return false;
    });

    // 关键兜底：规划器可能写出不存在的工具名（shell / grep / list_dir），
    // 或者工具因权限没开而缺席，此时过滤结果为空。
    // 一旦为空就给全部工具——宁可多给，也不能让节点在"没有任何工具"的情况下
    // 空转，那会浪费整轮预算还得不出结果（实测踩过）。
    if (!matched.length) return all;
    return matched;
  }

  // ───────────────────────── 校验 ─────────────────────────
  async _verifyNode(node, result, state, ctx) {
    if (!result.finalText.trim()) return { pass: false, reason: '节点没有输出', fix: '请完成节点目标并给出结论。' };

    const evidence = (result.toolCalls || [])
      .map((t) => {
        const head = `- ${t.name} ${t.status}${t.error ? '：' + t.error : ''}`;
        // 带上返回摘要，校验器才能核实「结论是否真有工具结果支撑」
        return t.output ? `${head}\n  返回：${t.output}` : head;
      })
      .join('\n')
      .slice(0, 4000);

    const sys =
      '你是 MOS 魔思 的校验器。判断节点输出是否真正完成节点目标，事实是否有工具结果支撑。' +
      '只输出严格 JSON：{"pass":true|false,"reason":"判断依据","fix":"不通过时给出具体修正要求"}';
    const user = [
      `总目标：${state.goal}`,
      `节点：${node.title}`,
      `节点目标：${node.goal}`,
      `验收标准：${node.verify || '输出要直接完成节点目标，事实要有依据'}`,
      evidence ? `工具证据：\n${evidence}` : '工具证据：无（纯推理节点可接受，但必须标明推断）',
      `节点输出：\n${clip(result.finalText, 5000)}`,
    ].join('\n\n');

    try {
      this._checkBudget(state, ctx);
      ctx.modelCalls++;
      const res = await this.callModel(
        ctx.modelCfg,
        [
          { role: 'system', content: sys },
          { role: 'user', content: user },
        ],
        { model: ctx.model, signal: ctx.signal, tools: [], noTools: true }
      );
      const j = parseJsonLoose(res?.content || '');
      if (!j || typeof j.pass !== 'boolean') {
        return { pass: true, reason: '校验器输出无法解析，默认放行' };
      }
      return { pass: j.pass, reason: String(j.reason || ''), fix: String(j.fix || '') };
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      return { pass: true, reason: '校验调用失败，默认放行：' + e.message };
    }
  }

  // ───────────────────────── 汇总 ─────────────────────────
  async _synthesize(state, ctx, emit) {
    const ordered = topoOrder(state.nodes)
      .map((n) => ({ node: n, result: state.nodeResults[n.id] }))
      .filter((x) => x.result?.status === 'done');

    if (!ordered.length) {
      state.finalText = fallbackSummary(state);
      state.status = state.status === 'running' ? 'error' : state.status;
      if (state.status === 'error' && !state.error) state.error = '所有节点都没有产出结果';
      return;
    }

    // 单节点且没有失败节点：直接用节点结果，省一次模型调用
    const failed = state.nodes.filter((n) => n.status !== 'done');
    if (ordered.length === 1 && !failed.length) {
      state.finalText = ordered[0].result.finalText;
      emit('synthesis.skipped', { reason: 'single_node' });
      return;
    }

    const parts = ordered.map(({ node, result }) => `【${node.id} · ${node.title}】\n${clip(result.finalText, 3000)}`);
    if (failed.length) {
      parts.push(`【未完成节点】\n${failed.map((n) => `- ${n.id} ${n.title}：${n.status}${n.error ? '（' + n.error + '）' : ''}`).join('\n')}`);
    }

    const sys =
      '你是 MOS 魔思 的汇总器。把各节点结果合成给用户的最终回答。' +
      '要求：只使用节点结果中的事实；不要重复过程；先给结论，再给关键证据/文件路径；未完成的节点要明确说明。';
    const user = [`用户目标：${state.goal}`, '', '节点结果：', parts.join('\n\n')].join('\n');

    try {
      this._checkBudget(state, ctx);
      ctx.modelCalls++;
      const res = await this.callModel(
        ctx.modelCfg,
        [
          { role: 'system', content: sys },
          { role: 'user', content: user },
        ],
        { model: ctx.model, signal: ctx.signal, tools: [], noTools: true }
      );
      const text = String(res?.content || '').trim();
      state.finalText = text || parts.join('\n\n');
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      state.finalText = parts.join('\n\n');
      emit('synthesis.fallback', { error: e.message });
    }
  }

  // ───────────────────────── 上下文 ─────────────────────────
  async _recall(query, req, emit) {
    if (!this.contextProvider || req.useMemory === false) return '';
    try {
      const out = await this.contextProvider(query);
      if (!out) return '';
      const text = typeof out === 'string' ? out : JSON.stringify(out);
      const clipped = clip(text, MAX_CONTEXT_CHARS);
      // Guard：记忆/知识库内容进入模型前隔离，并扫描注入
      const { text: isolated, scan } = guard.isolate(clipped, { source: 'kb', maxChars: MAX_CONTEXT_CHARS });
      if (scan.level !== 'none') {
        emit('guard.scan', { source: 'kb', level: scan.level, signals: scan.signals, score: scan.score });
        guard.recordScan(scan, { phase: 'recall', sessionId: this.sessionId });
      }
      return isolated;
    } catch (e) {
      emit('context.error', { error: e.message });
      return '';
    }
  }

  // ───────────────────────── 预算 ─────────────────────────
  _remainingMs(state) {
    return Math.max(1000, this.maxDurationMs - (Date.now() - state.startedAt));
  }

  _checkBudget(state, ctx) {
    if (ctx.signal?.aborted) {
      const e = new Error('任务已取消');
      e.name = 'AbortError';
      throw e;
    }
    const b = (ctx.policy || this.policy).budget;
    if (Date.now() - state.startedAt > b.maxDurationMs) {
      const e = new Error(`执行超时（>${Math.round(b.maxDurationMs / 1000)}s）`);
      e.code = 'ETIMEDOUT';
      throw e;
    }
    if (ctx.modelCalls >= b.maxModelCalls) {
      const e = new Error(`模型调用预算已用完（${b.maxModelCalls} 次）`);
      e.code = 'EBUDGET';
      throw e;
    }
  }

  // ───────────────────────── 持久化 ─────────────────────────
  async _save(state) {
    const payload = serialize(state);
    state._saveChain = (state._saveChain || Promise.resolve())
      .then(async () => {
        await fsp.mkdir(this.runsDir, { recursive: true });
        const file = path.join(this.runsDir, `${state.id}.json`);
        const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
        await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
        await fsp.rename(tmp, file);
      })
      .catch(() => {});
    return state._saveChain;
  }

  /**
   * 清理过旧的运行记录。
   * 每次 run 结束落盘，历史上没人删，runs/ 会无限长下去。
   * 策略：保留最近 maxRuns 个（按 mtime），再按天数兜底删一遍。
   */
  async _pruneRuns(maxRuns = 200, maxAgeDays = 14) {
    try {
      const files = (await fsp.readdir(this.runsDir)).filter((f) => f.endsWith('.json'));
      if (!files.length) return { removed: 0 };
      const stats = [];
      for (const f of files) {
        const full = path.join(this.runsDir, f);
        try {
          const st = await fsp.stat(full);
          stats.push({ file: full, mtime: st.mtimeMs });
        } catch { /* 文件刚被删 */ }
      }
      const cutoff = Date.now() - maxAgeDays * 86400 * 1000;
      const toRemove = new Set();

      // ① 超过天数的
      for (const s of stats) if (s.mtime < cutoff) toRemove.add(s.file);

      // ② 剩下的按时间倒序，超出上限的也删
      const rest = stats.filter((s) => !toRemove.has(s.file)).sort((a, b) => b.mtime - a.mtime);
      for (let i = maxRuns; i < rest.length; i++) toRemove.add(rest[i].file);

      let removed = 0;
      for (const f of toRemove) {
        try { await fsp.unlink(f); removed++; } catch { /* 并发删过 */ }
      }
      return { removed, kept: stats.length - removed };
    } catch {
      return { removed: 0 };
    }
  }

  async listRuns(limit = 30) {
    try {
      const files = (await fsp.readdir(this.runsDir)).filter((f) => f.endsWith('.json'));
      const out = [];
      for (const f of files) {
        try {
          const j = JSON.parse(await fsp.readFile(path.join(this.runsDir, f), 'utf8'));
          out.push({
            id: j.id,
            goal: j.goal,
            status: j.status,
            startedAt: j.startedAt,
            finishedAt: j.finishedAt,
            durationMs: j.durationMs,
            nodes: (j.nodes || []).length,
            done: (j.nodes || []).filter((n) => n.status === 'done').length,
          });
        } catch {
          /* 单个坏文件跳过 */
        }
      }
      out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
      return out.slice(0, limit);
    } catch {
      return [];
    }
  }

  async getRun(id) {
    const safe = safeRunId(id);
    if (!safe) return null;
    try {
      return JSON.parse(await fsp.readFile(path.join(this.runsDir, `${safe}.json`), 'utf8'));
    } catch {
      return null;
    }
  }
}

function publicNodes(nodes) {
  return (nodes || []).map((n) => ({
    id: n.id,
    title: n.title,
    goal: n.goal,
    deps: n.deps || [],
    tools: n.tools || [],
    status: n.status || 'pending',
  }));
}

function serialize(state) {
  const nodeResults = {};
  for (const [id, r] of Object.entries(state.nodeResults || {})) {
    nodeResults[id] = {
      id: r.id,
      status: r.status,
      finalText: clip(r.finalText, 8000),
      error: r.error || null,
      ms: r.ms || 0,
      steps: r.steps || 0,
      verified: r.verified ?? null,
      verifyReason: r.verifyReason || '',
      toolCalls: (r.toolCalls || []).slice(-30),
    };
  }
  return {
    id: state.id,
    goal: state.goal,
    configId: state.configId,
    model: state.model,
    status: state.status,
    plan: state.plan ? { nodes: state.plan.nodes, final: state.plan.final, source: state.plan.source } : null,
    nodes: (state.nodes || []).map((n) => ({
      id: n.id,
      title: n.title,
      goal: n.goal,
      deps: n.deps || [],
      tools: n.tools || [],
      verify: n.verify || '',
      status: n.status,
      attempts: n.attempts || 0,
      ms: n.ms || 0,
      error: n.error || null,
      verified: n.verified ?? null,
      finalText: clip(n.finalText, 8000),
    })),
    nodeResults,
    finalText: clip(state.finalText, 20000),
    error: state.error || null,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    durationMs: state.durationMs,
    budget: state.budget,
    resumed: !!state.resumed,
  };
}

function fallbackSummary(state) {
  const done = (state.nodes || [])
    .filter((n) => state.nodeResults[n.id]?.status === 'done')
    .map((n) => `【${n.title}】\n${clip(state.nodeResults[n.id].finalText, 1500)}`);
  if (done.length) return done.join('\n\n');
  return state.error || '这次执行没有产生可用结果。';
}

module.exports = { AgentExecutor, normalizePlan, parseJsonLoose, topoOrder, hasCycle, summarizeToolOutput };
