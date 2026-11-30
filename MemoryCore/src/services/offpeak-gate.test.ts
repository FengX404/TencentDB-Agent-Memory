import { describe, expect, it } from "vitest";
import { TimerScanner } from "./timer-scanner.js";
import { PipelineWorker } from "./pipeline-worker.js";
import type { OffPeakPolicyConfig } from "../utils/offpeak-policy.js";

/** 构造一个「永远处于高峰」的策略，使闸门行为确定可测。 */
const alwaysPeak: OffPeakPolicyConfig = {
  enabled: true,
  timezone: "Asia/Shanghai",
  peakWindows: {
    weekdays: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
    timeRanges: [{ start: "00:00", end: "23:59" }],
  },
};

const quietLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

describe("off-peak gate", () => {
  it("TimerScanner 在高峰期不 claim timer，metrics 记录跳过次数", async () => {
    let claimed = 0;
    const backend: any = {
      timerShardCount: 1,
      claimExpiredFromShard: async () => [],
      enqueueTask: async () => { claimed++; },
    };
    const scanner = new TimerScanner(backend, { scanIntervalMs: 20, offPeakPolicy: alwaysPeak }, quietLogger);
    await scanner.start();
    await new Promise((r) => setTimeout(r, 100));
    const metrics = scanner.getMetrics();
    await scanner.stop();

    expect(metrics.offPeakSkippedScans).toBeGreaterThan(0);
    expect(metrics.tasksEnqueued).toBe(0);
    expect(claimed).toBe(0);
  });

  it("TimerScanner 显式传 null 时闸门关闭，timer 正常 claim", async () => {
    let claimed = 0;
    const backend: any = {
      timerShardCount: 1,
      claimExpiredFromShard: async () => [{ member: "i\x00s:l1", score: Date.now() - 1000 }],
      enqueueTask: async () => { claimed++; },
    };
    const scanner = new TimerScanner(backend, { scanIntervalMs: 20, offPeakPolicy: null }, quietLogger);
    await scanner.start();
    await new Promise((r) => setTimeout(r, 100));
    const metrics = scanner.getMetrics();
    await scanner.stop();

    expect(metrics.offPeakSkippedScans).toBe(0);
    expect(claimed).toBeGreaterThan(0);
  });

  it("PipelineWorker 在高峰期不拉取任务、不执行", async () => {
    let executed = 0;
    const executor: any = {
      executeL1: async () => { executed++; },
      executeL2: async () => {},
      executeL3: async () => {},
    };
    const backend: any = {
      consumeTask: async () => ({ id: "t1", type: "L1", instanceId: "i", sessionId: "s", createdAt: Date.now() }),
      refreshTaskClaim: async () => true,
      acquireLock: async () => true,
      releaseLock: async () => {},
      ackTask: async () => {},
      claimStaleTasks: async () => [],
    };
    const worker = new PipelineWorker(
      backend, executor,
      { concurrency: 1, pollIntervalMs: 20, offPeakPolicy: alwaysPeak },
      quietLogger,
    );
    await worker.start();
    await new Promise((r) => setTimeout(r, 100));
    const metrics = worker.getMetrics();
    await worker.stop();

    expect(metrics.offPeakSkippedPolls).toBeGreaterThan(0);
    expect(metrics.tasksConsumed).toBe(0);
    expect(executed).toBe(0);
  });

  it("PipelineWorker 显式传 null 时闸门关闭，任务正常执行", async () => {
    let executed = 0;
    const executor: any = {
      executeL1: async () => { executed++; },
      executeL2: async () => {},
      executeL3: async () => {},
    };
    const backend: any = {
      consumeTask: async () => ({ id: "t2", type: "L1", instanceId: "i", sessionId: "s", createdAt: Date.now() }),
      refreshTaskClaim: async () => true,
      acquireLock: async () => true,
      releaseLock: async () => {},
      ackTask: async () => {},
      claimStaleTasks: async () => [],
    };
    const worker = new PipelineWorker(
      backend, executor,
      { concurrency: 1, pollIntervalMs: 20, offPeakPolicy: null },
      quietLogger,
    );
    await worker.start();
    await new Promise((r) => setTimeout(r, 100));
    await worker.stop();

    expect(executed).toBeGreaterThan(0);
  });
});
