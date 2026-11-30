import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodeGraphService } from "./code-graph-service.js";
import type { CodeGraphRow, IKnowledgeStore } from "./types.js";
import { resolveOffPeakPolicy } from "../utils/offpeak-policy.js";

function makeRow(overrides: Partial<CodeGraphRow> = {}): CodeGraphRow {
  return {
    code_graph_id: "cg-test",
    service_id: "svc-1",
    team_id: "team-1",
    repo_name: "test",
    repo_url: "https://example.com/test.git",
    branch: "main",
    commit_hash: null,
    owner_user_id: null,
    user_id: null,
    agent_id: null,
    task_id: null,
    visibility: "team",
    status: "ready",
    internal_status: null,
    deferred_until: null,
    queue_attempts: 0,
    sync_error: null,
    stats_json: null,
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

/** 只实现 create/sync/build/resumeDeferred 路径用到的方法（行对象原地 mutate）。 */
function fakeStore(row: CodeGraphRow): IKnowledgeStore {
  return {
    getCodeGraph: () => row,
    getCodeGraphById: () => row,
    updateCodeGraphStatus: (_sid: string, _id: string, patch: Partial<CodeGraphRow>) => {
      Object.assign(row, patch);
    },
    listDeferredCodeGraphs: () =>
      row.status === "pending" && (row.internal_status ?? "").startsWith("deferred") ? [row] : [],
    appendCodeGraphAudit: () => {},
    createCodeGraph: () => ({ row, existed: false }),
  } as unknown as IKnowledgeStore;
}

function makeService(
  store: IKnowledgeStore,
  worker: ReturnType<typeof vi.fn>,
  localWorker: ReturnType<typeof vi.fn>,
  dataRoot = "/tmp/knowledge-cg-test",
): CodeGraphService {
  return new CodeGraphService({
    store,
    dataRoot,
    worker: worker as never,
    localWorker: localWorker as never,
    offPeakPolicy: resolveOffPeakPolicy(),
    defaultSchedule: "offpeak",
  });
}

describe("CodeGraphService off-peak deferral", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("高峰期 sync 只排队不执行，闲时 resumeDeferred 才进队列", async () => {
    vi.setSystemTime(new Date("2026-11-30T10:00:00+08:00")); // 周一高峰
    const row = makeRow();
    const worker = vi.fn(async () => ({ stats: { files: 1, nodes: 2, edges: 3 } }));
    const localWorker = vi.fn();
    const service = makeService(fakeStore(row), worker, localWorker);

    const result = service.sync("svc-1", "team-1", "cg-test", "user-1");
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

  it("build 排队时记住本地构建来源，闲时放行走 localWorker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cg-build-"));
    try {
      vi.setSystemTime(new Date("2026-11-30T10:00:00+08:00"));
      const row = makeRow({ code_graph_id: "cg-local" });
      const worker = vi.fn();
      const localWorker = vi.fn(async () => ({ stats: { files: 1, nodes: 1, edges: 0 } }));
      const store = fakeStore(row);
      const service = makeService(store, worker, localWorker, dir);
      mkdirSync(join(dir, "svc-1", "team-1", "cg-local"), { recursive: true });
      writeFileSync(join(dir, "svc-1", "team-1", "cg-local", "keep"), "");

      const result = service.build("svc-1", "team-1", "cg-local");
      expect(result.kind).toBe("ok");
      expect(row.internal_status).toBe("deferred-local");
      expect(localWorker).not.toHaveBeenCalled();

      vi.setSystemTime(new Date("2026-11-30T12:30:00+08:00"));
      expect(service.resumeDeferred()).toBe(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(localWorker).toHaveBeenCalledTimes(1);
      expect(worker).not.toHaveBeenCalled();
      expect(row.status).toBe("ready");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("schedule:'now' 可抢跑自身 deferred 排队，普通 sync 仍返回 busy", async () => {
    vi.setSystemTime(new Date("2026-11-30T10:00:00+08:00"));
    const row = makeRow();
    const worker = vi.fn(async () => ({}));
    const service = makeService(fakeStore(row), worker, vi.fn());

    expect(service.sync("svc-1", "team-1", "cg-test").kind).toBe("ok");
    expect(row.internal_status).toBe("deferred");
    // 不带 now 的重复 sync：排队中 → busy
    expect(service.sync("svc-1", "team-1", "cg-test").kind).toBe("busy");

    // 立即执行：抢跑自己的 deferred 队列
    const forced = service.sync("svc-1", "team-1", "cg-test", "user-1", { schedule: "now" });
    expect(forced.kind).toBe("ok");
    // 入队后 SerialQueue 可能已同步切入 cloning，只要不再是 deferred 即可
    expect(row.internal_status).not.toBe("deferred");
    expect(service.countDeferred()).toBe(0);

    await vi.advanceTimersByTimeAsync(0);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(row.status).toBe("ready");
  });

  it("create 在高峰期同样排队，schedule:'now' 立即执行", async () => {
    vi.setSystemTime(new Date("2026-11-30T10:00:00+08:00"));
    const deferredRow = makeRow({ code_graph_id: "cg-new", status: "pending" });
    const worker1 = vi.fn(async () => ({}));
    const service1 = makeService(fakeStore(deferredRow), worker1, vi.fn());
    const created = service1.create({
      service_id: "svc-1",
      team_id: "team-1",
      repo_url: "https://example.com/new.git",
      branch: "main",
    });
    expect(created.existed).toBe(false);
    expect(deferredRow.internal_status).toBe("deferred");
    expect(worker1).not.toHaveBeenCalled();

    const nowRow = makeRow({ code_graph_id: "cg-now", status: "pending" });
    const worker2 = vi.fn(async () => ({}));
    const service2 = makeService(fakeStore(nowRow), worker2, vi.fn());
    service2.create(
      {
        service_id: "svc-1",
        team_id: "team-1",
        repo_url: "https://example.com/now.git",
        branch: "main",
      },
      { schedule: "now" },
    );
    expect(nowRow.internal_status).not.toBe("deferred");
    await vi.advanceTimersByTimeAsync(0);
    expect(worker2).toHaveBeenCalledTimes(1);
  });
});
