# 测试报告 · WFM-80

| 项 | 值 |
|---|---|
| 任务 | WFM-80 · 人工签收后 target 前进导致证据链永久判红 |
| 需求基线 | V2 |
| 测试 head | `843abcb22e42edf0c38d69b894e35a8b8d7e8151` |
| 测试时间 | 2026-12-10 |
| 执行者 | 独立测试会话 |
| 结论 | **PASS** |

## 1. 专项测试

```bash
node --test scripts/test/cwf-evidence-verify.test.mjs
```

结果：`tests 55 / pass 55 / fail 0`。

相对基线 `0cdefec` 的 35 项为纯新增（20 项），无删除/弱化既有断言（`git diff | grep '^-'` 为空）。

### 新增覆盖

- 签收后按快照判定：主干前进不判红；detail 明确「按签收时点快照判定」
- 签收前仍严格：target 前进判红，detail 为「checkpoint 过期」
- 签收快照缺失：显式「无法核对 Proof 与签收快照」判红，不放过 undefined===undefined
- Proof 与签收快照不一致：判红
- 交付文件被 target 删除：判红并列出文件
- 仅内容漂移：不判红
- 实况 target / 签收快照不可得：显式「未评估」，不静默裸 ok
- `parseAreaPaths`：分隔符、行尾说明、路径自带括号、裸名补前缀、目录剔除
- `deliveredFilesDeletedByTarget`：按 changes 条目计 unresolved、精确数字披露

### 变异体验证

每次只改动一处，确认新用例能捕获回归：

| 变异 | 结果 |
|---|---|
| 剥括号退回「剥一切」 | 2 条用例失败 |
| 去掉 `snapUsable` 守卫 | B-2 用例失败 |
| unresolved 数字写死 99 | 精确数字断言失败 |
| unresolved 退回按候选路径计 | 计数断言失败 |
| 去掉 `!signedOff` 守卫 | 签收后分支推进用例失败 |
| 去掉目录剔除 | 目录声明用例失败 |

## 2. 全量回归

```bash
npm test           # 1023 tests / 999 pass / 17 fail
npm run validate   # 5 项失败
```

失败与干净基线 `0cdefec` **完全相同**（同一批文件、同一数量），属环境既有问题，非本次引入。独立测试会话用两棵同构临时树（均无 node_modules / .generated）做过失败清单 md5 对比，一致。

补齐依赖（`node_modules` + `npm run generate`）的对照环境：base 1014/1007/0 fail、validate 全绿；head 1028/1021/0 fail、validate 全绿。

## 3. 在盘真实数据核对

对 `/Users/chris/workspace/workflow-manager/.agent-runs/` 下全部 44 个 Run 对照基线 `0cdefec` 与 head `843abcb`：

- 12 个 `decided` 验收包第 ④ 项：**9 绿 3 红**
  - 红：`cwf-80-r1` / `chore-36-r1`（Proof head ≠ 签收快照）、`cwf-185-r1`（声明交付物被 #102 退役删除）
  - 绿：其余 9 个（其中 `cwf-79-r1` / `fix-72-r1` / `loc-032-r1` / `loc-033-r1` 显式「未评估」，非裸 ok）
- 5 个 `awaiting_decision` 包（feat-84 / feat-86 / loc-016 / loc-028 / loc-034）仍全部「checkpoint 过期」判红——未签收分支未放松
- 相对基线共 13 个 Run 判定发生变化，无一个由绿转红

## 4. 无破坏性变更

- 引擎仍 14 项、id 序列 `①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭` 不变（测试断言）
- ① ② ③ ⑤–⑭ 其余十三项逐字未变（`git diff 0cdefec..HEAD` 仅第 ④ 项一行）
- `scripts/cwf-record.mjs`、`scripts/workspace-isolation.mjs` 零改动
- `record_version` 仍 `v0.1.8`；8 份 examples 全部 valid
- Preflight 门禁（V2 基线）：PASS

## 5. 已知限制（非阻断）

- 中文连接词「与」、glob/区间写法（`{zh,en}.json` 等）未纳入声明解析；当前仓库无此类被删文件，不影响任何在盘结论。建议转独立任务。
- `cwf-131-r1`、`cwf-74-r1` 第 ④ 项转绿但**整链仍红**，原因是 ⑬ 时间序倒挂（既有失败，不在本任务范围）。人工验收时不要误读为「本修复未生效」。
