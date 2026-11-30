# 闲时队列 Redis 化 + 审查问题优化方案

> 状态：已落地 P0 语义修复（2.1 flushed、2.8 空数组、2.10 漂移检查）与 P1 standalone 重启恢复（2.2/2.5 的 DB 持久化恢复 + attempts 上限）；Redis 后端（P2+）仍为方案。
> 基线：`custom/dev @ 1cb032b`（含闲时闸门、code-graph 排队、立即执行按钮）。
> 范围：MemoryKnowledge（KS）闲时队列，以及 MemoryCore / MemoryPanel 中与闸门、排队、恢复相关的审查结论。

---

## 0. 现状速览

| 组件 | 当前实现 | 关键文件 |
| --- | --- | --- |
| 延迟队列（deferred） | DB 即队列：行上 `status=pending` + `internal_status=deferred` + `deferred_until`，调度器到点扫描放行 | `MemoryKnowledge/src/store/deferred-scheduler.ts` |
| 执行队列（queued/processing） | 进程内 `BuildQueue`（每个资产一条 `SerialQueue`），fire-and-forget | `MemoryKnowledge/src/store/build-queue.ts`、`serial-queue.ts` |
| 重启恢复 | 把非 `deferred*` 的 pending/processing 一律标 failed | `MemoryKnowledge/src/store/sqlite-store.ts:566-585` |
| 闸门策略 | 两份完全相同的 `offpeak-policy.ts`（MemoryCore / MemoryKnowledge） | 两处 `src/utils/offpeak-policy.ts` |
| 前端排队态 | `internal_status=deferred` 停止轮询，`deferred_until` 到点单次刷新 | `MemoryPanel/web/src/lib/codeGraphPolling.ts`、`useCodeSources.ts` |

结论：deferred 本身已持久化，**真正会丢的是「已放行但尚未执行完」的 queued/processing**；Redis 化的目标是把「执行队列 + 租约 + 恢复」从进程内搬到共享后端，而不是重复存储 deferred。

---

## 1. 队列切 Redis（team/server 模式）

### 1.1 目标与非目标

目标：

1. 多实例 / 重启场景下，queued/processing 任务不丢、不重复执行。
2. 复用 MemoryCore / MemoryGateway 已有的 Redis 配置（`REDIS_*`、`STATE_BACKEND`、`TDAI_DEPLOY_MODE`），不引入第二套连接配置。
3. standalone 无 Redis 时保持今天的行为，且失败可观测。
4. 迁移对现有 SQLite 数据无破坏，可回滚。

非目标：

- 不把 SQLite 换成分布式数据库。KS 的 wiki/code-graph 状态仍以 SQLite 为准。
- 不做跨数据卷的任务分发。任务执行仍要求数据目录本地可达，详见 1.4。
- 本期不引入 Kafka / 独立队列服务。

### 1.2 配置方式与后端判定

新增 KS 配置（只新增队列相关，其他沿用 `KNOWLEDGE_*`）：

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `KNOWLEDGE_QUEUE_BACKEND` | `auto` | `auto` / `redis` / `local` |
| `KNOWLEDGE_REDIS_URL` | 空 | 可选 DSN，优先级高于 `REDIS_*`；例 `redis://:pass@redis:6379/0` |
| `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` / `REDIS_DB` | 127.0.0.1 / 6379 / 空 / 0 | 与 MemoryCore 共用 |
| `REDIS_KEY_PREFIX` | `tdai_memory` | 与 MemoryCore 共用；KS 实际命名空间为 `${prefix}:knowledge:queue` |
| `KNOWLEDGE_QUEUE_NAMESPACE` | `knowledge` | 多环境隔离用 |
| `KNOWLEDGE_QUEUE_POLL_MS` | `1000` | worker 拉取间隔 |
| `KNOWLEDGE_QUEUE_LEASE_MS` | `600000` | 单任务租约（10 分钟） |
| `KNOWLEDGE_QUEUE_MAX_ATTEMPTS` | `3` | 超过后置 failed 并保留错误 |
| `KNOWLEDGE_QUEUE_AFFINITY` | `auto` | `shared` / `instance` / `auto`（service→shared，standalone→instance） |
| `KNOWLEDGE_QUEUE_JITTER_MS` | `300000` | 自动任务放行抖动上限 |
| `KNOWLEDGE_QUEUE_CONCURRENCY` | `1` | 单实例并发（wiki 内部另有 LLM 并发限制） |

