'use strict';
/**
 * Harness 服务端集成
 * 把 registry / hooks / approval / agent / executor 接到 server.js
 */
const path = require('path');
const { ToolRegistry } = require('./registry');
const { HookBus } = require('./hooks');
const { ApprovalEngine } = require('./approval');
const { AgentHarness } = require('./agent');
const { AgentExecutor } = require('./executor');
const { buildRegistry } = require('./builtin-tools');
const memory = require('./memory');

function createHarness({ dataDir, workspace, callModel }) {
  const registry = buildRegistry();
  const hooks = new HookBus();
  const approval = new ApprovalEngine(path.join(dataDir, 'approval-rules.json'));

  const agent = new AgentHarness({
    registry,
    hooks,
    approval,
    callModel,
    workspace,
    checkpointDir: path.join(dataDir, 'checkpoints'),
  });

  // 规划前召回长期记忆和知识库；失败不影响主流程
  const contextProvider = async (query) => {
    const blocks = [];
    try {
      const mems = await memory.recallMemories(query, 6);
      if (mems.length) {
        blocks.push('【长期记忆】\n' + mems.map((m) => `- ${String(m.text || '').slice(0, 300)}`).join('\n'));
      }
    } catch {
      /* 忽略 */
    }
    try {
      const hits = await memory.searchKB(query, 4);
      if (hits.length) {
        blocks.push(
          '【知识库】\n' +
            hits.map((h) => `- 《${h.docName}》第 ${h.chunkIndex + 1} 块：${String(h.text || '').slice(0, 500)}`).join('\n')
        );
      }
    } catch {
      /* 忽略 */
    }
    return blocks.join('\n\n');
  };

  const executor = new AgentExecutor({
    registry,
    hooks,
    approval,
    callModel,
    workspace,
    dataDir,
    contextProvider,
    // 环境变量只控制预算；能力开关由 /api/policy 在运行时设置
    policy: {
      budget: {
        concurrency: Number(process.env.MOS_AGENT_CONCURRENCY || process.env.MOSS_AGENT_CONCURRENCY) || undefined,
        maxNodes: Number(process.env.MOS_AGENT_MAX_NODES || process.env.MOS_AGENT_MAX_NODES) || undefined,
        maxDurationMs: Number(process.env.MOS_AGENT_TIMEOUT_MS || process.env.MOS_AGENT_TIMEOUT_MS) || undefined,
        maxModelCalls: Number(process.env.MOS_AGENT_MAX_CALLS || process.env.MOSS_AGENT_MAX_CALLS) || undefined,
      },
    },
    autoApprove: true,
  });

  return { registry, hooks, approval, agent, executor };
}

module.exports = { createHarness };
