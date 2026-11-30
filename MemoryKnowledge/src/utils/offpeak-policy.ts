/**
 * OffPeakPolicy — 闲时执行时段闸门
 *
 * 用途：把「自动整理记忆」类后台任务推迟到 LLM 供应商的闲时时段执行。
 * 当前内置 DeepSeek 峰谷定价对应的高峰窗口（北京时间工作日 09:00-12:00 /
 * 14:00-18:00），其余时间（含周末与法定节假日以外的所有非高峰时段）视为闲时。
 *
 * 设计要点：
 * - 纯函数、无状态、无 I/O，便于单测和在各服务间复用。
 * - 时段语义与 MemoryProxy/src/pricing.ts 的 weekdays + timeRanges 保持一致；
 *   但这里定义的是「高峰窗口」，isOffPeak 对其取反。
 * - 不硬编码“北京时间必须不可配置”的限制：timezone 可配，默认 Asia/Shanghai。
 * - 跨午夜窗口（start > end）按“跨日区间”处理。
 *
 * 用法：
 *   const policy = resolveOffPeakPolicy(config.offPeakPolicy);
 *   if (!isOffPeak(policy)) { ...延迟到闲时... }
 *   const waitMs = msUntilOffPeak(policy);
 */

/** 一周中的某几天，使用三字母小写缩写（与 pricing.ts 一致）。 */
export type OffPeakWeekday = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";

/** 一天内的时间区间，HH:mm（24 小时制）。start === end 视为无效区间。 */
export interface OffPeakTimeRange {
  start: string;
  end: string;
}

/** 闲时闸门配置（yaml: offPeakPolicy.*，env: TDAI_OFFPEAK_*）。 */
export interface OffPeakPolicyConfig {
  /** 是否启用闸门。默认 true。关闭后 isOffPeak 永远返回 true。 */
  enabled: boolean;
  /** 判定所使用的时区。默认 Asia/Shanghai。 */
  timezone: string;
  /** 高峰窗口（命中即「非闲时」）。默认工作日 09:00-12:00 / 14:00-18:00。 */
  peakWindows: {
    weekdays: OffPeakWeekday[];
    timeRanges: OffPeakTimeRange[];
  };
}

/** 默认高峰窗口：DeepSeek 峰谷定价中的工作日高峰时段。 */
export const DEFAULT_PEAK_WINDOWS: OffPeakPolicyConfig["peakWindows"] = {
  weekdays: ["mon", "tue", "wed", "thu", "fri"],
  timeRanges: [
    { start: "09:00", end: "12:00" },
    { start: "14:00", end: "18:00" },
  ],
};

export const DEFAULT_OFFPEAK_POLICY: OffPeakPolicyConfig = {
  enabled: true,
  timezone: "Asia/Shanghai",
  peakWindows: DEFAULT_PEAK_WINDOWS,
};

const WEEKDAY_BY_SHORT_NAME: Record<string, OffPeakWeekday> = {
  Sun: "sun",
  Mon: "mon",
  Tue: "tue",
  Wed: "wed",
  Thu: "thu",
  Fri: "fri",
  Sat: "sat",
};

const ALL_WEEKDAYS: OffPeakWeekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** 解析 HH:mm → 当日分钟数；非法格式返回 null。 */
function parseTime(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

interface LocalTime {
  weekday: OffPeakWeekday;
  minuteOfDay: number;
}

/** 取指定时区下的星期与当日分钟数。 */
function getLocalTime(date: Date, timezone: string): LocalTime {
  let parts: Intl.DateTimeFormatPart[];
  try {
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    parts = format.formatToParts(date);
  } catch {
    // 非法时区回退到 UTC，保证闸门不会因为配置错误而整体失效。
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    parts = format.formatToParts(date);
  }
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    weekday: WEEKDAY_BY_SHORT_NAME[values.weekday] ?? "sun",
    minuteOfDay: Number(values.hour ?? 0) * 60 + Number(values.minute ?? 0),
  };
}

/** 判断某个时刻是否落在一个高峰区间内。 */
function inRange(minuteOfDay: number, range: OffPeakTimeRange): boolean {
  const start = parseTime(range.start);
  const end = parseTime(range.end);
  if (start === null || end === null || start === end) return false;
  return start < end
    ? minuteOfDay >= start && minuteOfDay < end
    : minuteOfDay >= start || minuteOfDay < end; // 跨午夜
}

