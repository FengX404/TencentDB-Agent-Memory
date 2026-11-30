import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WikiService } from "./wiki-service.js";
import type { IKnowledgeStore, WikiRow } from "./types.js";
import { resolveOffPeakPolicy } from "../utils/offpeak-policy.js";

function makeRow(overrides: Partial<WikiRow> = {}): WikiRow {
  return {
    wiki_id: "wiki-test",
    service_id: "svc-1",
    team_id: "team-1",
    name: "test wiki",
    source_type: null,
    source_url: null,
    owner_user_id: null,
    user_id: null,
    agent_id: null,
    task_id: null,
    visibility: "team",
    status: "draft",
    internal_status: null,
    deferred_until: null,
    queue_attempts: 0,
    sync_error: null,
    page_count: null,
    service_url: null,
    summary: null,
    version: 0,
    last_sync_at: null,
    created_at: "2026-11-30T00:00:00.000Z",
    updated_at: "2026-11-30T00:00:00.000Z",
    deleted_at: null,
    ...overrides,
  };
}

/** 只实现 ingest/resumeDeferred 路径用到的方法。 */
function fakeStore(row: WikiRow): IKnowledgeStore {
  return {
    getWiki: () => row,
    getWikiById: () => row,
    updateWikiStatus: (_sid: string, _id: string, patch: Partial<WikiRow>) => {
      Object.assign(row, patch);
    },
    appendWikiAudit: () => {},
    listDeferredWikis: () =>
      row.status === "pending" && row.internal_status === "deferred" ? [row] : [],
  } as unknown as IKnowledgeStore;
}

describe("WikiService off-peak deferral", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("高峰期 ingest 只排队不执行，闲时 resumeDeferred 才进队列", async () => {
    vi.setSystemTime(new Date("2026-11-30T10:00:00+08:00")); // 周一高峰
    const row = makeRow();
    const worker = vi.fn(async () => ({ pageCount: 1 }));
    const service = new WikiService({
      store: fakeStore(row),
      dataRoot: "/tmp/knowledge-test",
      worker,
      offPeakPolicy: resolveOffPeakPolicy(),
      defaultSchedule: "offpeak",
    });

    const result = service.ingest("svc-1", "team-1", "wiki-test");
    expect(result.kind).toBe("ok");
    expect(row.internal_status).toBe("deferred");
    expect(row.deferred_until).not.toBeNull();
    expect(worker).not.toHaveBeenCalled();

    // 高峰期主动 resume 也不会放行
    expect(service.resumeDeferred()).toBe(0);
    expect(row.internal_status).toBe("deferred");

    // 进入闲时窗口后放行
    vi.setSystemTime(new Date("2026-11-30T12:30:00+08:00"));
    expect(service.resumeDeferred()).toBe(1);
    expect(row.internal_status).not.toBe("deferred");

    await vi.advanceTimersByTimeAsync(0);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("ready");
  });

  it("schedule:'now' 在高峰期也立即执行", async () => {
    vi.setSystemTime(new Date("2026-11-30T10:00:00+08:00"));
    const row = makeRow();
    const worker = vi.fn(async () => ({ pageCount: 2 }));
    const service = new WikiService({
      store: fakeStore(row),
      dataRoot: "/tmp/knowledge-test",
      worker,
      offPeakPolicy: resolveOffPeakPolicy(),
      defaultSchedule: "offpeak",
    });

    service.ingest("svc-1", "team-1", "wiki-test", undefined, { schedule: "now" });
    expect(row.internal_status).not.toBe("deferred");

    await vi.advanceTimersByTimeAsync(0);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("ready");
  });
});
