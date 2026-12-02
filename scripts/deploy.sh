#!/usr/bin/env bash
# 把本仓代码拷到 Mini 的运行目录。默认只演练（列出会改什么），加 --apply 才真的拷。
# 永远不碰运行目录里的 config/、state/ 和停止开关 DISABLED。
# 也不碰宿主管理的调度前置检查脚本 scripts/schedule-checks/（Cindy 脚本调度的前置检查放在这里，部署不能删掉）。
# 用法：scripts/deploy.sh [--target <dir>] [--apply]   默认 target：~/praise-merge-runtime
set -euo pipefail

src="$(cd "$(dirname "$0")/.." && pwd)"
target="${HOME}/praise-merge-runtime"
apply=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target="$2"; shift 2 ;;
    --apply) apply=1; shift ;;
    *) echo "deploy: 未知参数 $1" >&2; exit 2 ;;
  esac
done

case "$target" in
  "$HOME/AI-Agent"|"$HOME/AI-Agent/"*) echo "deploy: 运行目录不能放在同步目录 ~/AI-Agent 下：$target" >&2; exit 2 ;;
esac

managed_files() {
  git -C "$src" ls-files "$@" -- . ':(exclude,top)config' ':(exclude,top)state' \
    ':(exclude,top)DISABLED' ':(exclude,top)VERSION' ':(exclude,top)scripts/schedule-checks' \
    ':(exclude,glob)**/node_modules/**'
}

sync_managed() {
  managed_files -z | rsync -a --from0 --files-from=- "$@" "$src/" "$target/"
}

if [ "$apply" -ne 1 ]; then
  echo "演练：以下是 --apply 会做的改动（目标 ${target}）"
  if [ -d "$target" ]; then
    sync_managed --dry-run --itemize-changes
  else
    count=$(managed_files | wc -l | tr -d ' ')
    echo "  新建 $target 并拷入 $count 个受版本管理的文件"
  fi
  exit 0
fi

mkdir -p "$target"
sync_managed
git -C "$src" rev-parse HEAD > "$target/VERSION" 2>/dev/null || echo unknown > "$target/VERSION"
echo "已部署到 ${target}（$(cat "$target/VERSION")）"