后端判定（`auto`）：

```
if KNOWLEDGE_QUEUE_BACKEND == local            -> local
if KNOWLEDGE_QUEUE_BACKEND == redis            -> redis（启动 ping 失败直接 fail-fast）
if KNOWLEDGE_REDIS_URL 非空                     -> redis
if STATE_BACKEND == redis                      -> redis
if TDAI_DEPLOY_MODE == service                 -> redis
否则                                            -> local
```

team/server 示例（memory-hub 共用一份 .env）：

```bash
TDAI_DEPLOY_MODE=service
STATE_BACKEND=redis
REDIS_HOST=redis
REDIS_PORT=6379
REDIS_PASSWORD=***
REDIS_KEY_PREFIX=tdai_memory
KNOWLEDGE_QUEUE_BACKEND=auto
# 可选
KNOWLEDGE_QUEUE_AFFINITY=shared
KNOWLEDGE_QUEUE_CONCURRENCY=1
```

standalone 示例：

```bash
# 不配置任何 REDIS_*；或显式关闭
KNOWLEDGE_QUEUE_BACKEND=local
```

启动行为：

- `auto`：Redis 不可达 → 打印 `【P2】queue backend=local (redis unreachable: ...)`，继续以 local 启动；`/health` 标记 `queue.degraded=true`。
- `redis`（显式）：不可达 → 启动失败，错误信息包含 host/port/prefix，避免「以为开了 Redis 实际单机跑」。
- 运行中连接断开：停止 claim，进入 `degraded`；新任务继续写 DB（见 1.6），后台指数退避重连；恢复后自动补投。
- Redis 版本要求：≥ 6.2（`LMOVE`/`ZADD`/Lua）；< 6.2 时退化为 Lua 脚本路径，和 MemoryCore 的 `PeekStrategy` 风格一致。

### 1.3 Redis 数据结构与状态机

状态机（SQLite 仍是事实源，Redis 只是调度与租约）：

```
deferred ──到点/立即执行──▶ queued ──claim──▶ processing ──成功──▶ ready
    ▲                         │                    │
    └────── 重试/租约过期 ─────┘                    └──失败达上限──▶ failed
```

Key 设计（`ns = ${REDIS_KEY_PREFIX}:${KNOWLEDGE_QUEUE_NAMESPACE}:queue`）：

| Key | 类型 | 用途 |
| --- | --- | --- |
| `ns:due:high` / `ns:due:normal` / `ns:due:low` | ZSET | 到点时间（ms）为 score，member=jobKey；按优先级分三个 ZSET |
| `ns:job:{jobKey}` | HASH/STRING | 任务元数据 JSON：kind/serviceId/teamId/assetId/op/attempts/instanceId/dueAt |
| `ns:lease:{jobKey}` | STRING PX | 持有者 token + 过期时间 |
| `ns:instances:{instanceId}` | STRING PX | 实例心跳，用于 affinity 过滤与「死的 instance 任务回收」 |

`jobKey = {kind}:{serviceId}:{teamId}:{assetId}`，天然对同一资产去重；重复 enqueue 用 `HSETNX` + `ZADD NX`，不改已存在任务的 dueAt（除非显式「立即执行」）。

Claim（单条 Lua，原子）：

```
for zset in high, normal, low:
  ids = ZRANGEBYSCORE zset -inf now LIMIT 0 20
  for id in ids:
    if job.instanceId && job.instanceId != self && instance alive: continue
    ZREM zset id
    if SET lease:{id} token NX PX leaseMs:
      return id, job
return nil
```

