# NovelExtractor - 小说信息提取工具

[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

基于 LLM 的桌面端小说世界观信息提取工具。新建提取任务默认使用 `staged-card-v1`：先把一个章节窗口提炼成中间卡片，再通过正式报告的独立索引定位目标，最后逐张卡片安全写入 Markdown 报告。

## 特性

- 🎯 **模板驱动**：按用户选中的模板和 Prompt Profile 提取信息，保留窗口、模板和规则 Hash。
- 🪟 **章节窗口**：默认按十章窗口处理；窗口规划、重叠上下文和覆盖跳过规则仍由任务配置控制。
- 🗂️ **中间卡片**：每个“窗口 × 模板输出目标”生成一个含多张候选卡片的原子 JSON 产物，而不是让模型直接在大报告中边找边改。
- 🧭 **独立卡片索引**：每份正式报告维护稳定 `cardId`、名称、摘要、`cardHash` 和顺序；正式报告始终是事实来源，索引可按需重建。
- 🧩 **逐卡片合并**：一次只处理一张中间卡片；匹配到的全部旧卡片集合会固定，小卡整卡合并，大卡按完整字段分批合并。
- ✍️ **受限写入**：整卡与字段批次分别只开放对应的语义化修改工具和统一跳过工具；模型只提交目标与内容，报告 Hash、字段 Hash、批次和允许目标等机械参数由宿主绑定，也不开放通用搜索、读取或字符串编辑工具。
- 🔄 **精确续跑**：中间产物、匹配集合、字段批次和写后 Hash 都持久化；中断后从最近成功的卡片或字段批次继续。
- 🧱 **旧任务兼容**：已有 `legacy-direct-v1` 任务继续走原有工具循环，不会被静默迁移为新流程。
- 📊 **运行可观察性**：任务日志记录阶段、上下文清单、工具白名单、Hash 与进度，供桌面端展示和排查。

## 快速开始

### 安装

请参考项目构建流程启动桌面端。CLI 安装方式已移除。

### 配置环境变量

```bash
# Windows PowerShell
$env:DEEPSEEK_API_KEY = "your-api-key"
$env:DEEPSEEK_BASE_URL = "https://api.deepseek.com"  # 可省略，默认就是 DeepSeek
$env:DEEPSEEK_MODEL = "deepseek-v4-flash"            # 可选：deepseek-v4-pro

# Linux/Mac
export DEEPSEEK_API_KEY="your-api-key"
export DEEPSEEK_BASE_URL="https://api.deepseek.com"
export DEEPSEEK_MODEL="deepseek-v4-flash"
```

### 使用

桌面端是主入口。启动后在任务页选择小说、模板、章节范围和模型，再创建并运行提取任务。

## 架构

### 核心模块

桌面端由 `@novel-extractor/*` 工作区包与主进程/渲染进程模块共同构成（配置、任务、模型、提取、模板、持久化、卡片索引与受限工具链）。

### 默认数据流：`staged-card-v1`

```text
桌面端启动
  -> 读取项目、任务和默认配置
  -> 解析章节并规划窗口
  -> 为窗口 × 模板输出目标检查覆盖索引
  -> 阶段 1：仅携带当前窗口原文，提取一个 cards[] 中间文件（无工具）
  -> 阶段 2：确保目标正式报告的独立卡片索引可用（无原文、无工具）
  -> 阶段 3：按 cards[] 顺序逐张处理候选卡片
       -> 3A：候选卡片 + 完整索引，确定 new / matched / uncertain（无工具）
       -> 3B：固定全部命中旧卡片，整卡或完整字段批次合并
             整卡仅开放 apply_whole_card_changes / skip_report_card_changes
             字段批次仅开放 apply_field_batch_changes / skip_report_card_changes
  -> 所有候选完成且报告与索引一致后，登记窗口 × 模板覆盖完成
```

关键边界：十章原文只会进入阶段 1。阶段 2、3A、3B 及其纠错请求都不再携带原文；阶段 3B 也不会让模型自行 `grep`、`read_file` 或 `edit_file` 正式报告。所有模型交互统一限制在 500,000 个 Unicode 字符以内（消息、工具定义和预计输出合计），整卡或索引卡片放不下时按完整字段动态分批，字段不截断。

### 旧任务兼容

任务会保存 `flowVersion` 快照。旧任务缺少该字段时按 `legacy-direct-v1` 运行，保留原有直接工具循环语义；新任务使用 `staged-card-v1`。即使为旧报告补建卡片索引，也不会改变旧任务的 `flowVersion` 或让已覆盖窗口重新提取。

## 测试

```bash
# 运行所有测试
pnpm test

# 运行桌面端测试
pnpm --filter @novel-extractor/desktop test

# 查看覆盖率
pnpm --filter @novel-extractor/desktop test -- --coverage
```

## 文档

- [提取流程大白话梳理](docs/提取流程大白话梳理.md) - 默认 staged-card-v1 的完整业务流程、边界和恢复规则
- [十章中间卡片、独立索引与逐卡片合并实施计划](docs/superpowers/plans/2026-08-08-十章中间卡片索引与逐卡片合并实施计划.md) - 本次流程升级的实现任务与验收标准
- [项目实施建议报告](docs/项目实施建议报告.md) - 技术选型、风险评估、成本估算
- [实施进度报告](docs/实施进度报告.md) - 开发进度、架构亮点
- [项目完成报告](docs/项目完成报告.md) - 最终交付、使用指南

## 运行与使用边界

- 费用、Token 和缓存数据以任务运行时实际统计为准。
- 正式报告是用户可见的事实来源；索引只是帮助定位和恢复的可重建缓存。
- 索引的一句话摘要与当前 `cardHash` 绑定。卡片正文实际改变后，系统会逐卡重新判断摘要是否仍准确：可以判断后保持原文，但不能未经判断直接沿用。
- 超大卡片按完整字段批次处理；若单个字段仍超出模型上下文预算，任务会保留断点并报告明确错误，不会静默截断或把它当成无更新。
- LLM 生成的报告仍建议结合业务目标进行人工审阅。

## 许可证

MIT

## 致谢

- 参考项目：[DeepSeek-Reasonix](https://github.com/esengine/DeepSeek-Reasonix)
- 模型：兼容 OpenAI Chat Completions 的已配置供应商
- 开发：Claude Code (Opus 4.8)
