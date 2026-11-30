import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeferredScheduler } from "./deferred-scheduler.js";
import type { WikiService } from "./wiki-service.js";
import { resolveOffPeakPolicy } from "../utils/offpeak-policy.js";

const policy = resolveOffPeakPolicy();

function stubWikiService(resumed = 0): WikiService {
  return {
    resumeDeferred: vi.fn(() => resumed),
    countDeferred: vi.fn(() => 0),
  } as unknown as WikiService;
}

describe("deferred-scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("start 立即检查一次，stop 后不再轮询", () => {
    vi.setSystemTime(new Date("2026-11-30T10:00:00+08:00")); // 周一高峰
    const ws = stubWikiService(2);
    const scheduler = new DeferredScheduler({ wikiService: ws, policy, tickMs: 5_000 });

    scheduler.start();
    expect(ws.resumeDeferred).toHaveBeenCalledTimes(1);

    scheduler.stop();
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(ws.resumeDeferred).toHaveBeenCalledTimes(1);
  });

  it("闲时按 tickMs 周期轮询", () => {
    vi.setSystemTime(new Date("2026-11-30T12:30:00+08:00")); // 午休闲时
    const ws = stubWikiService(1);
    const scheduler = new DeferredScheduler({ wikiService: ws, policy, tickMs: 5_000 });

    scheduler.start();
    expect(ws.resumeDeferred).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(15_000);
    expect(ws.resumeDeferred).toHaveBeenCalledTimes(4);

    scheduler.stop();
  });

  it("getStatus 暴露策略与待放行数量", () => {
    vi.setSystemTime(new Date("2026-11-30T12:30:00+08:00"));
    const ws = stubWikiService(0);
    (ws.countDeferred as unknown as ReturnType<typeof vi.fn>).mockReturnValue(3);
    const scheduler = new DeferredScheduler({ wikiService: ws, policy, tickMs: 5_000 });

    scheduler.start();
    const status = scheduler.getStatus();
    expect(status.running).toBe(true);
    expect(status.policy).toContain("Asia/Shanghai");
    expect(status.deferredCount).toBe(3);
    expect(status.nextCheckAt).not.toBeNull();

    scheduler.stop();
    expect(scheduler.getStatus().running).toBe(false);
  });
});