完成/失败：`DB CAS 更新 → XACK 等价物（DEL job + DEL lease）`。租约续期由 worker 每 `leaseMs/3` 续一次；续期失败立即停止执行并让任务可被回收（避免双跑）。

### 1.4 执行、串行与数据亲和

- **串行保证**：同一 `jobKey` 在 Redis 里只有一个 member；claim 后 DB 用条件更新做第二道闸：
  ```sql
  UPDATE knowledge_wiki
     SET status='processing', internal_status='running', claimed_by=?, claim_expires_at=?
   WHERE wiki_id=? AND status='pending' AND internal_status IN ('queued','deferred')
  ```
  `changes=0` 说明已被别的实例拿走，直接丢弃该次 claim。code-graph 同理。
- **数据亲和**：wiki 文件、git clone、codegraph 索引都在 `KNOWLEDGE_DATA_DIR` 下。
  - `AFFINITY=shared`：要求多实例共享同一数据卷（NFS/COS 挂载等），任意实例可执行。
  - `AFFINITY=instance`：任务写入 `instanceId`，只有该实例消费；其他实例只负责到期唤醒（可选）。
  - **重要约束**：多副本共享 SQLite（尤其 NFS）本身不可靠。team/server 若要真正多副本，需要先把 KS 状态库换成服务端数据库；否则建议「单 KS + Redis 持久队列」，Redis 解决重启恢复，不解决横向扩容。这一点必须在部署文档中写明，避免误配。
- **本地 BuildQueue 保留**：作为进程内串行优化；Redis 模式下它不再承担持久化职责，进程重启后由 Redis 重新投递。

### 1.5 standalone 回退行为（矩阵）

| 场景 | 行为 | 任务是否丢 |
| --- | --- | --- |
| 无 Redis，`local` | 现象不变：DB deferred + 进程内 BuildQueue | deferred 不丢；queued/processing 仍会随重启丢失（由阶段 P1 修复） |
| `auto`，Redis 配置存在但 ping 失败 | 降级 local + P2 日志 + health degraded | 同上 |
| `redis` 显式，ping 失败 | 启动失败 | 不启动，无静默降级 |
| Redis 运行中断开 | stop claim，degraded；新任务只落 DB；重连后补投 | 不丢（DB 有行） |
| Redis 数据被清空 | 启动 reconcile 从 DB 重建 | 不丢 |
| Redis 主从切换 | ioredis 自动重连；租约未过期的任务可能重复 claim，由 DB CAS 拦住 | 不重复执行 |

### 1.6 迁移路径

**Schema（幂等 ALTER，启动时执行）**：

```sql
ALTER TABLE knowledge_wiki ADD COLUMN queued_at TEXT;
ALTER TABLE knowledge_wiki ADD COLUMN claimed_by TEXT;
ALTER TABLE knowledge_wiki ADD COLUMN claim_expires_at TEXT;
ALTER TABLE knowledge_wiki ADD COLUMN queue_attempts INTEGER NOT NULL DEFAULT 0;
-- knowledge_code_graph 同样四列
```

**阶段 0（升级前）**：发布说明要求「先等队列清空或停机升级」。若无法停机，按下面兼容逻辑处理。

**阶段 1（新版本启动，双写）**：

1. 跑 ALTER。
2. `reconcile()`：
   - 读 DB 所有 `status=pending AND internal_status LIKE 'deferred%'` → 按 `deferred_until`（空则 now）`ZADD NX`。
   - 读所有 `internal_status='queued'`（含历史 failed + `sync_error='interrupted by restart'` 的行）→ `ZADD` dueAt=now，attempts 保留。
   - 读所有 `status=processing AND claim_expires_at < now` → 重置为 queued 后入队。
3. 开始消费 Redis；本地 `DeferredScheduler` 在 redis 模式下只做「到期投影」，不再直接 `resumeDeferred()`，避免双入口。

**阶段 2（滚动升级兼容）**：

