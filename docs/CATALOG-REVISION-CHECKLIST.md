# 目录变更与旧比较失效检查表

本表定位能力目录版本、旧比较换选及历史采用报告之间的约束，供接入和审查时逐项核对。代码基线为 `5a6ef35`。本轮通过已选用的 RDC 内容检索入口完成 `src/`、`tests/` 搜索及关键上下文读取；下列测试是静态定位，本轮没有重跑这些既有基础测试。

## 实现与回归位置

链接固定到本次核对的公开提交，避免以后文件行号变化影响复查。

| 要核对的行为 | 实现位置 | 相关回归位置与核对结果 |
| --- | --- | --- |
| 同内容刷新保持版本；条目顺序、任务类型顺序和默认值规范化后不应误报变化 | [capability-advisor.mjs:439](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/src/capability-advisor.mjs#L439) | [capability-catalog.test.mjs:157](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/tests/capability-catalog.test.mjs#L157)：检查相同快照的 `changed:false` 和版本不变。 |
| 实际新增、移除或变化时才提升目录版本；空快照清空外部条目 | [capability-advisor.mjs:455](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/src/capability-advisor.mjs#L455) | 同上测试检查替换、清空和重复清空；四个默认条目保留。 |
| 比较冻结当时的目录版本、目录成员和可执行成员 | [capability-advisor.mjs:528](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/src/capability-advisor.mjs#L528) | [capability-catalog.test.mjs:331](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/tests/capability-catalog.test.mjs#L331)：冻结的是整个当时目录，后加入的能力不能倒写进旧报告。 |
| 新换选若发现目录版本已变，拒绝并返回 409 | [capability-advisor.mjs:562](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/src/capability-advisor.mjs#L562) | [capability-catalog.test.mjs:315](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/tests/capability-catalog.test.mjs#L315)：实际清空后旧 `select` 被拒；同内容刷新后仍允许选择。 |
| 已有选择的历史报告仍可按冻结成员补记，并保留旧版本 | [capability-advisor.mjs:573](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/src/capability-advisor.mjs#L573) | 上述 315 测试检查清空后的幂等读回和晚到报告；331 测试检查旧成员、采用不一致与未来成员拒绝。 |
| 同一选择的报告不能改写成另一结果 | [capability-advisor.mjs:592](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/src/capability-advisor.mjs#L592) | 315 测试在已有报告后改报失败，预期 409；质量反馈晚到时应另留事实记录，不能覆盖原报告。 |
| MCP/SDK 路径也保留刷新、旧换选拒绝与旧报告语义 | [capability-mcp.test.mjs:554](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/tests/capability-mcp.test.mjs#L554) | 测试通过真实 SDK/stdio 刷新，再检查 `isError:true`、`status:409`，以及旧报告版本和幂等结果。 |
| 状态投影要求选择与比较的版本一致 | [status-window.mjs:69](https://github.com/cihuagu/Agent-Tool-Center/blob/5a6ef357cd44ef99ee8a7332662805cf688a40c5/src/status-window.mjs#L69) | 这是显示记录间的一致性检查，不代替服务端的旧比较 409 校验；本表没有单独验收原生显示行为。 |

## 接入时的处理顺序

1. 先完整分页读取目录，确认当前版本、来源、可用性及本次任务直接适用的具体入口。收录不代表 ready。
2. 比较后保存实际返回的 `comparisonId`、候选和选择，不自行拼接身份。用户真实换选才记录 `user_requested`。
3. 若换选返回 409，重新读取当前目录并重新比较，沿用用户原换选要求；若 B 尚未核验或已不可用，解释原因，不悄悄回到 A。
4. 对新比较的有效选择再执行真实宿主操作。已经执行过的 A 保留真实记录，换选只影响后续操作。
5. 按实际采用结果报告；未执行为 `not_run`、`actualCapabilityId:null`。质量与调用完成分别核对，纯指令 Skill 不能报告为已执行。

比较／候选记录不存在或已被有界缓存淘汰时可能返回 404（实现位于上述 select 的前一条检查），不能把它与目录版本变化的 409 混为一谈。服务不会自动替 Agent 重新比较、调用宿主或保存用户原话，这些仍由接入流程负责。

## 本轮完成与未覆盖

- 主体搜索已取完：`src/` 20 个匹配、90 行含上下文结果；`tests/` 62 个匹配、264 行结果，三页全部取回。匹配还含常驻状态超时、维护锁和网页旧轮询等同词场景，已按上下文排除，没有把它们写成目录版本机制。
- 已实际完成本轮候选比较、真人 A→B 换选、由 B 检索并读取上下文，主 Agent 据其结果整理本表。可用性与采用仍为 Agent 自报，不冒充独立宿主审计。
- 本轮选择期间目录版本稳定；没有为了验收人为再改目录触发一遍 409。已有单元／SDK测试仅定位，没有重复全量回归，也不以历史测试数字当本轮重跑。
- 未覆盖：本轮真实聊天中“用户刚要求换选、目录同时变化”的竞态；新宿主／重连后自动恢复外部目录；所有界面显示与更多具体任务入口的就绪状态。这些不能由本表或当前一次检索推断。

本次未修改能力助手代码、执行权限或全局配置。个人目录快照、真实选择身份和用户反馈记录保存在本地证据中，不随本表公开。
