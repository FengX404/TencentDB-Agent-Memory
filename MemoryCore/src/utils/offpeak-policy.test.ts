import { describe, expect, it } from "vitest";
import {
  DEFAULT_OFFPEAK_POLICY,
  describeOffPeakPolicy,
  isOffPeak,
  isPeakTime,
  msUntilOffPeak,
  resolveOffPeakPolicy,
  type OffPeakPolicyConfig,
} from "./offpeak-policy.js";

/** 构造北京时间 Date（+08:00）。 */
function bj(isoLocal: string): Date {
  return new Date(`${isoLocal}+08:00`);
}

describe("offpeak-policy", () => {
  const policy = resolveOffPeakPolicy();

  it("默认配置为 DeepSeek 峰谷时段，且默认启用", () => {
    expect(policy.enabled).toBe(true);
    expect(policy.timezone).toBe("Asia/Shanghai");
    expect(policy.peakWindows.weekdays).toEqual(["mon", "tue", "wed", "thu", "fri"]);
    expect(policy.peakWindows.timeRanges).toEqual([
      { start: "09:00", end: "12:00" },
      { start: "14:00", end: "18:00" },
    ]);
  });

  it("工作日高峰窗口内返回非闲时", () => {
    // 2026-11-25 是周三
    expect(isPeakTime(policy, bj("2026-11-25T09:00:00"))).toBe(true);
    expect(isPeakTime(policy, bj("2026-11-25T11:59:59"))).toBe(true);
    expect(isPeakTime(policy, bj("2026-11-25T14:00:00"))).toBe(true);
    expect(isPeakTime(policy, bj("2026-11-25T17:59:59"))).toBe(true);
    expect(isOffPeak(policy, bj("2026-11-25T10:30:00"))).toBe(false);
  });

  it("窗口边界之外与午休时段返回闲时", () => {
    expect(isOffPeak(policy, bj("2026-11-25T08:59:59"))).toBe(true);
    expect(isOffPeak(policy, bj("2026-11-25T12:00:00"))).toBe(true); // 午休是闲时
    expect(isOffPeak(policy, bj("2026-11-25T13:59:59"))).toBe(true);
    expect(isOffPeak(policy, bj("2026-11-25T18:00:00"))).toBe(true);
    expect(isOffPeak(policy, bj("2026-11-26T02:00:00"))).toBe(true);
  });

  it("周末全天为闲时", () => {
    // 2026-11-28 是周六
    expect(isOffPeak(policy, bj("2026-11-28T10:30:00"))).toBe(true);
    expect(isOffPeak(policy, bj("2026-11-28T15:00:00"))).toBe(true);
    // 2026-11-29 是周日
    expect(isOffPeak(policy, bj("2026-11-29T10:30:00"))).toBe(true);
  });

  it("msUntilOffPeak 返回到最近闲时起点的毫秒数", () => {
    expect(msUntilOffPeak(policy, bj("2026-11-25T10:30:00"))).toBe(90 * 60 * 1000);
    expect(msUntilOffPeak(policy, bj("2026-11-25T15:00:00"))).toBe(3 * 60 * 60 * 1000);
    expect(msUntilOffPeak(policy, bj("2026-11-25T20:00:00"))).toBe(0);
  });

  it("闸门关闭时任何时刻都是闲时", () => {
    const disabled = resolveOffPeakPolicy({ enabled: false });
    expect(isOffPeak(disabled, bj("2026-11-25T10:30:00"))).toBe(true);
    expect(msUntilOffPeak(disabled, bj("2026-11-25T10:30:00"))).toBe(0);
    expect(describeOffPeakPolicy(disabled)).toBe("disabled");
  });

  it("支持自定义时段与跨午夜窗口", () => {
    const custom: OffPeakPolicyConfig = {
      enabled: true,
      timezone: "Asia/Shanghai",
      peakWindows: {
        weekdays: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
        timeRanges: [{ start: "22:00", end: "02:00" }],
      },
    };
    expect(isOffPeak(custom, bj("2026-11-25T23:00:00"))).toBe(false);
    expect(isOffPeak(custom, bj("2026-11-26T01:00:00"))).toBe(false);
    expect(isOffPeak(custom, bj("2026-11-26T03:00:00"))).toBe(true);
  });

  it("非法配置被规范化为默认值", () => {
    const normalized = resolveOffPeakPolicy({
      enabled: undefined as any,
      timezone: "",
      peakWindows: {
        weekdays: ["mon", "invalid" as any],
        timeRanges: [{ start: "bad", end: "09:00" }, { start: "14:00", end: "18:00" }],
      },
    });
    expect(normalized.enabled).toBe(DEFAULT_OFFPEAK_POLICY.enabled);
    expect(normalized.timezone).toBe("Asia/Shanghai");
    expect(normalized.peakWindows.weekdays).toEqual(["mon"]);
    expect(normalized.peakWindows.timeRanges).toEqual([{ start: "14:00", end: "18:00" }]);
  });

  it("显式空数组表示没有高峰窗口，不回退默认值", () => {
    const noWeekdays = resolveOffPeakPolicy({
      peakWindows: { weekdays: [], timeRanges: [{ start: "09:00", end: "18:00" }] },
    });
    expect(isPeakTime(noWeekdays, bj("2026-11-25T10:00:00"))).toBe(false);

    const noRanges = resolveOffPeakPolicy({
      peakWindows: { weekdays: ["mon", "tue", "wed", "thu", "fri"], timeRanges: [] },
    });
    expect(isPeakTime(noRanges, bj("2026-11-25T10:00:00"))).toBe(false);

    const empty = resolveOffPeakPolicy({ peakWindows: { weekdays: [], timeRanges: [] } });
    expect(empty.peakWindows).toEqual({ weekdays: [], timeRanges: [] });
    expect(isOffPeak(empty, bj("2026-11-25T10:00:00"))).toBe(true);
    expect(msUntilOffPeak(empty, bj("2026-11-25T10:00:00"))).toBe(0);
  });

  it("describeOffPeakPolicy 输出可读摘要", () => {
    expect(describeOffPeakPolicy(policy)).toContain("Asia/Shanghai");
    expect(describeOffPeakPolicy(policy)).toContain("09:00-12:00,14:00-18:00");
  });
});