- 老实例只会本地放行。把所有 `deferred→queued` 的转换改成**单条 CAS**：
  ```sql
  UPDATE ... SET internal_status='queued' WHERE ... AND internal_status='deferred'
  ```
  只有赢家能入队，老实例与新实例并存也不会双跑。
- 新实例消费 Redis；老实例仍走本地，任务最终由 DB CAS 保证最多一个执行者。

**阶段 3（回滚）**：

- 设 `KNOWLEDGE_QUEUE_BACKEND=local`，重启即可；DB 字段保留不读。
- Redis key 设 7 天 TTL（或手动 `SCAN ns:*` 清理）；任务已全部落 DB，不会因清 Redis 丢失。
- 回滚前确认没有 `processing` 且租约未过期的任务，否则先等其完成/过期。

**历史已丢任务**：旧版把 queued 标成了 failed，但 `internal_status` 仍保留为 `queued`。迁移脚本可按 `status='failed' AND internal_status='queued' AND sync_error='interrupted by restart'` 且更新时间在 N 天内，重置为 pending/queued 并重新入队；默认关闭，需显式开关。

### 1.7 可观测与健康检查

`GET /health`（KS 已有）扩展：

```json
{
  "queue": {
    "backend": "redis",
    "degraded": false,
    "deferred": 12,
    "queued": 3,
    "processing": 1,
    "oldestDueAt": "2026-11-30T18:00:00.000Z",
    "leaseExpiredLastHour": 0,
    "reclaimedLastHour": 0
  }
}
```

日志统一前缀 `[queue]`：claim、lease lost、reclaim、fallback、reconcile 计数。指标至少：入队数、执行成功/失败、重试、租约回收、排队时长 P95。

### 1.8 验证方式

1. **单测**：fake Redis（内存实现 ZSET/HASH/SET NX PX/Lua）；覆盖 claim 原子性、租约过期回收、DB CAS 失败丢弃、`deferred` 到点、`run-now` 抢跑。
2. **集成**：docker redis + 真实 SQLite；两个 KS 进程指向同一 DB/数据卷，断言同一任务只执行一次（worker 调用计数）。
3. **崩溃**：任务执行中 `kill -9`，重启后租约过期 → 任务被重新投递并最终成功；`attempts` 不超过上限。
4. **迁移**：用旧版 DB 造 deferred/queued/processing 三类行，升级后全部只执行一次；老版 failed+queued 行可按开关恢复。
5. **降级**：启动时 Redis 不可达（auto→local，redis→失败）；运行中 `redis-cli shutdown` → degraded，任务继续写 DB，恢复后补投。
6. **回滚**：切 local 重启，队列不重复执行，Redis 清空不影响结果。

### 1.9 代码落点与工作量拆分

| 文件 | 改动 |
| --- | --- |
| `src/config.ts` | 新增 queue 配置解析与判定 |
| `src/store/queue/`（新增） | `types.ts` / `local-backend.ts` / `redis-backend.ts` / `worker.ts` / `reconcile.ts` |
| `src/db/schema.ts`、`client.ts` | 四个幂等列 |
| `src/store/sqlite-store.ts` | claim/complete/requeue CAS、reconcile 查询 |
| `src/store/wiki-service.ts`、`code-graph-service.ts` | enqueue 改为走 QueueBackend；`resumeDeferred` 改 CAS |
| `src/store/deferred-scheduler.ts` | redis 模式只投影不直接放行；加抖动/优先级（见 3.7） |
| `src/module.ts`、`server.ts` | 装配、健康检查、优雅停机（drain） |
| `deploy/panel-knowledge-combined/README.md` | 配置与约束说明 |

风险：ioredis 新依赖、多副本 SQLite 约束、滚动升级双入口。对应缓解：依赖锁定 `ioredis ^5`；文档写死「多副本需共享存储且 SQLite 不建议 NFS」；所有入队单入口 + DB CAS。

---

## 2. 审查问题逐项优化

