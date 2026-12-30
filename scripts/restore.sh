#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Restore an iRead backup archive into an empty data directory.
set -euo pipefail

usage() {
  cat <<'EOF'
用法: scripts/restore.sh <备份.tar.gz> [目标数据目录]

示例:
  # 先停止服务，把旧数据目录移走，再恢复到新的 ./data
  scripts/restore.sh ./backups/iread-backup-20261229-120000.tar.gz ./data
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then usage; exit 0; fi
if [[ $# -lt 1 ]]; then usage >&2; exit 1; fi

ARCHIVE="$1"
DATA_DIR="${2:-./data}"
if [[ ! -f "$ARCHIVE" ]]; then
  echo "找不到备份文件: $ARCHIVE" >&2
  exit 1
fi
if [[ -e "$DATA_DIR" && -n "$(ls -A "$DATA_DIR" 2>/dev/null || true)" ]]; then
  echo "目标目录非空，拒绝覆盖: $DATA_DIR" >&2
  echo "请先停止服务，把原目录改名/移走，或换一个空目录。" >&2
  exit 1
fi

# Refuse archives with absolute paths or parent-directory traversal.
if tar -tzf "$ARCHIVE" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
  echo "备份包含不安全路径，拒绝恢复。" >&2
  exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
tar -xzf "$ARCHIVE" -C "$TMP"

# Normal backup has one top-level directory (e.g. data/). Also accept flat archives.
SRC="$TMP"
TOP_DIRS="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
TOP_OTHER="$(find "$TMP" -mindepth 1 -maxdepth 1 ! -type d | wc -l | tr -d ' ')"
if [[ "$TOP_DIRS" == "1" && "$TOP_OTHER" == "0" ]]; then
  SRC="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d)"
fi

mkdir -p "$DATA_DIR"
cp -a "$SRC"/. "$DATA_DIR"/
echo "恢复完成: $DATA_DIR"
echo "请确认没有旧的 accounts.sqlite-wal / accounts.sqlite-shm 残留，再启动服务；自定义用户数据目录需单独恢复。"
