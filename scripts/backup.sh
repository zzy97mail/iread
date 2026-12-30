#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Snapshot an iRead data directory (account DB + per-user data files).
set -euo pipefail

usage() {
  cat <<'EOF'
用法: scripts/backup.sh [数据目录] [备份输出目录]

示例:
  # 先停止服务，再备份默认的 ./data 目录到 ./backups
  scripts/backup.sh ./data ./backups

备份包含 accounts.sqlite、users/（每个账号的数据目录）；如果提供了自定义用户数据根目录，请同时备份该目录。使用外部 WebDAV/S3 存储时仍需另行备份外部存储。
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then usage; exit 0; fi

DATA_DIR="${1:-./data}"
OUT_DIR="${2:-./backups}"
if [[ ! -d "$DATA_DIR" ]]; then
  echo "找不到数据目录: $DATA_DIR" >&2
  exit 1
fi

DATA_DIR="$(cd "$DATA_DIR" && pwd)"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
STAMP="${IREAD_BACKUP_STAMP:-$(date +%Y%m%d-%H%M%S)}"
ARCHIVE="$OUT_DIR/iread-backup-$STAMP.tar.gz"

echo "请确认 iRead 服务已停止；运行中直接复制 SQLite 文件可能不一致。" >&2
tar -C "$(dirname "$DATA_DIR")" -czf "$ARCHIVE" "$(basename "$DATA_DIR")"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$ARCHIVE" > "$ARCHIVE.sha256"
fi
echo "备份完成: $ARCHIVE"
