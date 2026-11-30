/**
 * DeferredScheduler — 闲时放行排队中的 wiki / 后台整理任务。
 *
 * 模型：DB 即队列。
 *   - 高峰期 ingest 只把 wiki 行写成 status='pending' + internal_status='deferred'
 *     （见 WikiService.ingest），不进入 BuildQueue，重启不丢。
 *   - 本调度器在闲时窗口内调用 WikiService.resumeDeferred()，把 deferred 行
 *     重新放入 BuildQueue（internal_status 置 'queued' 防重复入队）。
 *
 * 计时策略：
 *   - 闲时 / 闸门关闭：每 tickMs（默认 30s）检查一次，及时发现新排队任务；
 *   - 高峰期：直接睡到最近的闲时起点（上限 10 分钟），避免空转。
 *
 * 与 MemoryCore 共用 TDAI_OFFPEAK_* 配置，策略对象由 config.getOffPeakPolicy() 提供。
 */

import type { WikiService } from "./wiki-service.js";
import {
  describeOffPeakPolicy,
  isOffPeak,
  msUntilOffPeak,
  type OffPeakPolicyConfig,
} from "../utils/offpeak-policy.js";

interface Logger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface DeferredSchedulerOptions {
  wikiService: WikiService;
  /** 可选的 code-graph 服务：同一窗口内一并放行。（手动触发同样默认排队） */
  codeGraphService?: DeferredTargetService;
  policy: OffPeakPolicyConfig;
  /** 闲时下的检查周期，默认 30s。 */
  tickMs?: number;
  logger?: Logger;
}

/** 可被闲时放行的目标服务（WikiService / CodeGraphService 都满足）。 */
export interface DeferredTargetService {
  resumeDeferred(now?: Date): number;
  countDeferred(): number;
}

export interface DeferredSchedulerStatus {
  running: boolean;
  policy: string;
  /** 当前排队等闲时的 wiki 数。 */
  deferredCount: number;
  /** 当前排队等闲时的 code-graph 数。 */
  codeGraphDeferredCount: number;
  /** 下一次检查时间（ISO）。 */
  nextCheckAt: string | null;
}

/** 高峰期最长睡眠：策略/时区异常时也能周期性自愈。 */
const MAX_PEAK_SLEEP_MS = 10 * 60 * 1000;

export class DeferredScheduler {
  private readonly wikiService: WikiService;
  private readonly codeGraphService?: DeferredTargetService;
  private readonly policy: OffPeakPolicyConfig;
  private readonly tickMs: number;
  private readonly logger?: Logger;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private nextCheckAtMs: number | null = null;

  constructor(opts: DeferredSchedulerOptions) {
    this.wikiService = opts.wikiService;
    this.codeGraphService = opts.codeGraphService;
    this.policy = opts.policy;
    this.tickMs = Math.max(1_000, opts.tickMs ?? 30_000);
    this.logger = opts.logger;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.logger?.info?.(`[deferred-scheduler] started (${describeOffPeakPolicy(this.policy)})`);
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextCheckAtMs = null;
  }

  /** 立即检查一次（管理/测试用）。不影响周期。 */
  triggerNow(): number {
    if (this.stopped) return 0;
    return this.resumeAll();
  }

  getStatus(): DeferredSchedulerStatus {
    return {
      running: !this.stopped,
      policy: describeOffPeakPolicy(this.policy),
      deferredCount: this.stopped ? 0 : this.safeCount(() => this.wikiService.countDeferred()),
      codeGraphDeferredCount: this.stopped
        ? 0
        : this.safeCount(() => this.codeGraphService?.countDeferred() ?? 0),
      nextCheckAt: this.nextCheckAtMs === null ? null : new Date(this.nextCheckAtMs).toISOString(),
    };
  }

  // ───────────────────────── internals ─────────────────────────

  private tick(): void {
    if (this.stopped) return;

    try {
      const resumed = this.resumeAll();
      if (resumed > 0) {
        this.logger?.info?.(`[deferred-scheduler] released ${resumed} deferred build(s)`);
      }
    } catch (err) {
      this.logger?.warn?.(
        `[deferred-scheduler] resume failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.scheduleNext();
  }

  /** 依次放行 wiki 与 code-graph；单个目标失败不影响另一个。 */
  private resumeAll(): number {
    let resumed = 0;
    try {
      resumed += this.wikiService.resumeDeferred();
    } catch (err) {
      this.logger?.warn?.(
        `[deferred-scheduler] wiki resume failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (this.codeGraphService) {
      try {
        resumed += this.codeGraphService.resumeDeferred();
      } catch (err) {
        this.logger?.warn?.(
          `[deferred-scheduler] code-graph resume failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return resumed;
  }

  private scheduleNext(): void {
    if (this.stopped) return;

    const now = new Date();
    const inPeak = this.policy.enabled && !isOffPeak(this.policy, now);
    const delayMs = inPeak
      ? Math.min(msUntilOffPeak(this.policy, now) + 1_000, MAX_PEAK_SLEEP_MS)
      : this.tickMs;

    this.nextCheckAtMs = Date.now() + delayMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick();
    }, delayMs);
    // 调度器不应阻止进程退出。
    this.timer.unref?.();
  }

  private safeCount(fn: () => number): number {
    try {
      return fn();
    } catch {
      return 0;
    }
  }
}
