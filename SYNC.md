# 分支与上游同步约定

本仓库是 `TencentCloud/TencentDB-Agent-Memory` 的 fork，日常开发基于 v2 多包架构
（`MemoryCore` / `MemoryKnowledge` / `MemoryPanel` / `MemoryProxy`）。

远端：`origin` = 个人 fork；`upstream` = TencentCloud 官方。

## 分支分工

| 分支 | 角色 | 规则 |
| --- | --- | --- |
| `mirror/upstream` | 上游默认分支 `feat/server_team` 的只读镜像 | 只做 ff-only 快进，**不产生任何本地提交** |
| `custom/dev` | 本地定制分支 | 所有本地改动提交于此，基于 `mirror/upstream`，同步时 rebase |
| `main` | 上游另一条产品线（单包 npm 插件，版本 0.3.6，代码在根 `src/`） | 与 v2 开发无关，仅保留查阅；不要在其上做定制 |

## 同步流程

```bash
# 1. 拉取上游
git fetch upstream --tags --prune

# 2. 更新镜像分支（必须 ff-only；失败说明上游改写了历史，先人工确认）
git switch mirror/upstream
git merge --ff-only upstream/feat/server_team

# 3. 定制分支 rebase 到新镜像
git switch custom/dev
git rebase mirror/upstream

# 4. 验证后推送定制分支（不要推送 mirror/upstream）
git push origin custom/dev
```

## 冲突处理

1. rebase 冲突先看是否命中本地"侵入点"：侵入式改动都带 `20xx-xx-xx:` 日期注释，便于定位和取舍。
2. 上游若发生目录重构（例如 `MemoryCore/src` → 根 `src`），不要强行 rebase：从最新
   `mirror/upstream` 新建分支，按功能手工移植定制块，再把 `custom/dev` 重置到新分支上。
3. 保底回退：`git reset --hard mirror/upstream` 放弃全部定制；提交历史在 reflog 中可找回。

## 定制代码放置原则

1. 优先"新增"而非"修改"：新增文件、配置项、可选项，尽量不改上游既有代码路径。
2. 必须侵入时，集中在少数装配点（启动入口、config 解析、worker 主循环），并加日期注释说明原因。
3. 默认行为与上游保持一致；本地策略通过 yaml / 环境变量开启，避免影响他人部署。
4. 禁止提交：`.env`、`MemoryKnowledge/data/`、日志、`node_modules`、临时笔记（如 `test.md`）。
5. 提交前跑相关测试：`cd MemoryCore && ./node_modules/.bin/vitest run <测试文件>`。

> 本文档位于 `custom/dev`，镜像分支保持与上游完全一致。