### 2.1 闸门默认值与 `flushed` 语义

**证据**

- MemoryCore `resolveOffPeakPolicy` 默认 `enabled=true`；KS `getOffPeakPolicy` 同样默认开启，且只读 enabled/timezone（`MemoryKnowledge/src/config.ts:261-271`）。
- `POST /session/end` 无条件返回 `{ flushed: true }`（`MemoryCore/src/gateway/server.ts:1712-1715`）。
- `flushSession` 只等待 L1 队列排空（`MemoryCore/src/utils/pipeline-manager.ts:493-521`）；scheduler 不存在时直接 no-op 返回（`tdai-core.ts:520-525`）。
- L2/L3 在高峰期被 `PipelineWorker` 闸门跳过（`pipeline-worker.ts:436`）。

**根因**：把「L1 已落盘」误报成「整条 pipeline 已 flush」；闸门默认开启但调用方无感知。

**方案**

1. 明确契约：
   - `flushed` 只表示 L1 已 drain 且消息已持久化。
   - 新增 `pipeline: { state: "completed" | "deferred" | "disabled" | "failed", deferred_until?: string }`。
   - 高峰期仍有 L2 待办时返回 `pipeline.state="deferred"`，不再让客户端误以为全部完成。
2. 默认值：保持默认开启，但启动日志与 `/health` 明确输出 `offpeak.enabled/timezone/windows`；文档标注「默认开启」。
3. 兼容：老客户端只读 `flushed` 时行为不变；新字段为增量；OpenAPI/类型同步更新。
4. 验证：gate=on 高峰调用 session/end → `flushed=true` + `pipeline.deferred`；gate=off → `completed`；无 scheduler → `disabled` 且 `flushed=false`（不再假成功）。

### 2.2 standalone 内存队列导致积压丢失

**证据**：`BuildQueue` 纯进程内 Map（`build-queue.ts:11-24`）；`resumeDeferred` 先把行改成 `queued` 再入内存队列（`wiki-service.ts:439-450`、`code-graph-service.ts:397-410`）；重启时 `queued` 被标 failed（`sqlite-store.ts:566-585`）。

**方案**（P1，不依赖 Redis）

1. 把「DB 即队列」扩展到执行态：worker 轮询 `status=pending AND internal_status IN ('queued','deferred' 且到期)`，claim 用 CAS 改 `processing`。
2. `markInterruptedAsFailed` 排除 `queued`；重启时 queued 原样保留，worker 自动续跑。
3. 增加 `queue_attempts` 与退避（30s/2m/10m），超过 `MAX_ATTEMPTS` 才 failed；错误写 `sync_error`。
4. BuildQueue 降级为「同 key 串行 + 进程内加速」，不再承担唯一入队职责。
5. 验证：入队 10 个任务 → 执行到第 3 个时 kill -9 → 重启后剩余任务全部完成且不重复；queued 行不再变 failed。

### 2.3 MemoryCore 与 MemoryKnowledge 配置源不一致

**证据**：MemoryCore 从 yaml 读 `offPeakPolicy.peakWindows`，env 只覆盖 enabled/timezone（`gateway/config.ts:841-864`）；KS 只读 `TDAI_OFFPEAK_ENABLED/TIMEZONE`，窗口硬编码默认值（`config.ts:253-271`）。同一个 memory-hub 共用 .env，但自定义窗口只对 Core 生效。

**方案**

1. 定义唯一配置 schema（与现结构兼容）：
   ```yaml
   offPeakPolicy:
     enabled: true
     timezone: Asia/Shanghai
     peakWindows:
       weekdays: [mon, tue, wed, thu, fri]
       timeRanges: [{ start: "09:00", end: "12:00" }]
   ```
