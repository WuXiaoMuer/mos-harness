'use strict';
/**
 * Report —— 任务完成后的工作汇报
 *
 * 任务跑完不能只丢一句"完成了"。用户需要知道：
 *   - 做了什么（步骤摘要）
 *   - 产出了什么（文件、数据、结论）
 *   - 遇到什么问题（失败步骤、降级、告警）
 *   - 花了多少（模型调用、token、耗时）
 *   - 下一步能干什么（可执行的建议）
 *
 * 这里从 executor 的事件流里提取这些信息，生成结构化报告。
 * 报告本身也是数据，前端可以画成卡片，也可以导出 Markdown。
 */

const previewlib = require('./preview');

/** 从事件数组生成报告 */
function build(events, opts = {}) {
  const goal = opts.goal || '';
  const startedAt = opts.startedAt || 0;
  const endedAt = opts.endedAt || Date.now();

  const steps = [];          // 节点级
  const artifacts = [];      // 产物
  const issues = [];         // 问题
  const toolCalls = [];      // 工具调用
  const modelCalls = [];     // 模型调用
  let degraded = 0;
  let switched = 0;
  let retried = 0;
  let plan = null;
  let result = null;
  let tokens = 0;

  for (const ev of events || []) {
    if (!ev || typeof ev !== 'object') continue;
    const t = ev.type;

    if (t === 'plan.created' && ev.plan) {
      plan = ev.plan;
    } else if (t === 'node.start') {
      steps.push({
        id: ev.nodeId,
        title: ev.title || ev.nodeId,
        status: 'running',
        startedAt: ev.at || Date.now(),
        ms: 0,
        model: ev.model || '',
      });
    } else if (t === 'node.done') {
      const s = steps.find((x) => x.id === ev.nodeId);
      if (s) {
        s.status = ev.status || 'done';
        s.ms = ev.ms || 0;
        s.output = ev.output;
        s.preview = ev.preview || null;
        if (ev.status && ev.status !== 'done') {
          issues.push({ kind: 'node', nodeId: ev.nodeId, title: s.title, message: ev.error || '未完成' });
        }
      }
    } else if (t === 'node.failed') {
      const s = steps.find((x) => x.id === ev.nodeId);
      if (s) { s.status = 'failed'; s.ms = ev.ms || 0; }
      issues.push({ kind: 'node', nodeId: ev.nodeId, title: s?.title || ev.nodeId, message: ev.error || '失败' });
    } else if (t === 'node.retry') {
      retried++;
      issues.push({ kind: 'retry', nodeId: ev.nodeId, message: ev.reason || '重试' });
    } else if (t === 'degrade' || t === 'degraded') {
      degraded++;
      issues.push({ kind: 'degrade', message: ev.reason || ev.message || '预算不足，已降级' });
    } else if (t === 'auto_switch' || t === 'auto_switched') {
      switched++;
      issues.push({ kind: 'switch', message: `${ev.from || '?'} → ${ev.to || '?'}（${ev.reason || '切换'}）` });
    } else if (t === 'tool' || t === 'tool.result' || t === 'node.tool') {
      // 执行器实际发的是 node.tool（含 phase: start/result），
      // 原来只认 tool / tool.result，导致 toolCalls 恒为 0。
      const phase = ev.phase || 'result';
      const toolName = ev.name || ev.tool || '';
      if (phase === 'result') {
        const ok = ev.ok !== false && !ev.error;
        toolCalls.push({
          name: toolName,
          ok,
          ms: ev.ms || 0,
          preview: ev.preview || null,
          summary: ev.preview ? previewlib.summarize(ev.preview) : (ev.summary || ''),
        });
        if (!ok) {
          issues.push({ kind: 'tool', tool: toolName, message: ev.error || '工具执行失败' });
        }
        // 工具产出的文件算产物：写/改文件类工具直接记录路径。
        // 注意 output 可能是 JSON 字符串（执行器序列化后传过来的），
        // 也可能是对象，两种都要能取到 path。
        let out = ev.output;
        if (typeof out === 'string') {
          try { out = JSON.parse(out); } catch { out = null; }
        }
        const outPath = out && typeof out === 'object' ? (out.path || out.file) : null;
        if (outPath && /^(fs_write|fs_edit|fs_mkdir)$/.test(toolName)) {
          const p = String(outPath);
          if (!artifacts.some((a) => (a.path || a) === p)) {
            artifacts.push({ path: p, name: p.split(/[/\\]/).pop() });
          }
        }
        if (ev.artifact) artifacts.push(ev.artifact);
        if (ev.usage) tokens += Number(ev.usage.total_tokens) || 0;
      }
    } else if (t === 'usage' && ev.usage) {
      tokens += Number(ev.usage.total_tokens) || 0;
    } else if (t === 'node.usage' && ev.usage) {
      // 执行器按节点回报用量
      tokens += Number(ev.usage.total_tokens) || 0;
    } else if (t === 'run.result') {
      result = ev.result || ev;
      if (ev.usage) tokens += Number(ev.usage.total_tokens) || 0;
    } else if (t === 'error' || t === 'node.error') {
      issues.push({ kind: 'error', message: ev.error || ev.message || '未知错误' });
    } else if (t === 'guard.scan') {
      if (ev.level && ev.level !== 'none' && ev.level !== 'low') {
        issues.push({ kind: 'guard', message: `检测到可疑内容（${ev.level}）：${(ev.reasons || []).join('；') || '未说明'}` });
      }
    }
  }

  // 产物：从结果里补
  if (result) {
    const arts = result.artifacts || result.files || [];
    for (const a of arts) {
      if (!artifacts.some((x) => (x.path || x) === (a.path || a))) artifacts.push(a);
    }
  }

  const done = steps.filter((s) => s.status === 'done').length;
  const failed = steps.filter((s) => s.status === 'failed').length;
  const blocked = steps.filter((s) => s.status === 'blocked').length;

  const durationMs = endedAt - (startedAt || (steps[0]?.startedAt || endedAt));
  const ok = failed === 0 && blocked === 0 && issues.filter((i) => i.kind === 'error').length === 0;

  // 下一步建议
  const nextSteps = suggest({ ok, failed, blocked, issues, artifacts, result, steps });

  return {
    goal,
    ok,
    startedAt,
    endedAt,
    durationMs,
    durationText: humanDuration(durationMs),
    stats: {
      steps: steps.length,
      done,
      failed,
      blocked,
      toolCalls: toolCalls.length,
      toolFailed: toolCalls.filter((t) => !t.ok).length,
      retried,
      degraded,
      switched,
      tokens,
    },
    plan: plan ? {
      title: plan.title || '',
      nodes: (plan.nodes || []).length,
    } : null,
    steps: steps.map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
      ms: s.ms,
      preview: s.preview || null,
    })),
    artifacts: artifacts.slice(0, 50).map((a) => {
      if (typeof a === 'string') return { path: a, name: a.split(/[/\\]/).pop() };
      return {
        path: a.path || a.name || '',
        name: a.name || String(a.path || '').split(/[/\\]/).pop(),
        size: a.size != null ? previewlib.humanSize(a.size) : undefined,
        kind: a.kind || 'file',
      };
    }),
    issues: issues.slice(0, 30),
    tools: toolCalls.slice(0, 50),
    nextSteps,
    summary: buildSummaryText({ ok, goal, done, failed, blocked, artifacts, issues, durationMs, tokens }),
  };
}

