// 工作区目录组织约定 · 纯逻辑核心（无副作用、可单测）
// 供 scripts/validate-workspace.mjs 使用；权威：docs/design/workspace-directory-convention.md
//
// 本文件只做纯函数与常量：不读文件、不调 git、不写任何东西。

'use strict';

const path = require('node:path');

// —— 命名派生规则（实例化说明 §1.1；FIX-72 起认新编号前缀 FEAT/FIX/CHORE，
//     与 CNB 远端发号 d34f618 对齐；旧前缀 LOC/CWF 永久向后兼容；
//     WFM 为 Multica Task 标识前缀，仓库 AGENTS.md 以 `WFM-120` 为正式任务 key 示例，
//     与 FEAT/FIX/CHORE 同属当前在用轨道，必须一并识别）——
const TASK_ID_RE = /^(?:LOC|CWF|FEAT|FIX|CHORE|WFM)-\d+$/;
const RUN_ID_RE = /^(?:loc|cwf|feat|fix|chore|wfm)-\d+(?:-s\d+)?-r\d+$/;
const BRANCH_RE = /^dev-.+-r\d+$/;

// 机制目录（非运行标识，由脚本按约定在产物根内生成，不算违规）：
//   schema      — handoff schema 的**历史**分发副本位置。WFM-79 起不再写入（每个 Run
//                 改在自己的 run 目录内持有私有冻结副本）；保留识别是为了让既有目录
//                 不被判违规，不表示该位置仍是有效来源。
//   env-store   — 任务环境组登记存储（ai-task-workspace-env 的 store）
const MECHANISM_DIR_NAMES = ['schema', 'env-store'];

const isTaskId = (name) => TASK_ID_RE.test(name);
const isRunId = (name) => RUN_ID_RE.test(name);
const isMechanismDir = (name) => MECHANISM_DIR_NAMES.includes(name);
const isResolvableRunDir = (name) => isTaskId(name) || isRunId(name);

// 子路径是否严格位于父路径内部（同级不算）
function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 解析 `git worktree list --porcelain` 输出为记录数组。
// 块之间以空行分隔；只取本约定关心的字段。
function parsePorcelain(text) {
  return String(text)
    .split(/\n\s*\n/)
    .map((block) => {
      const rec = { path: null, branch: null, detached: false, prunable: false, bare: false, locked: false };
      for (const line of block.split('\n').filter(Boolean)) {
        if (line.startsWith('worktree ')) rec.path = line.slice('worktree '.length);
        else if (line.startsWith('branch ')) rec.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
        else if (line === 'detached') rec.detached = true;
        else if (line === 'bare') rec.bare = true;
        else if (line.startsWith('prunable')) rec.prunable = true;
        else if (line.startsWith('locked')) rec.locked = true;
      }
      return rec.path ? rec : null;
    })
    .filter(Boolean);
}

// 工作区范围分类：governed（治理区，强制） / external（例外区，接口约定计警告）
// 例外区 = 外部运行时 / 编辑器创建的工作区，见模板 §1.10
function scopeOfPath(absPath, opts) {
  const { homedir = '', exemptAbsPrefixes = [], exemptPathSegments = [], platform = process.platform } = opts || {};
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  // 只在 Windows 上转换文件系统分隔符 `\` → `/`；POSIX 上 `\` 是合法文件名字符，不得参与例外区路径段匹配。
  const toSep = (p) => (isWin ? String(p || '').replace(/\\/g, '/') : String(p || ''));
  const stripDrive = (p) => (isWin ? p.replace(/^[A-Za-z]:/, '') : p);
  const abs = toSep(pathMod.resolve(absPath));
  const absNoDrive = stripDrive(abs);
  const home = homedir ? toSep(pathMod.resolve(homedir)) : '';
  for (const prefix of exemptAbsPrefixes) {
    const norm = toSep(prefix).replace(/\/+$/, '');
    if (!norm) continue;
    if (abs === norm || abs.startsWith(norm + '/')
      || (isWin && (absNoDrive === norm || absNoDrive.startsWith(norm + '/')))) return 'external';
  }
  for (const seg of exemptPathSegments) {
    const normSeg = toSep(seg).replace(/^\/+|\/+$/g, '');
    if (abs.includes(`/${normSeg}/`) || abs.endsWith(`/${normSeg}`)) return 'external';
  }
  if (home && abs.startsWith(home)) {
    for (const seg of exemptPathSegments) {
      const normSeg = toSep(seg).replace(/^\/+|\/+$/g, '');
      if (abs.includes(`/${normSeg}/`)) return 'external';
    }
  }
  return 'governed';
}

// 找出「工作区套工作区」——这是硬红线（会破坏向上查找仓库根的工具）。
// 返回 [内层路径, 外层路径] 对。主检出不参与，因为主检出不是被嵌套对象，
// 「工作区位于仓库内」由单独的检查（D-1b）承担。
function findNestedWorktrees(linkedPaths) {
  const pairs = [];
  for (const a of linkedPaths) for (const b of linkedPaths) {
    if (a !== b && isInside(a, b)) pairs.push([a, b]);
  }
  return pairs;
}

// 找出位于仓库目录内的工作区（本约定下应迁至相邻容器）
function findWorktreesInsideRepo(linkedPaths, repoRoot) {
  return linkedPaths.filter((p) => isInside(p, repoRoot));
}

// 汇总：违规项按治理区/例外区分桶
function splitByScope(paths, scopeFn) {
  const governed = [];
  const external = [];
  for (const p of paths) (scopeFn(p) === 'governed' ? governed : external).push(p);
  return { governed, external };
}

module.exports = {
  TASK_ID_RE,
  RUN_ID_RE,
  BRANCH_RE,
  MECHANISM_DIR_NAMES,
  isTaskId,
  isRunId,
  isMechanismDir,
  isResolvableRunDir,
  isInside,
  parsePorcelain,
  scopeOfPath,
  findNestedWorktrees,
  findWorktreesInsideRepo,
  splitByScope,
};
