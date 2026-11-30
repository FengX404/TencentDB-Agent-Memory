/**
 * TDAI Gateway — Request/Response types for the HTTP API.
 */

// ============================
// Common
// ============================

export interface GatewayErrorResponse {
  error: string;
  code?: string;
}

// ============================
// /health
// ============================

export interface HealthResponse {
  status: "ok" | "degraded";
  version: string;
  uptime: number;
  stores: {
    vectorStore: boolean;
    embeddingService: boolean;
  };
  /** Integrated services status (only present when state_backend is configured) */
  services?: {
    timerScanner: unknown;
    pipelineWorker: unknown;
    stateBackend: string;
  };
}

// ============================
// /recall
// ============================

export interface RecallRequest {
  query: string;
  session_key: string;
  user_id?: string;
}

export interface RecallResponse {
  context: string;
  strategy?: string;
  memory_count?: number;
  // ── H-15: structured failure signal ──
  /** 0 = success; non-zero = recall failure code (see RecallError taxonomy). */
  code?: number;
  /** Safe human-readable message; "ok" on success. */
  message?: string;
  /** Whether the client can usefully retry. */
  retryable?: boolean;
}

// ============================
// /capture
// ============================

export interface CaptureRequest {
  user_content: string;
  assistant_content: string;
  session_key: string;
  session_id?: string;
  user_id?: string;
  messages?: unknown[];
}

export interface CaptureResponse {
  l0_recorded: number;
  scheduler_notified: boolean;
}

// ============================
// /search/memories
// ============================

export interface MemorySearchRequest {
  query: string;
  limit?: number;
  type?: string;
  scene?: string;
}

export interface MemorySearchResponse {
  results: string;
  total: number;
  strategy: string;
}

// ============================
// /search/conversations
// ============================

export interface ConversationSearchRequest {
  query: string;
  limit?: number;
  session_key?: string;
}

export interface ConversationSearchResponse {
  results: string;
  total: number;
}

// ============================
// /session/end
// ============================

export interface SessionEndRequest {
  session_key: string;
  user_id?: string;
}

/**
 * 后台 pipeline（L2/L3）在 session 结束时的状态。
 *   - completed：当前无需等待，pipeline 可立即推进；
 *   - deferred：闲时闸门开启且当前处于高峰，任务将在 deferred_until 之后执行；
 *   - disabled：进程内没有 pipeline scheduler（如抽取未启用），不会再有后续加工；
 *   - failed：flush 过程中出错。
 */
export type PipelineFlushState = "completed" | "deferred" | "disabled" | "failed";

export interface SessionEndResponse {
  /** 仅表示 L1 队列已 drain 且消息已持久化，不含 L2/L3。 */
  flushed: boolean;
  /** 增量字段：后台 pipeline 的真实状态，老客户端可忽略。 */
  pipeline?: {
    state: PipelineFlushState;
    /** state=deferred 时给出预计恢复执行时间（ISO）。 */
    deferred_until?: string;
  };
}

// ============================
// /seed
// ============================

/**
 * Request body for `POST /seed`.
 *
 * Accepts the same input formats as the CLI `seed` command:
 * - Format A: `{ sessions: [{ sessionKey, conversations: [[...msgs]] }] }`
 * - Format B: `[{ sessionKey, conversations: [[...msgs]] }]`
 *
 * Wrapped in an envelope with optional control fields.
 */
export interface SeedRequest {
  /**
   * Seed input data — either Format A object or Format B array.
   * This is the same structure accepted by `openclaw memory-tdai seed --input`.
   */
  data: unknown;
  /** Fallback session key when input sessions lack one. */
  session_key?: string;
  /** Require each round to have both user and assistant messages. */
  strict_round_role?: boolean;
  /** Auto-fill missing timestamps (default: true). */
  auto_fill_timestamps?: boolean;
  /** Plugin config overrides (deep-merged on top of gateway memory config). */
  config_override?: Record<string, unknown>;
}

export interface SeedResponse {
  sessions_processed: number;
  rounds_processed: number;
  messages_processed: number;
  l0_recorded: number;
  duration_ms: number;
  output_dir: string;
}