/** 生成下一步建议 */
function suggest({ ok, failed, blocked, issues, artifacts, result, steps }) {
  const out = [];

  if (failed > 0) {
    out.push({
      kind: 'fix',
      title: '修复失败的步骤',
      detail: `${failed} 个步骤未完成，先看具体报错再重试`,
      action: 'retry_failed',
    });
  }
  if (blocked > 0) {
    out.push({
      kind: 'unblock',
      title: '处理被阻塞的步骤',
      detail: '可能缺少权限或前置条件，检查工具权限设置',
      action: 'check_permissions',
    });
  }
  const degrades = issues.filter((i) => i.kind === 'degrade');
  if (degrades.length) {
    out.push({
      kind: 'budget',
      title: '调整执行预算',
      detail: `本次发生 ${degrades.length} 次降级，可以在「执行策略」里提高预算`,
      action: 'open_policy',
    });
  }
  const switches = issues.filter((i) => i.kind === 'switch');
  if (switches.length) {
    out.push({
      kind: 'model',
      title: '检查模型额度',
      detail: `发生 ${switches.length} 次自动切换，说明主模型额度或限流有问题`,
      action: 'open_freepool',
    });
  }

  if (artifacts.length) {
    out.push({
      kind: 'review',
      title: '检查产出的文件',
      detail: `本次生成 ${artifacts.length} 个文件，建议先过一遍再使用`,
      action: 'open_files',
    });
  }

  if (ok && artifacts.length === 0 && steps.length > 0) {
    out.push({
      kind: 'extend',
      title: '扩展成果',
      detail: '任务已完成但没有产出文件，可以让 AI 把结论整理成文档',
      action: 'ask_followup',
      prompt: '把上面的结论整理成一份 Markdown 文档保存下来',
    });
  }

  if (ok) {
    out.push({
      kind: 'continue',
      title: '继续深入',
      detail: '任务已完成，可以在此基础上追加需求',
      action: 'ask_followup',
      prompt: '在刚才的基础上，进一步分析可能的风险和边界情况',
    });
  }

  // 最多给 4 条，按重要性排序
  return out.slice(0, 4);
}

