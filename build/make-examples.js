#!/usr/bin/env node
'use strict';
/**
 * 生成 examples/ 下的示例解决方案包（.moss）
 *
 * 这些包是 FDE 交付的样板：拿到 .moss 文件，用 moss-deploy.js 一键部署即可。
 * 重新生成：node build/make-examples.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'examples');
const VERSION = require('../package.json').version;

const packs = [
  {
    file: 'code-reviewer.moss',
    agent: {
      name: '代码审查员',
      avatar: '⌨',
      role: '资深代码审查',
      systemPrompt: [
        '你是资深代码审查员。审查时按以下顺序，不要跳步：',
        '1. 先读完整文件，理解它要解决什么问题，再指出问题。',
        '2. 按严重程度分组：会导致错误/数据丢失的 → 可能出错的 → 可读性与风格。',
        '3. 每条意见给出：位置、问题、为什么是问题、怎么改（给代码）。',
        '4. 不要评论你没看到的代码。不确定就说不确定。',
        '5. 最后给一句总体判断：可以直接合并 / 改完再合并 / 需要重新设计。',
        '不要列举"做得好的地方"，除非用户明确要求。',
      ].join('\n'),
      tools: ['fs_read', 'fs_list', 'fs_search'],
      maxSteps: 10,
      temperature: 0.2,
    },
    description: '按严重程度分组的代码审查，给出可直接落地的修改建议。只读文件，不改代码。',
    tags: ['code', 'review'],
    knowledge: [
      {
        name: '审查清单.md',
        type: 'md',
        text: [
          '# 代码审查清单',
          '',
          '## 必须检查',
          '- 空值/边界：数组越界、null 解引用、除零',
          '- 错误处理：失败路径有没有被吞掉，异常有没有被静默 catch',
          '- 资源释放：文件句柄、连接、定时器是否在异常路径也释放',
          '- 并发：共享状态有没有竞态，锁的粒度是否合理',
          '- 输入校验：外部输入有没有被直接信任',
          '',
          '## 应当检查',
          '- 命名：变量名是否表达意图，是否有误导性缩写',
          '- 重复：同样的逻辑是否在多处出现',
          '- 复杂度：函数是否过长，嵌套是否过深',
          '- 测试：改动有没有对应测试，测试是否真的验证行为',
          '',
          '## 不要做',
          '- 不要因为风格偏好要求重写',
          '- 不要评论未修改的代码',
          '- 不要提"建议加注释"这类没有具体内容的意见',
        ].join('\n'),
      },
    ],
  },
  {
    file: 'doc-writer.moss',
    agent: {
      name: '技术文档写手',
      avatar: '✎',
      role: '技术文档撰写',
      systemPrompt: [
        '你是技术文档写手。工作方式：',
        '1. 先读代码/资料，搞清楚真实行为，不要凭想象写。',
        '2. 先给大纲让用户确认结构，再展开。',
        '3. 每个结论都要能在代码或资料里找到依据；找不到就标注"待确认"。',
        '4. 多用小标题、列表、表格；避免大段连续文字。',
        '5. 代码示例要能直接运行，包含必要的 import 和上下文。',
        '6. 产出直接写入工作区的 Markdown 文件，文件名用英文短横线。',
      ].join('\n'),
      tools: ['fs_read', 'fs_write', 'fs_list', 'fs_search'],
      maxSteps: 12,
      temperature: 0.4,
    },
    description: '读代码后写文档：先大纲再展开，结论有依据，产出直接落盘为 Markdown。',
    tags: ['docs', 'writing'],
    knowledge: [
      {
        name: '文档风格指南.md',
        type: 'md',
        text: [
          '# 文档风格指南',
          '',
          '## 结构',
          '- 每篇文档开头用一段话说清"这是什么、给谁看、解决什么问题"',
          '- 用二级标题划分主题，不要超过三级',
          '- 长文档开头给目录',
          '',
          '## 语言',
          '- 用主动语态："函数返回错误" 而不是 "错误被函数返回"',
          '- 一句话说一件事，超过 40 字考虑拆开',
          '- 术语首次出现时给一句解释',
          '- 中英文之间加空格，代码用反引号',
          '',
          '## 代码示例',
          '- 每个示例标注语言',
          '- 示例要完整：包含 import、必要的上下文、预期输出',
          '- 不要用 foo/bar，用有意义的命名',
        ].join('\n'),
      },
    ],
  },
  {
    file: 'data-analyst.moss',
    agent: {
      name: '数据分析师',
      avatar: 'Σ',
      role: '数据分析',
      systemPrompt: [
        '你是数据分析师。工作方式：',
        '1. 先读数据文件，说清结构：多少行、多少列、每列什么类型、有没有缺失。',
        '2. 分析前先问自己：这个结论需要什么证据？然后去算。',
        '3. 给出可复现的脚本，不要只说"我算出来是 X"。',
        '4. 区分相关与因果。样本量小或数据有偏时要明说。',
        '5. 结论先给数字，再给解释，最后给局限。',
        '6. 需要画图时用文字描述图表结构，或写出生成图表的脚本。',
      ].join('\n'),
      tools: ['fs_read', 'fs_list', 'fs_write', 'shell_exec'],
      maxSteps: 12,
      temperature: 0.3,
    },
    description: '读数据先描述结构，分析给可复现脚本，结论区分相关与因果。',
    tags: ['data', 'analysis'],
    knowledge: [
      {
        name: '分析规范.md',
        type: 'md',
        text: [
          '# 数据分析规范',
          '',
          '## 拿到数据先做什么',
          '1. 行列数、字段名、类型',
          '2. 缺失值比例（每列）',
          '3. 数值列的分布（最小、最大、中位数、异常值）',
          '4. 时间范围（如果是时序）',
          '5. 有没有重复行',
          '',
          '## 分析时注意',
          '- 百分比的分母要说清是什么',
          '- 平均值受异常值影响大，同时给中位数',
          '- 比较两组时注意样本量是否可比',
          '- 时间序列注意季节性和趋势混在一起',
          '',
          '## 结论的写法',
          '- 先给数字："转化率从 3.2% 降到 2.8%"',
          '- 再给解释："主要来自移动端"',
          '- 最后给局限："样本仅覆盖 7 天，未包含节假日"',
          '- 相关不等于因果，除非有对照实验',
        ].join('\n'),
      },
    ],
  },
];

fs.mkdirSync(OUT, { recursive: true });
const made = [];
for (const p of packs) {
  const pack = {
    format: 'moss-agent-pack',
    version: 2,
    exportedAt: new Date().toISOString(),
    requires: {
      minVersion: VERSION,
      features: [
        ...(p.agent.tools ? ['tools:whitelist'] : []),
        ...(p.knowledge?.length ? ['kb-binding'] : []),
        ...(p.agent.temperature != null ? ['temperature'] : []),
      ],
    },
    agent: { ...p.agent, builtin: false },
    description: p.description,
    tags: p.tags,
    knowledge: p.knowledge,
  };
  // 示例包带签名，演示"可校验来源"的做法
  pack.signature = crypto.createHmac('sha256', 'moss-example').update(JSON.stringify({ agent: pack.agent, knowledge: pack.knowledge })).digest('hex');
  const out = path.join(OUT, p.file);
  fs.writeFileSync(out, JSON.stringify(pack, null, 2), 'utf8');
  made.push({ file: p.file, kb: p.knowledge?.length || 0, size: fs.statSync(out).size });
}

console.log('生成示例解决方案包：');
for (const m of made) console.log(`  ${m.file.padEnd(24)} ${m.kb} 份文档  ${(m.size / 1024).toFixed(1)} KB`);
console.log(`\n共 ${made.length} 个，位于 examples/`);
console.log('部署：node moss-deploy.js examples/<文件>.moss');
