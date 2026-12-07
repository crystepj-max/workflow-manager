#!/usr/bin/env bash
# workflow-manager 的 workflow-authoring 真源直接分发到用户级 DSH 技能目录。
# 用法：dsh/install-workflow-authoring.sh [目标目录]
# 默认：${DSH_HOME:-$HOME/.dsh}/skills/workflow-authoring
# 默认安装后会在已存在的 ~/.agents/skills 等目录建立同源符号链接（不覆盖已有实体目录）；
# 显式传入目标目录时保持「只装这一处」。
set -euo pipefail

WORKFLOW_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SKILL_SOURCE="$WORKFLOW_ROOT/dsh/skills/workflow-authoring"
DEFAULT_DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
DEFAULT_DEST="$DEFAULT_DSH_HOME/skills/workflow-authoring"
EXPLICIT_TARGET=0
if [ "$#" -ge 1 ] && [ -n "${1:-}" ]; then
  SKILL_DEST="$1"
  EXPLICIT_TARGET=1
else
  SKILL_DEST="$DEFAULT_DEST"
fi

SKILL_PARENT="$(dirname "$SKILL_DEST")"
SKILL_NAME="$(basename "$SKILL_DEST")"
SKILL_STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SKILL_BACKUP_ROOT="${WORKFLOW_AUTHORING_BACKUP_ROOT:-$HOME/.local/share/agent-skills/backups/workflow-authoring}"
SKILL_BACKUP=""
SKILL_OLD=""

if [ ! -d "$SKILL_SOURCE" ] || [ ! -f "$SKILL_SOURCE/SKILL.md" ]; then
  echo "缺少技能真源或 SKILL.md：$SKILL_SOURCE" >&2
  exit 1
fi

case "$SKILL_DEST" in
  "$SKILL_SOURCE"|"$SKILL_SOURCE"/*)
    echo "目标目录不能位于技能真源内：$SKILL_DEST" >&2
    exit 1
    ;;
esac

mkdir -p "$SKILL_PARENT"
SKILL_STAGE="$(mktemp -d "$SKILL_PARENT/.${SKILL_NAME}.stage.XXXXXX")"
trap 'rm -rf "$SKILL_STAGE"' EXIT
cp -R "$SKILL_SOURCE/." "$SKILL_STAGE/"

# 先把现有入口完整备份到技能发现目录之外，再原子切换安装目录。
if [ -L "$SKILL_DEST" ] || [ -e "$SKILL_DEST" ]; then
  mkdir -p "$SKILL_BACKUP_ROOT"
  SKILL_BACKUP="$SKILL_BACKUP_ROOT/$SKILL_STAMP-$$"
  if [ -L "$SKILL_DEST" ]; then
    cp -P "$SKILL_DEST" "$SKILL_BACKUP"
    if [ "$(readlink "$SKILL_DEST")" != "$(readlink "$SKILL_BACKUP")" ]; then
      echo "现有技能入口备份校验失败：$SKILL_BACKUP" >&2
      exit 1
    fi
  elif [ -d "$SKILL_DEST" ]; then
    cp -R "$SKILL_DEST" "$SKILL_BACKUP"
    if ! diff -qr "$SKILL_DEST" "$SKILL_BACKUP" >/dev/null; then
      echo "现有技能目录备份校验失败：$SKILL_BACKUP" >&2
      exit 1
    fi
  else
    cp -p "$SKILL_DEST" "$SKILL_BACKUP"
    if ! cmp -s "$SKILL_DEST" "$SKILL_BACKUP"; then
      echo "现有技能文件备份校验失败：$SKILL_BACKUP" >&2
      exit 1
    fi
  fi

  SKILL_OLD="$SKILL_PARENT/.${SKILL_NAME}.old.$SKILL_STAMP.$$"
  mv "$SKILL_DEST" "$SKILL_OLD"
fi

if ! mv "$SKILL_STAGE" "$SKILL_DEST"; then
  if [ -n "$SKILL_OLD" ] && [ -e "$SKILL_OLD" -o -L "$SKILL_OLD" ]; then
    mv "$SKILL_OLD" "$SKILL_DEST"
  fi
  echo "安装失败；旧入口已恢复。" >&2
  exit 1
fi

if [ -n "$SKILL_OLD" ]; then
  rm -rf "$SKILL_OLD"
fi

trap - EXIT
echo "installed -> $SKILL_DEST"
if [ -n "$SKILL_BACKUP" ]; then
  echo "backup -> $SKILL_BACKUP"
fi

# 默认产品安装（~/.dsh/skills/workflow-authoring）时，同步向已存在的共享技能池
# （~/.agents/skills）建立同源软链；显式指定目标目录或自定义 DSH_HOME 时只安装这一处，
# 不触碰全局共享池。
if [ "$EXPLICIT_TARGET" -eq 0 ] && [ "$SKILL_DEST" = "$HOME/.dsh/skills/workflow-authoring" ]; then
  for host_root in "$HOME/.agents/skills"; do
    [ -d "$host_root" ] || continue
    host_entry="$host_root/workflow-authoring"
    [ "$host_entry" = "$SKILL_DEST" ] && continue

    if [ -L "$host_entry" ]; then
      rm -f "$host_entry"
    elif [ -e "$host_entry" ]; then
      echo "跳过 $host_entry：已存在实体目录，未覆盖（如需接管请先人工确认并移走）" >&2
      continue
    fi

    if ln -s "$SKILL_DEST" "$host_entry" 2>/dev/null && [ -L "$host_entry" ] && [ -f "$host_entry/SKILL.md" ]; then
      echo "linked  -> $host_entry"
    else
      if [ -e "$host_entry" ] && [ ! -L "$host_entry" ]; then
        rm -rf "$host_entry"
      fi
      echo "无法建立入口：$host_entry（内容已安装到 $SKILL_DEST，可手动链接）" >&2
    fi
  done
fi

find "$SKILL_DEST" -type f | sort
