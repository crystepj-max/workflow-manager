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

# Git Bash / MSYS2 调用方可能传入 Windows 盘符路径（如 C:\...）；先经 cygpath -u 统一为
# 与 $SKILL_SOURCE（pwd 产出）同口径的 POSIX 路径，防止真源包含校验被路径格式差异绕过。
if command -v cygpath >/dev/null 2>&1; then
  SKILL_DEST="$(cygpath -u "$SKILL_DEST")"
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

# 首次安装：以「单次原子拒绝覆盖」把完整暂存目录发布到正式路径（A6 第 5 轮要求）。
#   - 必须是一次 rename 系统调用完成：目标名不存在才成功，已存在（含他进程刚建的空目录、
#     软链、文件）一律 EEXIST 失败，绝不替换、绝不覆盖；
#   - 因此不存在「先占位、再换入」的中间态：进程在任意时刻中断，正式入口要么不存在，
#     要么已经是完整目录，永远不会留下空占位；
#   - 该原语依赖 renameatx_np(RENAME_EXCL) / renameat2(RENAME_NOREPLACE)；
#     能力不可用时返回 1，由调用方在创建正式入口之前直接退出（不降级到普通 rename）。
# 返回：0 = 已发布；2 = 目标已存在（保留现场）；1 = 能力不可用或发布失败。
atomic_publish_exclusive() {
  local src="$1"
  local dst="$2"
  command -v python3 >/dev/null 2>&1 || return 1
  local py_rc=0
  python3 - "$src" "$dst" 2>/dev/null <<'PY' || py_rc=$?
import ctypes, os, platform, sys
src, dst = sys.argv[1].encode(), sys.argv[2].encode()
sysname = platform.system()
if sysname not in ('Darwin', 'Linux'):
    sys.exit(1)
libc = ctypes.CDLL(None, use_errno=True)
if sysname == 'Darwin':
    fn = getattr(libc, 'renameatx_np', None)   # AT_FDCWD=-2, RENAME_EXCL=4
    at, flag, exists_errno = -2, 4, 17         # EEXIST
else:
    fn = getattr(libc, 'renameat2', None)      # AT_FDCWD=-100, RENAME_NOREPLACE=1
    at, flag, exists_errno = -100, 1, 17       # EEXIST
if fn is None:
    sys.exit(1)
fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
fn.restype = ctypes.c_int
rc = fn(at, src, at, dst, flag)
if rc == 0:
    sys.exit(0)
sys.exit(2 if ctypes.get_errno() == exists_errno else 1)
PY
  if [ "$py_rc" -eq 0 ] || [ "$py_rc" -eq 2 ]; then
    return "$py_rc"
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
  # 首次安装：单次原子拒绝覆盖直接发布完整目录（不留任何空占位中间态）。
  # 注意：set -e 下必须用 `|| rc=$?` 捕获状态，否则函数返回非零会在赋值前终止脚本，
  # 连明确的失败提示都来不及输出。
  publish_rc=0
  atomic_publish_exclusive "$SKILL_STAGE" "$SKILL_DEST" || publish_rc=$?
  if [ "$publish_rc" -eq 0 ]; then
    SKILL_STAGE=""
  elif [ "$publish_rc" -eq 2 ]; then
    echo "目标路径已被占用（可能是并发安装），已保留现场并取消安装：$SKILL_DEST" >&2
    exit 1
  else
    echo "原子拒绝覆盖发布不可用（需要 renameatx_np/renameat2），已在创建正式入口前取消安装：$SKILL_DEST" >&2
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