2. 两边统一优先级：`环境变量 > yaml > 默认`。新增 `TDAI_OFFPEAK_PEAK_WINDOWS`（JSON）供容器/无 yaml 场景使用；KS 同时支持 `KNOWLEDGE_OFFPEAK_*` 覆盖（可选，避免污染全局）。
3. 把两处解析收敛为一个共享模块（见 2.10），MemoryCore/KS 都调用同一个 `resolveOffPeakPolicy` 包装函数。
4. 启动时打印策略指纹（enabled/timezone/weekdays/ranges 的 hash）；提供一个只读诊断接口/脚本，比较 Core 与 KS 的指纹，不一致时告警。
5. 验证：同一份自定义窗口配置下，Core 与 KS 的 `isPeakTime` 在同一批时间点结果一致（单测矩阵）。

### 2.4 deferred 命中 busy 返回 409

**证据**：`CodeGraphService.sync` 对 `pending` 一律返回 busy（含 deferred）；wiki `ingest` 并发时按 `onBusy` 处理。前端因此需要额外判断 deferred。

**方案**

1. 语义拆分：
   - `processing` / `pending 且非 deferred` → 409 `BUSY`（真的在跑）。
   - `deferred` → 200，返回 `{status:"pending", internal_status:"deferred", deferred_until, action:"already_deferred"}`；需要改期时提供 `schedule:"now"`（已有）或 `refresh` 更新 dueAt。
2. 创建接口命中同 repo+branch 的 deferred 行 → 200 返回该行，不报冲突（幂等）。
3. Panel 路由不再把 KS 的 200 当失败；前端去掉「先看 deferred 再决定」的分支，统一按响应字段展示。
4. 验证：deferred 行连续调用 sync 两次都 200 且不重复入队；processing 行仍 409；run-now 后变 processing。

### 2.5 queued 状态重启丢任务

**证据**：同 2.2；`markInterruptedAsFailed` 只排除了 `deferred%`，没排除 `queued`；`queued` 行重启后被写成 failed，且没有重新入队逻辑。

**方案**

1. 重启恢复 SQL 改为：
   - `processing` → 尝试重新入队（或按 attempts 判 failed）。
   - `pending + queued` → 保留，worker 重新 claim。
   - `pending + deferred` → 保留，等 dueAt。
2. 对历史已误标的行提供一次性迁移（见 1.6 阶段 3）。
3. 验证：见 2.2 的 kill -9 用例；额外断言重启后 `internal_status` 不会从 queued 变 failed。

### 2.6 熔断计数未按「连续」复位

**证据**：`SkillWorkerPool` 的 `permanentResolverFailures` 只在构造时清零（`worker-pool.ts:109,127`），消费成功路径没有重置；阈值判断用累计值（`:385-410`）。

**方案**

1. 在「成功消费/成功 acquire」后 `permanentResolverFailures = 0`，并记录 `lastSuccessAt`。
2. 状态机拆分：`closed / half-open / open`；open 后冷却 `cooldownMs` 再 half-open 试一次，成功即 closed，失败重新计数。
3. 指标：`breakerState`、`consecutivePermanentFailures`、`lastPermanentError`；日志带状态迁移。
4. 验证：失败 2 次 → 成功 1 次 → 再失败 2 次，不触发熔断（阈值 3）；连续失败 3 次才触发；half-open 成功后恢复。

### 2.7 闲时集中放行缺抖动与优先级

**证据**：`DeferredScheduler` 每个 tick 调 `resumeDeferred`，一次最多放行 100 条（store 的 limit），没有抖动/优先级；所有任务在窗口起点同时入队（`deferred-scheduler.ts:115-152`）。

**方案**

1. **抖动**：自动任务 dueAt = 窗口起点 + `hash(jobKey) % KNOWLEDGE_QUEUE_JITTER_MS`；手动「立即执行」不抖动、优先级 high。
2. **优先级**：三档 high（用户手动）/ normal（用户创建）/ low（auto-sync、历史回填）。Redis 用三个 ZSET（见 1.3）；local 模式用三个 FIFO。
3. **并发闸门**：放行不等于同时执行。worker 并发受 `KNOWLEDGE_QUEUE_CONCURRENCY` 与 LLM 全局并发双重限制；到点任务按优先级 claim，拿不到并发配额就留在队列。
4. **公平性**：同一 service/team 连续任务数设上限（例如 5），避免单租户占满。
5. 验证：100 个任务同一窗口到点 → 执行时间呈抖动分布、high 先于 low、无一次性 100 并发；P95 排队时长有监控。

