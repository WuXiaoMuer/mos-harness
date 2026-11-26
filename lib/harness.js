'use strict';
/**
 * Harness 服务端集成
 * 把 registry / hooks / approval / agent 接到 server.js
 */
const path = require('path');
const fs = require('fs');
const { ToolRegistry } = require('./registry');
const { HookBus } = require('./hooks');
const { ApprovalEngine } = require('./approval');
const { AgentHarness } = require('./agent');
const { buildRegistry } = require('./builtin-tools');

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

  return { registry, hooks, approval, agent };
}

module.exports = { createHarness };
