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

managed_paths=(. ':(exclude,top)config' ':(exclude,top)state' ':(exclude,top)DISABLED' \
  ':(exclude,top)VERSION' ':(exclude,top)scripts/schedule-checks' ':(exclude,glob)**/node_modules/**' \
  ':(exclude,glob)**/*.bak' ':(exclude,glob)**/*.bak-*')

fail() {
  printf 'deploy: %s\n' "$*" >&2
  exit 2
}

head=$(git -C "$src" rev-parse --verify HEAD)
git -C "$src" diff --cached --quiet "$head" -- "${managed_paths[@]}" || fail '请先提交受管文件的暂存改动，确保部署清单与 VERSION 一致'

previous=''
if [ -L "$target/VERSION" ]; then
  fail '运行目录的 VERSION 不能是符号链接'
elif [ -e "$target/VERSION" ]; then
  [ -f "$target/VERSION" ] || fail '运行目录的 VERSION 必须是普通文件'
  previous=$(cat "$target/VERSION")
  if ! [[ "$previous" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] ||
    [ "$(git -C "$src" cat-file -t "$previous" 2>/dev/null)" != commit ]; then
    fail '无法从 VERSION 找到上一版部署提交；请取回确切的源提交后重试，不会猜测要删除哪些文件'
  fi
elif [ -e "$target/bin/praise-merge" ] || [ -L "$target/bin/praise-merge" ] ||
  [ -e "$target/src/lanes/index.mjs" ] || [ -e "$target/src/gates/index.mjs" ]; then
  fail '运行目录已有部署代码但缺少 VERSION；请核实并恢复上一版部署提交后重试'
elif [ -d "$target" ]; then
  printf 'deploy: 目标没有 VERSION 或已部署入口，按首次部署处理，不清理任何文件\n' >&2
fi

managed_files() {
  git -C "$src" ls-files "$@" -- "${managed_paths[@]}"
}

sync_managed() {
  managed_files -z | rsync -a --from0 --files-from=- "$@" "$src/" "$target/"
}

retired_files() {
  [ -n "$previous" ] || return 0
  git -C "$src" diff --name-only --no-renames --diff-filter=D -z "$previous" "$head" -- "${managed_paths[@]}" |
    while IFS= read -r -d '' path; do
      parent="$path"
      while [[ "$parent" == */* ]]; do
        parent=${parent%/*}
        [ ! -L "$target/$parent" ] || fail "旧受管文件的上级目录是符号链接：$parent"
      done
      if [ -f "$target/$path" ] || [ -L "$target/$path" ]; then
        if [ "$1" = --remove ]; then
          rm -- "$target/$path"
        else
          printf 'deleting %s\n' "$path"
        fi
      fi
    done
}

if [ "$apply" -ne 1 ]; then
  echo "演练：以下是 --apply 会做的改动（目标 ${target}）"
  if [ -d "$target" ]; then
    retired_files --list
    sync_managed --dry-run --itemize-changes
  else
    count=$(managed_files | wc -l | tr -d ' ')
    echo "  新建 $target 并拷入 $count 个受版本管理的文件"
  fi
  exit 0
fi

retired_files --list >/dev/null
mkdir -p "$target"
sync_managed
retired_files --remove
printf '%s\n' "$head" > "$target/VERSION"
echo "已部署到 ${target}（${head}）"