### 2.8 offpeak 边界（跨午夜工作日、非法时区、空数组）

**证据**

- `isPeakTime` 只看当前日 weekday（`offpeak-policy.ts:122-129`）。`mon 22:00-02:00` 在周二 01:00 应命中，但 `tue` 不在 weekdays → 漏判。
- 非法时区静默回退 UTC（`:93-103`），配置错误无告警。
- `resolveOffPeakPolicy` 对空 `timeRanges` 回填默认窗口（`:168-186`），无法用 `[]` 表达「没有高峰」。

**方案**

1. 跨午夜：`start > end` 时，若当前时间 `< end`，用「前一天」的 weekday 判断；单测覆盖周一到周二、周五到周六、周日跨周。
2. 时区：启动时用 `Intl.DateTimeFormat` 校验 IANA 名称；非法值 → fail-fast（推荐）或 `TDAI_OFFPEAK_INVALID_TZ=utc|fail` 显式选择，禁止静默。运行时每次 `getLocalTime` 不再吞异常。
3. 空数组语义写死并测试：
   - `weekdays: []` 或 `timeRanges: []` → **无高峰**（闸门等于关闭），不再回填默认。
   - 需要「未知字段走默认」时用 `undefined`，区分 `[]` 与缺省。
4. 补充 DST 边界用例（`America/New_York` 春令时跳变）。
5. 验证：表驱动单测 + 启动配置校验测试；非法时区启动失败信息包含原值。

### 2.9 前端 deferred 刷新闪空列表与 auto-sync 假成功

**9a 闪空**

证据：`fetchSources` 每次请求前无条件 `setSources([])`（`useCodeSources.ts:182-207`），包括 deferred_until 到点的单次刷新、同步后的刷新、8 秒轮询；请求失败也清空。于是排队项刷新时列表瞬间空白。

方案：

1. 只有「切 team / 切 scope」才清空；同 scope 刷新保留旧数据，用 `refreshing` 状态显示局部 loading。
2. 失败不清空，保留上次成功数据 + 错误提示；空数组也要用请求序号确认是最新响应才落地。
3. deferred 到点刷新改为「静默 patch 单条」：先 `get(cgId)`，成功则替换该条，失败保留 deferred 展示并顺延重试。
4. 验证：模拟慢请求/失败/空列表，列表不闪空；deferred 到点只更新目标行。

**9b auto-sync 假成功**

证据：高峰期 `scan()` 直接 return（`auto-sync-scheduler.ts:228-237`），手动触发仍记「triggered」；`syncCodeGraph` 把「入队成功」当成功（`:335-355`），deferred/跳过/失败没有对外结果；`inFlight` 只用于去重。

方案：

1. 引入 `SyncOutcome = queued | skipped_peak | skipped_busy | skipped_missing | failed | succeeded`，每个 target 记录 `lastOutcome/lastAttemptAt/lastError` 并持久化（DB 小表或现有 settings）。
2. 手动触发 API 返回 `{accepted, deferredUntil, candidates}`；高峰期明确返回 `skipped_peak`，不再假装成功。
3. UI 展示上次扫描结果分布（成功/排队/跳过/失败），deferred 不算成功。
4. `sync` 返回 `ok + deferred` 时记 `queued`，等终态回调/状态轮询再更新为 `succeeded/failed`。
5. 验证：高峰手动触发 → UI 显示「已排队至 18:00」；deferred 期间不显示成功；失败可见。

### 2.10 两份 offpeak-policy 重复

**证据**：`MemoryCore/src/utils/offpeak-policy.ts` 与 `MemoryKnowledge/src/utils/offpeak-policy.ts` 内容一致（diff 为空），测试也各一份；任何边界修复都要改两处，易漂移。

