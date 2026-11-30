#!/usr/bin/env bash
# TDAI Gateway 启动脚本（带日志轮转）
# 用法: bash scripts/start-gateway.sh
# 作用:
#   1. 启动前检查 gateway.log，超过 500MB 自动归档压缩（保留最近 5 份）
#   2. 加载项目根目录 .env（如存在）
#   3. 以追加模式启动，避免重启清空日志
set -euo pipefail

cd "$(dirname "$0")/.."

LOG_DIR="logs"
LOG="$LOG_DIR/gateway.log"
MAX_BYTES=$((500 * 1024 * 1024))
KEEP=5

mkdir -p "$LOG_DIR"

# ── 启动前轮转 ──
if [ -f "$LOG" ]; then
  SIZE=$(stat -f%z "$LOG")
  if [ "$SIZE" -gt "$MAX_BYTES" ]; then
    STAMP=$(date +%Y%m%d-%H%M%S)
    echo "[rotate] gateway.log ${SIZE} bytes -> archive/gateway.$STAMP.log.gz"
    mkdir -p "$LOG_DIR/archive"
    mv "$LOG" "$LOG_DIR/archive/gateway.$STAMP.log"
    gzip -f "$LOG_DIR/archive/gateway.$STAMP.log"
  fi
fi

# 只保留最近 KEEP 份归档
if [ -d "$LOG_DIR/archive" ]; then
  ls -1t "$LOG_DIR"/archive/gateway.*.log.gz 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r f; do
    rm -f "$f"
  done
fi

# ── 加载环境变量 ──
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

# ── 启动（追加模式，O_APPEND，truncate/mv 均安全）──
echo "[start] $(date '+%F %T') starting gateway" >> "$LOG"
exec node --import tsx src/gateway/server.ts >> "$LOG" 2>&1
