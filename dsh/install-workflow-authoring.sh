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
SKILL_STAGE=""

cleanup_install() {
  if [ -n "$SKILL_STAGE" ] && [ -e "$SKILL_STAGE" -o -L "$SKILL_STAGE" ]; then
    rm -rf "$SKILL_STAGE" 2>/dev/null || true
  fi
}

# 原子交换两个已存在路径（支持目录/软链/文件互换，无空窗）；能力不可用或失败时返回非零且不改动目标。
atomic_exchange_paths() {
  command -v python3 >/dev/null 2>&1 || return 1
  python3 - "$1" "$2" <<'PY'
import ctypes, platform, sys
src, dst = sys.argv[1].encode(), sys.argv[2].encode()
sysname = platform.system()
libc = ctypes.CDLL(None, use_errno=True)
if sysname == 'Darwin':
    fn = getattr(libc, 'renameatx_np', None)
    if fn is None:
        sys.exit(1)
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    rc = fn(-2, src, -2, dst, 2)  # AT_FDCWD=-2, RENAME_SWAP=2
elif sysname == 'Linux':
    fn = getattr(libc, 'renameat2', None)
    if fn is None:
        sys.exit(1)
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    rc = fn(-100, src, -100, dst, 2)  # AT_FDCWD=-100, RENAME_EXCHANGE=2
else:
    rc = -1
sys.exit(0 if rc == 0 else 1)
PY
}

# 首次安装原子发布到尚不存在的目标路径（直接作用于目标路径本身，不进入并发出现的目录）。
atomic_publish_new_dir() {
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$1" "$2" <<'PY'
import ctypes, os, platform, sys
src, dst = sys.argv[1], sys.argv[2]
sysname = platform.system()
libc = ctypes.CDLL(None, use_errno=True)
if sysname == 'Darwin':
    fn = getattr(libc, 'renameatx_np', None)
    if fn is None:
        sys.exit(1)
    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    fn.restype = ctypes.c_int
    rc = fn(-2, src.encode(), -2, dst.encode(), 4)  # AT_FDCWD=-2, RENAME_EXCL=4
    sys.exit(0 if rc == 0 else 1)
elif sysname == 'Linux':
    fn = getattr(libc, 'renameat2', None)
    if fn is not None:
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        rc = fn(-100, src.encode(), -100, dst.encode(), 1)  # AT_FDCWD=-100, RENAME_NOREPLACE=1
        sys.exit(0 if rc == 0 else 1)
    if os.path.lexists(dst):
        sys.exit(2)
    try:
        os.rename(src, dst)
        sys.exit(0)
    except OSError:
        sys.exit(1)
else:
    if os.path.lexists(dst):
        sys.exit(2)
    try:
        os.rename(src, dst)
        sys.exit(0)
    except OSError:
        sys.exit(1)
PY
    return $?
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
const fs = require("fs");
const [src, dst] = process.argv.slice(1);
let exists = false;
try { fs.lstatSync(dst); exists = true; } catch (e) { if (e.code !== "ENOENT") process.exit(1); }
if (exists) process.exit(2);
try { fs.renameSync(src, dst); } catch (e) { process.exit(1); }
' "$1" "$2"
    return $?
  fi
  return 1
}

# 用本次调用独占的暂存目录校验软链，再以针对目标路径本身的原子 rename 替换（不跟随旧软链、不落入并发实体目录）。
atomic_replace_symlink() {
  local target="$1"
  local dest="$2"
  local parent base tmp_dir tmp_link rc
  parent="$(dirname "$dest")"
  base="$(basename "$dest")"
  tmp_dir="$(mktemp -d "$parent/.${base}.link-stage.XXXXXX")" || return 1
  tmp_link="$tmp_dir/$base"
  rc=1
  if ln -s "$target" "$tmp_link" 2>/dev/null \
    && [ -L "$tmp_link" ] \
    && [ "$(readlink "$tmp_link")" = "$target" ] \
    && [ -f "$tmp_link/SKILL.md" ]; then
    if command -v python3 >/dev/null 2>&1; then
      if python3 - "$tmp_link" "$dest" <<'PY'
import os, stat, sys
src, dst = sys.argv[1], sys.argv[2]
try:
    st = os.lstat(dst)
    if not stat.S_ISLNK(st.st_mode):
        sys.exit(2)
except FileNotFoundError:
    pass
try:
    os.replace(src, dst)
except OSError:
    sys.exit(1)
PY
      then
        rc=0
      fi
    elif command -v node >/dev/null 2>&1; then
      if node -e '
const fs = require("fs");
const [src, dst] = process.argv.slice(1);
try {
  const st = fs.lstatSync(dst);
  if (!st.isSymbolicLink()) process.exit(2);
} catch (e) {
  if (e.code !== "ENOENT") process.exit(1);
}
try { fs.renameSync(src, dst); } catch (e) { process.exit(1); }
' "$tmp_link" "$dest" 2>/dev/null; then
        rc=0
      fi
    fi
  fi
  rm -rf "$tmp_dir" 2>/dev/null || true
  return "$rc"
}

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
trap cleanup_install EXIT
cp -R "$SKILL_SOURCE/." "$SKILL_STAGE/"
if [ ! -f "$SKILL_STAGE/SKILL.md" ]; then
  echo "暂存目录校验失败：缺少 SKILL.md" >&2
  exit 1
fi

# 先把现有入口完整备份到技能发现目录之外，再以单步原子交换切换，绝不先移走正式路径。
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

  if atomic_exchange_paths "$SKILL_STAGE" "$SKILL_DEST"; then
    # 无空窗原子交换：SKILL_DEST 已就地指向新版本，SKILL_STAGE 持有旧入口随后清理
    rm -rf "$SKILL_STAGE"
    SKILL_STAGE=""
  else
    echo "原子切换不可用或失败，已保留原入口：$SKILL_DEST" >&2
    exit 1
  fi
else
  if atomic_publish_new_dir "$SKILL_STAGE" "$SKILL_DEST"; then
    SKILL_STAGE=""
  else
    echo "原子发布不可用或目标路径已存在，安装已取消：$SKILL_DEST" >&2
    exit 1
  fi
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
      :
    elif [ -e "$host_entry" ]; then
      echo "跳过 $host_entry：已存在实体目录，未覆盖（如需接管请先人工确认并移走）" >&2
      continue
    fi

    if atomic_replace_symlink "$SKILL_DEST" "$host_entry"; then
      echo "linked  -> $host_entry"
    else
      echo "无法建立入口：$host_entry（内容已安装到 $SKILL_DEST，可手动链接）" >&2
    fi
  done
fi

find "$SKILL_DEST" -type f | sort
