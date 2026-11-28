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

提取生成角色报告后，可在「关系图」页签选择书籍，搜索人物、筛选关系并查看来源卡片。

### 审计小说原文兼容性

在正式提取前，可递归检查一个目录下的 `.txt` 是否能被真实解码器和章节解析器处理：

```powershell
pnpm audit:novels -- --input "D:\Novels"
```

命令向标准输出写入 JSON，包含每本书的编码、章节数、空章/短章/重复标题/异常标题统计。全部通过返回 `0`；存在超阈值或文件处理错误返回 `1`；参数或目录无效返回 `2`。阈值均可通过命令参数调整，运行 `pnpm audit:novels -- --help` 查看完整说明。该命令只读，不会整理或修改原文。

若审计发现原文内已经存在真实的 Unicode 替换字符 `U+FFFD`，可以生成不覆盖源文件的规范化副本：

```powershell
pnpm normalize:novels -- --input "D:\Novels\book.txt" --output "D:\Novels-normalized"
```

规范化器只把 `U+FFFD` 替换为显式的 `〔原文缺字〕` 标记，并统一输出为无 BOM UTF-8；不会猜测缺失字符、补写正文或删除内容。输出目录同时包含确定性的 `normalization-manifest.json`，记录源/输出 SHA-256、编码、替换位置与数量。输入、输出和缺字标记均可配置，运行 `pnpm normalize:novels -- --help` 查看完整说明。

若审计发现一部小说含有非相邻的完全重复章节，可对单个规范化副本执行保守的精确去重：

```powershell
pnpm dedupe:novel -- --input "D:\Novels-normalized\book.txt" --output "D:\Novels-cleaned\book.txt" --report "D:\Novels-cleaned\book.deduplication.json"
```

该工具只删除“规范化标题相同且解析后正文逐字相同”的后续副本；同名异文全部保留，不做模糊匹配，也绝不覆盖输入文件。写入前会用真实解码器和解析器回读校验，报告记录被删除章节的原解析索引、正文 SHA-256 以及所有同名异文组。运行 `pnpm dedupe:novel -- --help` 查看完整说明。

若来源是 EPUB，可按书内 OPF/spine 的阅读顺序转换 XHTML 正文：

```powershell
rtk python scripts/convert-epub-to-txt.py --input "D:\Books\book.epub" --output "D:\Books-normalized\book.txt" --author "作者"
```

对于旧站导出的非标准 TXT，可显式选择“更新时间前一行”或“册级章节”策略包装标题；默认不会自动猜测：

```powershell
rtk python scripts/normalize-legacy-novel-txt.py --input "D:\Books\book.txt" --output "D:\Books-normalized\book.txt" --source-encoding gb18030 --heading-strategy before-update-marker
```

两项工具都拒绝直接覆盖输入源，并统一输出无 BOM UTF-8。EPUB 转换器还会报告 spine 节点数、文本块数和源/输出 SHA-256；转换后仍应运行 `pnpm audit:novels` 验证章节边界。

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
# 运行工作区 TypeScript 测试
pnpm test:ts

# 运行桌面端测试
pnpm --filter @novel-extractor/desktop test

# 查看覆盖率
pnpm --filter @novel-extractor/desktop test -- --coverage
```

## 文档

- [人物关系图谱使用与边界](docs/人物关系图谱使用与边界.md)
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