**方案**

1. 抽到共享包：`packages/offpeak-policy`（纯 TS、零依赖），MemoryCore / MemoryKnowledge 通过 workspace 依赖或 tsconfig path 引用；测试只保留一份。
2. 若短期不想动构建：CI 增加 `diff -q` 检查 + 生成脚本（`pnpm sync:offpeak-policy`），任何一侧改动不同步即失败；作为过渡。
3. 版本化：包内导出 `OFFPEAK_POLICY_VERSION`，启动日志打印；Core/KS 指纹不一致时告警（配合 2.3）。
4. 验证：删掉 KS 副本后 typecheck/test 通过；CI 漂移检查生效；边界用例（2.8）只在共享包维护一份。

---

## 3. 分阶段实施路线

### P0：语义收敛（不引入 Redis，1 周内可完成）

- 2.4 deferred 不再 409；2.5 queued 重启不丢；2.1 flushed 契约；2.6 熔断复位；2.8 边界修复；2.10 共享包/漂移检查；2.9a 前端闪空；2.9b auto-sync outcome。
- 验收：现有 3 个包的 typecheck + 单测全绿；新增用例覆盖 kill -9、跨午夜、空数组、熔断交替、deferred 200、前端慢请求。
- 风险：API 契约变化需同步 Panel 与 OpenAPI。

### P1：standalone 持久执行队列

- 2.2：DB-as-queue worker + CAS + attempts/backoff；queued 可恢复；健康检查暴露 queued/processing。
- 验收：kill -9 恢复用例；任务不重复；失败重试上限生效。
- 依赖：P0 的 CAS/queued 语义。

### P2：Redis 后端（灰度，默认关闭）

- 1.1–1.9：配置判定、schema、Redis backend、reconcile、lease、降级、健康检查；`KNOWLEDGE_QUEUE_BACKEND=redis` 仅在测试环境开启。
- 验收：1.8 全部用例；双实例同任务只执行一次；Redis 清空可重建；回滚演练通过。

### P3：team/server 默认启用 + 放行治理

- 默认 `auto` 在 service 模式启用 Redis；2.7 抖动/优先级/并发/公平性上线；监控面板。
- 验收：峰值窗口 100 任务不雪崩；high 优先；P95 排队时长可观测；降级演练通过。

### P4：清理与文档

- 删除临时兼容分支/旧恢复逻辑；更新 memory-hub README（配置、迁移、回滚、SQLite 多副本限制）；补运维 runbook（Redis 故障、租约堆积、任务卡 processing）。

---

## 4. 总体验收清单

| 项 | 验收标准 |
| --- | --- |
| 不丢 | 任意时刻 kill -9 / Redis 重启，任务最终执行一次（at-least-once + DB CAS 去重） |
| 不双跑 | 两实例并发 claim 同一 job，只有一个成功进入 processing |
| 可回滚 | `local` 重启后功能恢复，Redis 清空不影响 DB |
| 可观测 | `/health` 与日志能定位 deferred/queued/processing/租约回收 |
| 配置一致 | Core 与 KS 对同一份 offpeak 配置判定一致，指纹一致 |
| 边界正确 | 跨午夜、非法时区、空数组、DST 均有测试 |
| 前端不闪 | 刷新/失败/deferred 到点列表不出现空白闪烁 |
| 结果真实 | 排队/跳过/失败不再显示为成功 |

---

## 5. 待确认

1. team/server 的多 KS 副本是否会共享 `KNOWLEDGE_DATA_DIR` 与 SQLite？若不共享，Redis 化只做「重启恢复」，不做跨实例分发。
2. `flushed` 契约变更是否允许新增字段并保留旧字段语义（推荐），还是要求严格保持后端响应不变。
3. offpeak 空数组语义采用「无高峰」还是「非法配置直接失败」。
4. 共享包采用 workspace 还是先 CI diff 过渡。
