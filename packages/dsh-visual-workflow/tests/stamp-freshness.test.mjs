// T4 审查补强：联合哈希输入清单的内容目录戳与运行链传递依赖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computeJointHash,
  computeSourceStamp,
  hashDirectoryContents,
  sha256File,
} from '../../../scripts/vwf-build-stamp.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')
const pluginRoot = join(here, '..')

function copyRepoForStamp() {
  const temp = mkdtempSync(join(tmpdir(), 'vwf-stamp-'))
  for (const rel of [
    'scripts',
    'packages/dsh-visual-workflow/src',
    'packages/dsh-visual-workflow/scripts',
    'packages/dsh-visual-workflow/locales',
    'packages/dsh-visual-workflow/package.json',
    'dsh/roles',
    'docs/design/node-isolation/schema.json',
    'docs/design/construction-workflow/handoff.schema.json',
    'docs/design/outcome-presets.json',
    'docs/design/workspace-isolation/schema.json',
    'templates/wf-explore.json',
  ]) {
    cpSync(join(repoRoot, rel), join(temp, rel), { recursive: true })
  }
  return temp
}

test('目录戳由排序相对路径 + 文件内容决定：等长内容改写必变，仅触碰 mtime 不变', () => {
  const temp = mkdtempSync(join(tmpdir(), 'vwf-dir-stamp-'))
  try {
    const dir = join(temp, 'locales')
    cpSync(join(pluginRoot, 'locales'), dir, { recursive: true })
    const before = hashDirectoryContents(dir, '.json')
    const target = join(dir, 'zh.json')
    const text = readFileSync(target, 'utf8')
    const stat = statSync(target)

    const touched = new Date(stat.mtimeMs + 60_000)
    utimesSync(target, touched, touched)
    assert.equal(hashDirectoryContents(dir, '.json'), before, '仅 mtime 变化不得改变目录戳')

    const sameLength = (text[0] === '{' ? '[' : '{') + text.slice(1)
    writeFileSync(target, sameLength)
    utimesSync(target, stat.atime, stat.mtime)
    assert.notEqual(hashDirectoryContents(dir, '.json'), before, '等长内容改写必须改变目录戳')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('联合哈希递归纳入运行链传递依赖（workspace-isolation -> cwf-checkpoint），单文件变更即换版', () => {
  const stamp = computeSourceStamp({ repoRoot, pluginRoot, builderPath: join(pluginRoot, 'scripts', 'build-bundle.mjs') })
  assert.ok(stamp.runtimeDeps['scripts/workspace-isolation.mjs'], '运行链根文件必须计入')
  assert.ok(stamp.runtimeDeps['scripts/cwf-checkpoint.mjs'], 'workspace-isolation 的传递依赖 cwf-checkpoint 必须计入')
  assert.equal(stamp.runtimeDeps['scripts/cwf-checkpoint.mjs'], sha256File(join(repoRoot, 'scripts', 'cwf-checkpoint.mjs')))

  const temp = copyRepoForStamp()
  try {
    const tempPlugin = join(temp, 'packages', 'dsh-visual-workflow')
    const opts = { repoRoot: temp, pluginRoot: tempPlugin, builderPath: join(tempPlugin, 'scripts', 'build-bundle.mjs') }
    const before = computeSourceStamp(opts)
    const depFile = join(temp, 'scripts', 'cwf-checkpoint.mjs')
    writeFileSync(depFile, readFileSync(depFile, 'utf8') + '\n// stamp freshness probe\n')
    const after = computeSourceStamp(opts)
    assert.notEqual(after.runtimeDeps['scripts/cwf-checkpoint.mjs'], before.runtimeDeps['scripts/cwf-checkpoint.mjs'])
    assert.notEqual(computeJointHash(after), computeJointHash(before), '单文件传递依赖变更后 jointHash 必须变化')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('联合哈希对 locales/roles 采用内容戳：等长内容改写并保留时间戳会换版，仅触碰时间戳不换版', () => {
  const temp = copyRepoForStamp()
  try {
    const tempPlugin = join(temp, 'packages', 'dsh-visual-workflow')
    const opts = { repoRoot: temp, pluginRoot: tempPlugin, builderPath: join(tempPlugin, 'scripts', 'build-bundle.mjs') }
    const before = computeSourceStamp(opts)
    const localeFile = join(tempPlugin, 'locales', 'zh.json')
    const original = readFileSync(localeFile)
    const stat = statSync(localeFile)

    const mutated = Buffer.from(original)
    mutated[0] = mutated[0] === 0x7b ? 0x5b : 0x7b
    writeFileSync(localeFile, mutated)
    utimesSync(localeFile, stat.atime, stat.mtime)
    const changed = computeSourceStamp(opts)
    assert.notEqual(changed.locales, before.locales)
    assert.notEqual(computeJointHash(changed), computeJointHash(before))

    writeFileSync(localeFile, original)
    const touched = new Date(stat.mtimeMs + 60_000)
    utimesSync(localeFile, touched, touched)
    const untouchedContent = computeSourceStamp(opts)
    assert.equal(untouchedContent.locales, before.locales)
    assert.equal(computeJointHash(untouchedContent), computeJointHash(before))
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})