/** 当前时刻是否命中高峰窗口。 */
export function isPeakTime(policy: OffPeakPolicyConfig, date: Date = new Date()): boolean {
  if (!policy.enabled) return false;
  const local = getLocalTime(date, policy.timezone);
  const { weekdays, timeRanges } = policy.peakWindows;
  if (!weekdays.length || !timeRanges.length) return false;
  if (!weekdays.includes(local.weekday)) return false;
  return timeRanges.some((range) => inRange(local.minuteOfDay, range));
}

/** 当前时刻是否处于闲时（可执行整理任务）。闸门关闭时永远为 true。 */
export function isOffPeak(policy: OffPeakPolicyConfig, date: Date = new Date()): boolean {
  return !isPeakTime(policy, date);
}

/**
 * 距离下一个闲时起点还有多少毫秒。
 * - 当前已是闲时 → 返回 0
 * - 闸门关闭 → 返回 0
 * - 高峰窗口内 → 返回到最近一个高峰结束点的毫秒数（按分钟精度）
 */
export function msUntilOffPeak(policy: OffPeakPolicyConfig, date: Date = new Date()): number {
  if (!isPeakTime(policy, date)) return 0;

  // 以分钟为单位向后搜索最近的高峰结束点。高峰窗口最长通常数小时，
  // 这里限制最多向前扫 7 天（覆盖跨周末场景），避免死循环。
  const probe = new Date(date);
  probe.setSeconds(0, 0);
  for (let i = 0; i < 7 * 24 * 60; i++) {
    probe.setMinutes(probe.getMinutes() + 1);
    if (!isPeakTime(policy, probe)) {
      return Math.max(0, probe.getTime() - date.getTime());
    }
  }
  // 兜底：一周都命中高峰（异常配置）时，延迟 1 小时后重试。
  return 60 * 60 * 1000;
}

/**
 * resolveOffPeakPolicy 的宽松输入：
 *   - 字段可省略（用默认值）；
 *   - weekdays / timeRanges 接受更宽的 string 形态，便于从 yaml/env 透传后再校验；
 *   - 显式空数组表示「没有高峰窗口」，与字段缺省（用默认值）区分。
 */
export interface OffPeakPolicyInput {
  enabled?: boolean;
  timezone?: string;
  peakWindows?: {
    weekdays?: readonly string[];
    timeRanges?: ReadonlyArray<{ start?: string; end?: string }>;
  } | null;
}

/** 对原始配置做规范化与校验，返回可直接使用的策略对象。 */
export function resolveOffPeakPolicy(raw?: OffPeakPolicyInput | null): OffPeakPolicyConfig {
  if (!raw) return { ...DEFAULT_OFFPEAK_POLICY };

  const timezone = typeof raw.timezone === "string" && raw.timezone.trim()
    ? raw.timezone.trim()
    : DEFAULT_OFFPEAK_POLICY.timezone;

  // 区分「未配置」与「显式配置为空数组」：
  //   - 字段缺失（undefined）→ 用默认窗口；
  //   - 显式 [] → 语义是「没有高峰窗口」，不是回退默认值。
  // 这条语义让部署方可以用空数组彻底关闭峰谷判断（例如本地推理无峰谷定价）。
  const rawWindows = raw.peakWindows;
  const weekdays = Array.isArray(rawWindows?.weekdays)
    ? rawWindows.weekdays.filter((d): d is OffPeakWeekday => ALL_WEEKDAYS.includes(d as OffPeakWeekday))
    : [...DEFAULT_PEAK_WINDOWS.weekdays];

  const timeRanges = Array.isArray(rawWindows?.timeRanges)
    ? rawWindows.timeRanges.flatMap((r): OffPeakTimeRange[] =>
        r && typeof r.start === "string" && typeof r.end === "string" &&
        parseTime(r.start) !== null && parseTime(r.end) !== null
          ? [{ start: r.start, end: r.end }]
          : [],
      )
    : DEFAULT_PEAK_WINDOWS.timeRanges.map((r) => ({ ...r }));

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_OFFPEAK_POLICY.enabled,
    timezone,
    peakWindows: { weekdays, timeRanges },
  };
}

/** 生成人类可读的窗口摘要，用于启动日志。 */
export function describeOffPeakPolicy(policy: OffPeakPolicyConfig): string {
  if (!policy.enabled) return "disabled";
  const windows = policy.peakWindows.timeRanges
    .map((r) => `${r.start}-${r.end}`)
    .join(",");
  return `${policy.timezone} peak=[${policy.peakWindows.weekdays.join("/")}] ${windows}`;
}