/** 一句话总结 */
function buildSummaryText({ ok, goal, done, failed, blocked, artifacts, issues, durationMs, tokens }) {
  const parts = [];
  if (ok) parts.push('任务完成');
  else if (failed) parts.push(`任务部分完成（${failed} 步失败）`);
  else if (blocked) parts.push(`任务被阻塞（${blocked} 步）`);
  else parts.push('任务结束');

  if (goal) parts.push(`目标：${String(goal).slice(0, 60)}`);
  parts.push(`完成 ${done} 步`);
  if (artifacts.length) parts.push(`产出 ${artifacts.length} 个文件`);
  if (tokens) parts.push(`${tokens.toLocaleString()} tokens`);
  if (durationMs) parts.push(humanDuration(durationMs));

  return parts.join(' · ');
}

function humanDuration(ms) {
  const v = Math.max(0, Number(ms) || 0);
  if (v < 1000) return v + 'ms';
  if (v < 60000) return (v / 1000).toFixed(1) + 's';
  const m = Math.floor(v / 60000);
  const s = Math.round((v % 60000) / 1000);
  return s ? `${m}m${s}s` : `${m}m`;
}

/** 导出 Markdown */
function toMarkdown(r) {
  const L = [];
  L.push(`# 任务报告${r.goal ? '：' + r.goal : ''}`);
  L.push('');
  L.push(`**状态**：${r.ok ? '✅ 完成' : '⚠️ 未完全完成'}`);
  L.push(`**耗时**：${r.durationText}`);
  L.push(`**步骤**：${r.stats.done}/${r.stats.steps} 完成${r.stats.failed ? `，${r.stats.failed} 失败` : ''}`);
  if (r.stats.tokens) L.push(`**Token**：${r.stats.tokens.toLocaleString()}`);
  L.push('');

  if (r.steps.length) {
    L.push('## 执行步骤');
    for (const s of r.steps) {
      const icon = s.status === 'done' ? '✅' : s.status === 'failed' ? '❌' : s.status === 'blocked' ? '⛔' : '⏳';
      L.push(`- ${icon} ${s.title}${s.ms ? `（${humanDuration(s.ms)}）` : ''}`);
    }
    L.push('');
  }

  if (r.artifacts.length) {
    L.push('## 产出文件');
    for (const a of r.artifacts) {
      L.push(`- \`${a.path}\`${a.size ? ` · ${a.size}` : ''}`);
    }
    L.push('');
  }

  if (r.issues.length) {
    L.push('## 问题');
    for (const i of r.issues) {
      L.push(`- [${i.kind}] ${i.message}`);
    }
    L.push('');
  }

  if (r.tools.length) {
    L.push('## 工具调用');
    for (const t of r.tools) {
      L.push(`- ${t.ok ? '✓' : '✗'} ${t.name}${t.summary ? ` · ${t.summary}` : ''}`);
    }
    L.push('');
  }

  if (r.nextSteps.length) {
    L.push('## 下一步');
    for (const n of r.nextSteps) {
      L.push(`- **${n.title}**：${n.detail}`);
    }
    L.push('');
  }

  return L.join('\n');
}

module.exports = { build, toMarkdown, humanDuration, suggest };
