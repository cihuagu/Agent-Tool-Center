# 贡献前检查表

用于准备一项可以复核的贡献：先看清文件范围，再按改动类型验证，最后准确记录结果。命令均从项目根目录运行。

## 1. 看清本次文件范围

```sh
git status --short
git diff --stat
git diff -- path/to/tracked-file
```

`git status --short` 中的 `??` 表示未跟踪文件，普通 `git diff` 不会展示它的正文。提交前应单独读取并审阅这些文件。

需要将新文件显示成差异时，Windows 可以运行：

```sh
git diff --no-index -- NUL docs/CONTRIBUTOR-CHECKLIST.md
```

Linux/macOS 将 `NUL` 换为 `/dev/null`。该命令发现差异时退出码为 `1`；大于 `1` 才表示错误。阅读差异不会暂存、提交或推送文件。

## 2. 找到已有入口

| 目的 | 项目内已有入口 | 使用条件与结果范围 |
| --- | --- | --- |
| 体验自动、推荐、人工选择 | [本地演示](../scripts/demo-capability-choice.mjs) | Node.js 22+；无依赖演示使用两个固定本地读取器。 |
| 检查现有运行条件 | [只读诊断](../scripts/doctor.mjs) | 报告可验证的就绪或未知状态；连接和事件投递另行核对。 |
| 连接当前桌面聊天 | [桌面桥接指南](DESKTOP_BRIDGE.md) | 需要宿主提供持久工具会话及真实聊天 UUID；每次调用核对绑定。 |
| 维护 JSON Hook | [安装维护指南](INSTALLATION.md)、[维护入口](../scripts/manage-hooks.mjs) | 先生成具体预览；实际全局修改须单独获准，保留备份与收据。 |
| 检查目录变更的接入处理 | [目录版本检查表](CATALOG-REVISION-CHECKLIST.md) | 按具体行为定位实现、回归和仍未覆盖项。 |

运行命令和版本要求以 [package.json](../package.json) 为准：项目要求 Node.js `>=22`，当前运行依赖为锁文件固定的官方 MCP SDK。

```sh
node scripts/demo-capability-choice.mjs --mode manual
node scripts/doctor.mjs
```

两条命令分别用于本地选择演示和环境诊断。演示会要求选择；诊断会报告它实际能够检查的条件。首次安装项目依赖的步骤见 [贡献说明](../CONTRIBUTING.md)。

## 3. 按改动范围选择验证

| 改动涉及 | 优先查看的现有测试 |
| --- | --- |
| 能力目录、比较与刷新 | [目录测试](../tests/capability-catalog.test.mjs)、[建议器测试](../tests/capability-advisor.test.mjs) |
| 当前聊天模式、桥接和重连 | [模式状态测试](../tests/desktop-chat-mode-state.test.mjs)、[桥接测试](../tests/desktop-chat-session.test.mjs) |
| 状态窗控件和语言 | [单窗控件测试](../tests/single-window-controls.test.mjs)、[原生语言测试](../tests/native-window-language.test.mjs) |
| JSON Hook 维护 | [维护测试](../tests/hook-maintenance.test.mjs)、[维护命令测试](../tests/hook-maintenance-cli.test.mjs) |
| 诊断或本地演示 | [诊断测试](../tests/doctor.test.mjs)、[演示测试](../tests/demo-capability-choice.test.mjs) |

先读受影响路径，再运行相关测试。例如，目录行为变更可先运行：

```sh
node --test --test-concurrency=1 tests/capability-catalog.test.mjs tests/capability-advisor.test.mjs
```

纯文档改动应核对链接、命令、行为说明及其依据。产品代码变更应验证实际影响，并按 [CI 配置](../.github/workflows/ci.yml) 完成所需检查。

```sh
npm test
```

`npm test` 使用串行测试配置。`npm run check` 与 `npm test` 相同，都会执行全量测试。CI 在 Ubuntu、Windows 的 Node.js 22 环境运行；本地通过仍需核对远端结果。可选资源及平台条件导致的跳过应说明原因。

## 4. 交付可复核的结果

- 写清解决的问题、实际改动、影响范围与回退方式。
- 列出本次真正执行的检查、结果和跳过原因；历史结果单独标明。
- 能力选择案例说明候选就绪依据、推荐理由、选择来源与实际采用。已执行的 A 应保留记录，换选只影响后续工作。
- 区分调用完成、产物核对和用户质量反馈；尚未收到反馈时如实保留待反馈状态。
- 提交内容遵循 [安全说明](../SECURITY.md)；个人快照、凭证、聊天正文、原始调用及备份留在适当的本地位置。
