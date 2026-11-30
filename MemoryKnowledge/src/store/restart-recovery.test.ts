import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "../db/client.js";
import { SqliteKnowledgeStore } from "./sqlite-store.js";
import { WikiService } from "./wiki-service.js";
import { resolveOffPeakPolicy } from "../utils/offpeak-policy.js";

describe("restart recovery", () => {
  let raw: ReturnType<typeof createDb>["raw"];
  let store: SqliteKnowledgeStore;
  let dataRoot: string;
  let dbPath: string;

  beforeEach(() => {
    vi.useFakeTimers();
    // 2026-11-30 是周一，10:00 处于默认高峰窗口。
    vi.setSystemTime(new Date("2026-11-30T10:00:00+08:00"));
    dataRoot = mkdtempSync(join(tmpdir(), "ks-restart-"));
    dbPath = join(dataRoot, "knowledge.db");
    const created = createDb({ path: dbPath });
    raw = created.raw;
    store = new SqliteKnowledgeStore(created.db);
  });

  afterEach(() => {
    raw.close();
    rmSync(dataRoot, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("高峰入队后重启：queued 行转 deferred，下一个闲时窗口自动完成", async () => {
    const { row } = store.createWiki({ service_id: "svc-1", team_id: "team-1", name: "w1" });
    // 模拟「已放行、已进入 BuildQueue，但进程被杀」的中间态。
    store.updateWikiStatus(row.service_id, row.wiki_id, {
      status: "pending",
      internal_status: "queued",
      sync_error: null,
      version: 1,
    });

    // 模拟进程被杀：关闭 SQLite 连接后重新打开同一个文件（WAL 会落盘）。
    raw.close();
    const reopened = createDb({ path: dbPath });
    raw = reopened.raw;
    store = new SqliteKnowledgeStore(reopened.db);
    expect(store.getWikiById("svc-1", row.wiki_id)!.internal_status).toBe("queued");

    const deferredUntil = new Date("2026-11-30T12:00:00+08:00").toISOString();
    const recovered = store.recoverInterruptedTasks({ maxAttempts: 3, deferredUntil });
    expect(recovered).toEqual({ requeued: 1, failed: 0 });

    const afterRestart = store.getWikiById("svc-1", row.wiki_id)!;
    expect(afterRestart.status).toBe("pending");
    expect(afterRestart.internal_status).toBe("deferred");
    expect(afterRestart.deferred_until).toBe(deferredUntil);
    expect(afterRestart.queue_attempts).toBe(1);

    const worker = vi.fn(async () => ({ pageCount: 2 }));
    const service = new WikiService({
      store,
      dataRoot,
      worker,
      offPeakPolicy: resolveOffPeakPolicy(),
      defaultSchedule: "offpeak",
    });

    // 重启时仍是高峰：调度器不放行。
    expect(service.resumeDeferred()).toBe(0);
    expect(worker).not.toHaveBeenCalled();

    // 进入午休闲时：放行并完成，恢复计数归零。
    vi.setSystemTime(new Date("2026-11-30T12:30:00+08:00"));
    expect(service.resumeDeferred()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(worker).toHaveBeenCalledTimes(1);
    const done = store.getWikiById("svc-1", row.wiki_id)!;
    expect(done.status).toBe("ready");
    expect(done.queue_attempts).toBe(0);
  });

  it("已显式 deferred 的行不会被恢复逻辑改动", () => {
    const { row } = store.createWiki({ service_id: "svc-1", team_id: "team-1", name: "w2" });
    store.updateWikiStatus("svc-1", row.wiki_id, {
      status: "pending",
      internal_status: "deferred",
      deferred_until: "2026-11-30T04:00:00.000Z",
      queue_attempts: 2,
    });

    const recovered = store.recoverInterruptedTasks({ maxAttempts: 3, deferredUntil: null });
    expect(recovered).toEqual({ requeued: 0, failed: 0 });

    const untouched = store.getWikiById("svc-1", row.wiki_id)!;
    expect(untouched.internal_status).toBe("deferred");
    expect(untouched.queue_attempts).toBe(2);
  });

  it("恢复次数达到上限后置 failed，避免崩溃循环", () => {
    const { row } = store.createWiki({ service_id: "svc-1", team_id: "team-1", name: "w3" });
    store.updateWikiStatus("svc-1", row.wiki_id, {
      status: "processing",
      internal_status: "ingesting",
      queue_attempts: 3,
    });

    const recovered = store.recoverInterruptedTasks({
      maxAttempts: 3,
      deferredUntil: null,
      reason: "interrupted by restart",
    });
    expect(recovered).toEqual({ requeued: 0, failed: 1 });

    const failed = store.getWikiById("svc-1", row.wiki_id)!;
    expect(failed.status).toBe("failed");
    expect(failed.internal_status).toBeNull();
    expect(failed.sync_error).toContain("max attempts reached");
  });

  it("进程被 kill -9 后重启：queued 任务不丢，并在下一个闲时窗口完成", async () => {
    const cwd = process.cwd();
    const code = `
      import { createDb } from ${JSON.stringify(join(cwd, "src/db/client.ts"))};
      import { SqliteKnowledgeStore } from ${JSON.stringify(join(cwd, "src/store/sqlite-store.ts"))};
      const { db } = createDb({ path: ${JSON.stringify(dbPath)} });
      const store = new SqliteKnowledgeStore(db);
      const { row } = store.createWiki({ service_id: "svc-1", team_id: "team-1", name: "killed" });
      store.updateWikiStatus("svc-1", row.wiki_id, {
        status: "pending", internal_status: "queued", sync_error: null, version: 1,
      });
      process.kill(process.pid, "SIGKILL");
    `;
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", code],
      { cwd, encoding: "utf8" },
    );
    expect(child.signal).toBe("SIGKILL");

    // 父进程重新打开同一个 SQLite 文件 = 重启。
    raw.close();
    const reopened = createDb({ path: dbPath });
    raw = reopened.raw;
    store = new SqliteKnowledgeStore(reopened.db);

    const killed = store.listWikis("svc-1", "team-1")[0];
    expect(killed.internal_status).toBe("queued");

    const deferredUntil = new Date("2026-11-30T12:00:00+08:00").toISOString();
    expect(store.recoverInterruptedTasks({ maxAttempts: 3, deferredUntil })).toEqual({
      requeued: 1,
      failed: 0,
    });

    const worker = vi.fn(async () => ({ pageCount: 1 }));
    const service = new WikiService({
      store,
      dataRoot,
      worker,
      offPeakPolicy: resolveOffPeakPolicy(),
      defaultSchedule: "offpeak",
    });
    expect(service.resumeDeferred()).toBe(0); // 仍是高峰

    vi.setSystemTime(new Date("2026-11-30T12:30:00+08:00"));
    expect(service.resumeDeferred()).toBe(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(worker).toHaveBeenCalledTimes(1);
    expect(store.getWikiById(killed.service_id, killed.wiki_id)!.status).toBe("ready");
  });

  it("code-graph 的 queued/processing 行同样恢复为 deferred", () => {
    const { row } = store.createCodeGraph({
      service_id: "svc-1",
      team_id: "team-1",
      repo_url: "https://example.com/repo.git",
      branch: "main",
    });
    store.updateCodeGraphStatus("svc-1", row.code_graph_id, {
      status: "processing",
      internal_status: "cloning",
    });

    const recovered = store.recoverInterruptedTasks({ maxAttempts: 3, deferredUntil: null });
    expect(recovered).toEqual({ requeued: 1, failed: 0 });

    const afterRestart = store.getCodeGraphById("svc-1", row.code_graph_id)!;
    expect(afterRestart.status).toBe("pending");
    expect(afterRestart.internal_status).toBe("deferred");
    expect(afterRestart.queue_attempts).toBe(1);
  });
});
