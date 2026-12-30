// dev-plugin.mjs（决策六：单实例 + 固定端口 + 任务命名隔离）
// 覆盖：固定端口、单实例发现与拒绝、端口占用不改端口、命名空间强制与拒绝裸名、
//       单激活纪律（切换任务重启开发环境）、激活登记写入
import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import test from 'node:test'
import {
  prepareSpawn,
  resolveWindowsCommand,
  resolveWindowsNodeShim,
} from '../dev-plugin.mjs'
import { computeJointHash } from '../vwf-build-stamp.mjs'

const scriptPath = fileURLToPath(new URL('../dev-plugin.mjs', import.meta.url))
// 测试用固定端口而非真实 9527：避免测试结果依赖本机该端口当下是否空闲。
// 默认值 9527 由 workspace-paths 的常量与 run-init 测试独立锚定。
const TEST_PORT = '19527'

/** 标准测试环境：隔离的开发/产品 Home + 测试端口 + 显式任务命名空间 */
function baseEnv(extra = {}) {
  return {
    ...process.env,
    VWF_DEV_DSH_PORT: TEST_PORT,
    DSH_HOME: undefined,
    // dev-plugin.mjs 在模块顶层即调用 resolvePortState()；不注入探针就会退化为依赖宿主机
    // lsof——CI runner 无此工具，脚本按 fail-closed 设计直接报「无法核验端口」而中止。
    // 故默认注入「无监听进程」的确定性替身；需要特定监听结果的用例在 extra 里显式覆盖。
    VWF_DEV_LSOF_BIN: defaultLsofProbe(),
    ...extra,
  }
}

function fakeDsh(root, { marker = null, argsFile = null } = {}) {
  if (process.platform === 'win32') {
    const cjsPath = join(root, 'fake-dsh.cjs')
    const cmdPath = join(root, 'fake-dsh.cmd')
    writeFileSync(cjsPath, `const fs = require('node:fs');
const argsFile = ${JSON.stringify(argsFile)};
const marker = ${JSON.stringify(marker)};
if (argsFile) fs.writeFileSync(argsFile, process.argv.slice(2).join('\\n') + '\\n');
if (marker) fs.writeFileSync(marker, '');
process.exit(0);
`)
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${cjsPath}" %*\r\n`)
    return cmdPath
  }
  const dshPath = join(root, 'fake-dsh')
  const lines = ['#!/bin/sh']
  if (argsFile) lines.push(`printf '%s\\n' "$@" > '${argsFile}'`)
  if (marker) lines.push(`: > '${marker}'`)
  lines.push('exit 0')
  writeFileSync(dshPath, lines.join('\n') + '\n')
  chmodSync(dshPath, 0o755)
  return dshPath
}

/** 假的 lsof：-iTCP 报告监听端口；-p <pid> 报告该进程打开的开发 Home 文件 */
function fakeLsof(root, { listenLines = '', homeFiles = '', crlf = process.platform === 'win32' } = {}) {
  if (process.platform === 'win32') {
    const cjsPath = join(root, 'fake-lsof.cjs')
    const cmdPath = join(root, 'fake-lsof.cmd')
    const eol = crlf ? '\r\n' : '\n'
    writeFileSync(cjsPath, `const listen = ${JSON.stringify(listenLines)}.replace(/\\\\n/g, ${JSON.stringify(eol)});
const home = ${JSON.stringify(homeFiles)}.replace(/\\\\n/g, ${JSON.stringify(eol)});
process.stdout.write(process.argv.slice(2).join(' ').includes('-iTCP') ? listen : home);
`)
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${cjsPath}" %*\r\n`)
    return cmdPath
  }
  const lsofPath = join(root, 'fake-lsof')
  writeFileSync(lsofPath, `#!/bin/sh
case "$*" in
  *-iTCP*) printf '${listenLines}' ;;
  *) printf '${homeFiles}' ;;
esac
`)
  chmodSync(lsofPath, 0o755)
  return lsofPath
}

/** 默认探针（空监听结果）：整个测试文件共用一份，进程退出时清理其临时目录。 */
let defaultLsofProbePath = null
function defaultLsofProbe() {
  if (!defaultLsofProbePath) {
    const dir = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-lsof-'))
    defaultLsofProbePath = fakeLsof(dir)
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  }
  return defaultLsofProbePath
}

test('start：按固定端口启动（不是 --port 0），并把本任务写入激活登记', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-port-'))
  try {
    const argsFile = join(root, 'args.txt')
    const devHome = join(root, 'dev-home')
    const dshPath = fakeDsh(root, { argsFile })
    const result = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: dshPath,
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(readArgs(argsFile), ['web', '--port', TEST_PORT])
    const ledger = JSON.parse(readFileSync(join(devHome, '.vwf-active-task.json'), 'utf8'))
    assert.equal(ledger.current.namespace, 'loc-020-r1')
    assert.match(ledger.current.plugin_name, /^loc-020-r1-vwf-[0-9a-f]{12}$/)
    assert.match(result.stdout, /插件注册名请用 loc-020-r1-vwf-/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('start：未给命名空间且 .agent-runs 下无 Run → 拒绝（禁止裸名注册）', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-nons-'))
  try {
    const result = spawnSync(process.execPath, [scriptPath, 'start'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: fakeDsh(root),
        VWF_DEV_DSH_HOME: join(root, 'dev-home'),
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
        VWF_RUNS_DIR: join(root, 'no-runs'),
      }),
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /插件注册名禁止裸名/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('start：.agent-runs 下有多个 Run → 拒绝推断，要求显式指定（不猜）', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-multins-'))
  try {
    const runsDir = join(root, 'agent-runs')
    for (const ns of ['loc-020-r1', 'loc-022-r1']) {
      mkdirSync(join(runsDir, ns), { recursive: true })
      writeFileSync(
        join(runsDir, ns, 'run.json'),
        JSON.stringify({ run_id: ns, env_resources: { plugin_namespace: ns, dev_dsh_port: 9527 } }),
      )
    }
    const result = spawnSync(process.execPath, [scriptPath, 'start'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: fakeDsh(root),
        VWF_DEV_DSH_HOME: join(root, 'dev-home'),
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
        VWF_RUNS_DIR: runsDir,
      }),
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /有多个 Run（loc-020-r1、loc-022-r1）/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('start：.agent-runs 下唯一 Run 可推断命名空间；非法的 --task 直接拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-infer-'))
  try {
    const runsDir = join(root, 'agent-runs')
    mkdirSync(join(runsDir, 'loc-020-r1'), { recursive: true })
    writeFileSync(
      join(runsDir, 'loc-020-r1', 'run.json'),
      JSON.stringify({ run_id: 'loc-020-r1', env_resources: { plugin_namespace: 'loc-020-r1' } }),
    )
    const env = baseEnv({
      VWF_DEV_DSH_BIN: fakeDsh(root),
      VWF_DEV_DSH_HOME: join(root, 'dev-home'),
      VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      VWF_RUNS_DIR: runsDir,
    })
    const inferred = spawnSync(process.execPath, [scriptPath, 'start'], { encoding: 'utf8', env })
    assert.equal(inferred.status, 0, inferred.stderr)
    assert.match(inferred.stdout, /插件注册名请用 loc-020-r1-vwf-/)

    const illegal = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'Not A Name'], {
      encoding: 'utf8',
      env,
    })
    assert.notEqual(illegal.status, 0)
    assert.match(illegal.stderr, /非法任务命名空间/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('端口被其他进程占用 → 报错并指名占用者，不自动改端口', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-portbusy-'))
  try {
    const devHome = join(root, 'dev-home')
    const productHome = join(root, 'product-home')
    const lsofPath = fakeLsof(root, {
      listenLines: `p${process.pid}\\ncpostgres\\nf19\\nn127.0.0.1:${TEST_PORT}\\n`,
    })
    const result = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: fakeDsh(root),
        VWF_DEV_LSOF_BIN: lsofPath,
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: productHome,
      }),
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, new RegExp(`端口 ${TEST_PORT} 已被占用`))
    assert.match(result.stderr, /postgres/)
    assert.match(result.stderr, /不会自动改用其他端口/)
    assert.equal(existsSync(join(devHome, '.vwf-active-task.json')), false, '冲突时不得登记激活')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('端口上已是本开发 Home 的实例 → 复用不重启，仅登记本任务', {
  skip: process.platform === 'win32',
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-reuse-'))
  let fakePid = null
  try {
    const devHome = join(root, 'dev-home')
    mkdirSync(devHome)
    const canonical = realpathSync(devHome)
    const fakePidPath = join(root, 'fake.pid')
    const lsofPath = fakeLsof(root, {
      listenLines: 'LISTEN_PLACEHOLDER',
      homeFiles: `pFAKEPID\\ncnode\\nf20\\nn${canonical}/profiles/web/cordis.yml\\nf21\\nn${canonical}/profiles/web/package.json\\n`,
    })
    // 用一个真实的存活子进程充当「已在运行的开发 DSH」。
    // `exec` 让记录的 PID 就是 sleep 本身（无 shell 包装），detached 让它自成进程组——
    // 与 dev-plugin 的 `kill(-pid)` 语义一致，且不会误伤测试进程组。
    const holder = spawn('/bin/sh', ['-c', `echo $$ > '${fakePidPath}'; exec /bin/sleep 30`], { detached: true })
    await waitForFile(fakePidPath)
    fakePid = Number(readFileSync(fakePidPath, 'utf8').trim())
    const listen = `p${fakePid}\\ncnode\\nf19\\nn127.0.0.1:${TEST_PORT}\\n`
    writeFileSync(
      lsofPath,
      `#!/bin/sh
case "$*" in
  *-iTCP*) printf '${listen}' ;;
  *) printf 'p${fakePid}\\ncnode\\nf20\\nn${canonical}/profiles/web/cordis.yml\\nf21\\nn${canonical}/profiles/web/package.json\\n' ;;
esac
`,
    )
    // 不写 pidFile：实例已在跑但没登记 → start 应「发现并接管」，补写 pidFile（收口停机依赖它）
    const result = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: fakeDsh(root),
        VWF_DEV_LSOF_BIN: lsofPath,
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /无需重复启动/)
    assert.equal(Number(readFileSync(join(devHome, '.vwf-dev-dsh.pid'), 'utf8').trim()), fakePid, '发现接管必须补写 pidFile')
    const ledger = JSON.parse(readFileSync(join(devHome, '.vwf-active-task.json'), 'utf8'))
    assert.equal(ledger.current.namespace, 'loc-020-r1')
    assert.equal(ledger.current.pid, fakePid)
  } finally {
    if (fakePid) {
      try { process.kill(-fakePid, 'SIGTERM') } catch { try { process.kill(fakePid, 'SIGTERM') } catch { /* 已退出 */ } }
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('单激活纪律：不在旧插件可能仍激活的情况下启动新任务（不静默接管）', {
  skip: process.platform === 'win32',
}, async () => {
  const ctx = await setupSwitchScene('vwf-dev-plugin-switch-')
  try {
    const result = await spawnSwitch(ctx, 'loc-020-r1')
    const ledger = JSON.parse(readFileSync(join(ctx.devHome, '.vwf-active-task.json'), 'utf8'))
    if (result.status === 0) {
      // 成功切换：必须明确提示停掉了谁、现在跑的是谁，且登记已换成本任务
      assert.match(result.stdout, /已停掉上一个任务（loc-022-r1）的插件，并切换到 loc-020-r1/)
      assert.match(result.stdout, /现在 127\.0\.0\.1:19527 上没有任何插件在激活/)
      assert.equal(ledger.current.namespace, 'loc-020-r1')
    } else {
      // 停不掉时：必须拒绝并给出原因，且**不得**把本任务登记为激活（否则就是静默接管）
      assert.match(result.stderr, /无法停掉上一个任务（loc-022-r1）的插件/)
      assert.match(result.stderr, /不会在旧插件仍激活的情况下启动新任务/)
      assert.equal(ledger.current.namespace, 'loc-022-r1', '拒绝态不得改动激活登记')
    }
  } finally {
    ctx.cleanup()
  }
})

test('单激活纪律：切换成功路径（需平台允许跨进程信号）', {
  skip: process.platform === 'win32' ? 'Windows 不适用' : false,
}, async (t) => {
  // 能力探测须在测试体内做（skip 选项只能同步求值，而探测必须异步轮询：
  // 同步忙等会阻塞事件循环导致子进程无法被回收，探针永远误判「信号不可用」）
  if (!(await signalsSupported())) {
    return t.skip('本环境禁止跨进程信号（kill 不生效），切换成功路径改由人工 UAT 覆盖')
  }
  const ctx = await setupSwitchScene('vwf-dev-plugin-switch-ok-')
  try {
    const result = await spawnSwitch(ctx, 'loc-020-r1')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /已停掉上一个任务（loc-022-r1）的插件，并切换到 loc-020-r1/)
    assert.equal(isRunning(ctx.fakePid), false, '上一个任务的开发环境进程应已被停掉')
    const ledger = JSON.parse(readFileSync(join(ctx.devHome, '.vwf-active-task.json'), 'utf8'))
    assert.equal(ledger.current.namespace, 'loc-020-r1')
  } finally {
    ctx.cleanup()
  }
})

test('开发 DSH 在非固定端口上运行 → 拒绝启动，避免出现第二个实例', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-wrongport-'))
  let fakePid = null
  try {
    const devHome = join(root, 'dev-home')
    mkdirSync(devHome)
    const canonical = realpathSync(devHome)
    const fakePidPath = join(root, 'fake.pid')
    const holder = spawn(
      process.execPath,
      ['-e', "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000)", fakePidPath],
      { detached: true },
    )
    return waitForFile(fakePidPath).then(() => {
      fakePid = Number(readFileSync(fakePidPath, 'utf8').trim())
      // 实例在别的端口（49248）上，而固定端口 19527 空闲
      const lsofPath = fakeLsof(root, {
        listenLines: `p${fakePid}\\ncnode\\nf19\\nn127.0.0.1:49248\\n`,
        homeFiles: `p${fakePid}\\ncnode\\nf20\\nn${join(canonical, 'profiles', 'web', 'cordis.yml')}\\nf21\\nn${join(canonical, 'profiles', 'web', 'package.json')}\\n`,
      })
      const result = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
        encoding: 'utf8',
        env: baseEnv({
          VWF_DEV_DSH_BIN: fakeDsh(root, { marker: join(root, 'spawned') }),
          VWF_DEV_LSOF_BIN: lsofPath,
          VWF_DEV_DSH_HOME: devHome,
          VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
        }),
      })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /未运行在固定端口 19527/)
      assert.match(result.stderr, /stop --all/)
      assert.equal(existsSync(join(root, 'spawned')), false, '不得再起第二个实例')
    }).finally(() => {
      if (fakePid && isRunning(fakePid)) {
        try { process.kill(-fakePid, 'SIGKILL') } catch { try { process.kill(fakePid, 'SIGKILL') } catch { /* 已退出 */ } }
      }
      rmSync(root, { recursive: true, force: true })
    })
  } catch (error) {
    if (fakePid && isRunning(fakePid)) {
      try { process.kill(-fakePid, 'SIGKILL') } catch { /* 已退出 */ }
    }
    rmSync(root, { recursive: true, force: true })
    throw error
  }
})

test('stop --all：停掉开发实例、清理 pid 登记与激活登记（等待真正退出）', {
  skip: process.platform === 'win32' ? 'Windows 不适用' : false,
}, async (t) => {
  if (!(await signalsSupported())) {
    return t.skip('本环境禁止跨进程信号（kill 不生效），无法验证真实停机')
  }
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-stopall-'))
  const devHome = join(root, 'dev-home')
  mkdirSync(devHome)
  const canonical = realpathSync(devHome)
  const fakePidPath = join(root, 'fake.pid')
  const holder = spawn('/bin/sh', ['-c', `echo $$ > '${fakePidPath}'; exec /bin/sleep 30`], { detached: true })
  let fakePid = null
  try {
    await waitForFile(fakePidPath)
    fakePid = Number(readFileSync(fakePidPath, 'utf8').trim())
    const lsofPath = fakeLsof(root, {
      listenLines: `p${fakePid}\\ncnode\\nf19\\nn127.0.0.1:${TEST_PORT}\\n`,
      homeFiles: `p${fakePid}\\ncnode\\nf20\\nn${canonical}/profiles/web/cordis.yml\\nf21\\nn${canonical}/profiles/web/package.json\\n`,
    })
    writeFileSync(join(devHome, '.vwf-dev-dsh.pid'), `${fakePid}\n`)
    writeFileSync(
      join(devHome, '.vwf-active-task.json'),
      JSON.stringify({
        current: { namespace: 'loc-020-r1', plugin_name: 'loc-020-r1-vwf-deadbeef0000', pid: fakePid, port: Number(TEST_PORT), activated_at: '2026-09-13T11:00:00.000Z' },
        releases: [],
      }, null, 2),
    )

    const result = await new Promise((resolveResult) => {
      const child = spawn(process.execPath, [scriptPath, 'stop', '--all'], {
        env: baseEnv({
          VWF_DEV_DSH_BIN: fakeDsh(root),
          VWF_DEV_LSOF_BIN: lsofPath,
          VWF_DEV_DSH_HOME: devHome,
          VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
        }),
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => { stdout += d })
      child.stderr.on('data', (d) => { stderr += d })
      child.once('exit', (code) => resolveResult({ status: code ?? 1, stdout, stderr }))
      child.once('error', (error) => resolveResult({ status: 1, stdout, stderr: String(error) }))
    })

    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /开发 DSH 已停止/)
    assert.equal(isRunning(fakePid), false, '开发实例应已被停掉')
    assert.equal(existsSync(join(devHome, '.vwf-dev-dsh.pid')), false, 'pid 登记应被清理')
    const ledger = JSON.parse(readFileSync(join(devHome, '.vwf-active-task.json'), 'utf8'))
    assert.equal(ledger.current, null, '激活登记应清空')
  } finally {
    // 与 setupSwitchScene.cleanup 同口径：失败路径也要兜底杀掉 holder，
    // 否则残留的 `sleep 30` 会拖住 node 退出（默认 stdio 为 pipe 时更明显）
    if (isRunning(fakePid)) {
      try { process.kill(-fakePid, 'SIGKILL') } catch { try { process.kill(fakePid, 'SIGKILL') } catch { /* 已退出 */ } }
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('stop --task：登记「已停用注销」；--unresolved 如实记录停用未完成', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-stop-'))
  try {
    const devHome = join(root, 'dev-home')
    mkdirSync(devHome)
    const env = baseEnv({
      VWF_DEV_DSH_BIN: fakeDsh(root),
      VWF_DEV_LSOF_BIN: fakeLsof(root),
      VWF_DEV_DSH_HOME: devHome,
      VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
    })
    const ok = spawnSync(process.execPath, [scriptPath, 'stop', '--task', 'loc-020-r1'], { encoding: 'utf8', env })
    assert.equal(ok.status, 0, ok.stderr)
    let ledger = JSON.parse(readFileSync(join(devHome, '.vwf-active-task.json'), 'utf8'))
    assert.equal(ledger.releases[0].namespace, 'loc-020-r1')
    assert.equal(ledger.releases[0].unresolved, null)

    const unresolved = spawnSync(
      process.execPath,
      [scriptPath, 'stop', '--task', 'loc-020-r2', '--unresolved', '归属会话已消失'],
      { encoding: 'utf8', env },
    )
    assert.equal(unresolved.status, 0, unresolved.stderr)
    assert.match(unresolved.stdout, /停用未完成/)
    ledger = JSON.parse(readFileSync(join(devHome, '.vwf-active-task.json'), 'utf8'))
    assert.equal(ledger.releases.find((r) => r.namespace === 'loc-020-r2').unresolved, '归属会话已消失')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stop --all：正式组合包存在且当前无 stamp 时仍先停机，不被构建/版本校验阻断', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-stopall-nostamp-'))
  try {
    const { tempRepo, tempScriptPath } = createIsolatedRepoRoot(root, 'repo')
    rmSync(join(tempRepo, 'packages', 'dsh-visual-workflow', 'dist', '.src-stamp.json'), { force: true })
    const devHome = join(root, 'dev-home')
    const profileDir = join(devHome, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(
      join(profileDir, 'package.json'),
      JSON.stringify({ dependencies: { 'dsh-visual-workflow': 'file:local' } }, null, 2),
    )
    const result = spawnSync(process.execPath, [tempScriptPath, 'stop', '--all'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /未停止|开发 DSH 已停止/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stop --task：已有激活登记时保留原插件名称，不依赖当前 stamp 或构建校验', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-stop-nostamp-'))
  try {
    const { tempRepo, tempScriptPath } = createIsolatedRepoRoot(root, 'repo')
    rmSync(join(tempRepo, 'packages', 'dsh-visual-workflow', 'dist', '.src-stamp.json'), { force: true })
    const devHome = join(root, 'dev-home')
    const profileDir = join(devHome, 'profiles', 'web')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(
      join(profileDir, 'package.json'),
      JSON.stringify({ dependencies: { 'dsh-visual-workflow': 'file:local' } }, null, 2),
    )
    writeFileSync(
      join(devHome, '.vwf-active-task.json'),
      JSON.stringify({
        current: {
          namespace: 'loc-020-r1',
          plugin_name: 'loc-020-r1-vwf-keep12345678',
          pid: 1,
          port: Number(TEST_PORT),
          activated_at: '2026-09-13T11:00:00.000Z',
        },
        releases: [],
      }, null, 2),
    )
    const result = spawnSync(process.execPath, [tempScriptPath, 'stop', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    const ledger = JSON.parse(readFileSync(join(devHome, '.vwf-active-task.json'), 'utf8'))
    assert.equal(ledger.current, null)
    assert.equal(ledger.releases[0].namespace, 'loc-020-r1')
    assert.equal(ledger.releases[0].plugin_name, 'loc-020-r1-vwf-keep12345678')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stop --task：全新命名空间且无 dist 时沿用自动构建流程再写入停用登记', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-stop-fresh-nodist-'))
  try {
    const { tempRepo, tempScriptPath } = createIsolatedRepoRoot(root, 'repo')
    const distDir = join(tempRepo, 'packages', 'dsh-visual-workflow', 'dist')
    rmSync(distDir, { recursive: true, force: true })
    const devHome = join(root, 'dev-home')
    mkdirSync(devHome, { recursive: true })
    const result = spawnSync(process.execPath, [tempScriptPath, 'stop', '--task', 'loc-020-fresh'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(join(distDir, '.src-stamp.json')), true, '首次 stop --task 应触发自动构建')
    const ledger = JSON.parse(readFileSync(join(devHome, '.vwf-active-task.json'), 'utf8'))
    const release = ledger.releases.find((r) => r.namespace === 'loc-020-fresh')
    assert.ok(release, '必须写入停用登记')
    assert.match(release.plugin_name, /^loc-020-fresh-vwf-[0-9a-f]{12}$/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('发现多个同一开发 Home 的 DSH 时停止启动（单实例布局下不应出现）', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-multiple-'))
  try {
    const devHome = join(root, 'dev-home')
    const lsofPath = fakeLsof(root, {
      listenLines: `p${process.pid}\\ncnode\\nf19\\nn127.0.0.1:53202\\np${process.ppid}\\ncnode\\nf19\\nn127.0.0.1:57160\\n`,
      homeFiles: `n${join(devHome, 'profiles', 'web', 'cordis.yml')}\\nn${join(devHome, 'profiles', 'web', 'package.json')}\\n`,
    })
    const result = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: fakeDsh(root, { marker: join(root, 'spawned') }),
        VWF_DEV_LSOF_BIN: lsofPath,
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /检测到多个使用开发 Home 的 DSH/)
    assert.equal(existsSync(join(root, 'spawned')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('PID 文件指向非开发 DSH 进程时不复用，重新启动', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-stale-pid-'))
  try {
    const markerPath = join(root, 'spawned')
    const devHome = join(root, 'dev-home')
    mkdirSync(devHome)
    writeFileSync(join(devHome, '.vwf-dev-dsh.pid'), `${process.pid}\n`)
    const result = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: fakeDsh(root, { marker: markerPath }),
        VWF_DEV_LSOF_BIN: fakeLsof(root),
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /已启动开发 DSH（固定端口 19527/)
    assert.equal(existsSync(markerPath), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('开发 Home 为产品 Home 的符号链接时拒绝启动', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-symlink-'))
  try {
    const productHome = join(root, 'product-home')
    const devHome = join(root, 'dev-home-link')
    mkdirSync(productHome)
    symlinkSync(productHome, devHome, 'dir')
    const result = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: fakeDsh(root),
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: productHome,
      }),
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /相同/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status：给出固定端口、本任务命名空间与插件注册名，并重建开发态动态产物', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-status-'))
  try {
    const devHome = join(root, 'dev-home')
    const result = spawnSync(process.execPath, [scriptPath, 'status', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /固定端口：19527（唯一开发入口；不自动漂移）/)
    assert.match(result.stdout, /本任务命名空间：loc-020-r1/)
    assert.match(result.stdout, /本任务插件注册名：loc-020-r1-vwf-/)
    assert.match(result.stdout, /本任务插件停用登记：未登记/)

    const pluginRoot = join(dirname(dirname(scriptPath)), 'packages', 'dsh-visual-workflow')
    assert.equal(existsSync(join(pluginRoot, 'dist', 'dynamic', 'host.js')), true)
    assert.equal(existsSync(join(pluginRoot, 'dist', 'dynamic', 'client.js')), true)
    const stamp = JSON.parse(readFileSync(join(pluginRoot, 'dist', '.src-stamp.json'), 'utf8'))
    assert.match(stamp.jointHash, /^[0-9a-f]{12}$/)
    assert.match(result.stdout, new RegExp(`插件注册名：loc-020-r1-vwf-${stamp.jointHash}`))
    assert.ok(readFileSync(join(pluginRoot, 'dist', 'dynamic', 'host.js'), 'utf8').includes(stamp.jointHash))
    assert.ok(readFileSync(join(pluginRoot, 'dist', 'dynamic', 'client.js'), 'utf8').includes(stamp.jointHash))
    const kernel = join(devHome, 'visual-workflow', 'validate-core.cjs')
    assert.equal(existsSync(kernel), false, '内核只信插件 dist，不再向开发 Home 复制')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('status：提示登记表中当前激活的任务，并在本任务被登记注销后如实显示', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-ledger-'))
  try {
    const devHome = join(root, 'dev-home')
    mkdirSync(devHome)
    writeFileSync(
      join(devHome, '.vwf-active-task.json'),
      JSON.stringify({
        current: { namespace: 'loc-022-r1', plugin_name: 'loc-022-r1-vwf-deadbeef0000', pid: 1, port: 9527, activated_at: '2026-09-13T11:00:00.000Z' },
        releases: [{ namespace: 'loc-020-r1', released_at: '2026-09-13T12:00:00.000Z', unresolved: null }],
      }, null, 2),
    )
    const result = spawnSync(process.execPath, [scriptPath, 'status', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_LSOF_BIN: fakeLsof(root),
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /登记表中当前激活的任务：loc-022-r1/)
    assert.match(result.stdout, /⚠️ 登记表中激活的是 loc-022-r1/)
    assert.match(result.stdout, /本任务插件停用登记：已登记停用注销（2026-09-13T12:00:00.000Z）/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function npmCmdShimContent(relTarget, { version = '8', extraLines = [], nodeFlags = '', execPrefix = '' } = {}) {
  const flagPart = nodeFlags ? ` ${nodeFlags} ` : '  '
  const isV9 = String(version) === '9'
  const elseLines = isV9
    ? ['  SET "_prog=node"']
    : ['  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%']
  const pathextPart = isV9 ? 'set PATHEXT=%PATHEXT:;.JS;=;% & ' : ''
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    ...extraLines,
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    ...elseLines,
    ')',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${pathextPart}${execPrefix}"%_prog%"${flagPart}"%dp0%\\${relTarget}" %*`,
    '',
  ].join('\r\n')
}

function writeNpmMultiEntryFixture(dir, name, relTarget, shimOpts = {}) {
  const posixPath = join(dir, name)
  const cmdPath = join(dir, `${name}.cmd`)
  const ps1Path = join(dir, `${name}.ps1`)
  writeFileSync(posixPath, `#!/bin/sh\necho "POSIX shim should not run on Windows" >&2\nexit 99\n`)
  writeFileSync(cmdPath, npmCmdShimContent(relTarget, shimOpts))
  writeFileSync(ps1Path, `# PowerShell shim placeholder\nexit 98\n`)
  return { posixPath, cmdPath, ps1Path }
}

function withEnvOverride(env, targetKey, value) {
  const next = { ...env }
  const lower = targetKey.toLowerCase()
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === lower) delete next[key]
  }
  if (value !== undefined) next[targetKey] = value
  return next
}

function withPrependedPath(env, firstDir) {
  let existing = ''
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path' && typeof env[key] === 'string') {
      existing = env[key]
    }
  }
  return withEnvOverride(env, 'PATH', existing ? `${firstDir};${existing}` : firstDir)
}

function createDistinctNodeExe(destPath) {
  try {
    linkSync(process.execPath, destPath)
  } catch {
    copyFileSync(process.execPath, destPath)
  }
}

/** 构造完全隔离的临时 repoRoot，验证 dev-plugin.mjs start 真实将 repoRoot 作为 cwd 传入 prepareSpawn。 */
function createIsolatedRepoRoot(parentDir, name = 'temp repo root') {
  const tempRepo = join(parentDir, name)
  const scriptsDir = join(tempRepo, 'scripts')
  const pluginSrcDir = join(tempRepo, 'packages', 'dsh-visual-workflow', 'src')
  const pluginScriptsDir = join(tempRepo, 'packages', 'dsh-visual-workflow', 'scripts')
  const rolesDir = join(tempRepo, 'dsh', 'roles')
  const schemaDir = join(tempRepo, 'docs', 'design', 'node-isolation')
  for (const d of [scriptsDir, pluginSrcDir, pluginScriptsDir, rolesDir, schemaDir]) {
    mkdirSync(d, { recursive: true })
  }
  const realScriptsDir = dirname(scriptPath)
  copyFileSync(scriptPath, join(scriptsDir, 'dev-plugin.mjs'))
  copyFileSync(join(realScriptsDir, 'workspace-paths.mjs'), join(scriptsDir, 'workspace-paths.mjs'))
  copyFileSync(join(realScriptsDir, 'vwf-build-stamp.mjs'), join(scriptsDir, 'vwf-build-stamp.mjs'))
  for (const rel of [
    'scripts/role-library.cjs',
    'scripts/node-provider-core.cjs',
    'scripts/node-provider-routes.mjs',
    'scripts/node-isolation-host-client.cjs',
    'scripts/node-isolation-host.mjs',
    'scripts/node-isolation.mjs',
    'scripts/node-isolation-launcher.mjs',
    'scripts/workspace-isolation.mjs',
    'scripts/workspace-isolation-host-helpers.mjs',
    'scripts/cwf-validate.mjs',
    'dsh/roles/builtin-roles.json',
    'docs/design/node-isolation/schema.json',
    'packages/dsh-visual-workflow/package.json',
    'packages/dsh-visual-workflow/src/host.js',
    'packages/dsh-visual-workflow/src/client.js',
    'packages/dsh-visual-workflow/src/node-provider-worker.mjs',
    'packages/dsh-visual-workflow/src/node-provider-loopback-proxy.mjs',
    'packages/dsh-visual-workflow/src/structured-output.mjs',
  ]) {
    writeFileSync(join(tempRepo, rel), '{}')
  }
  writeFileSync(
    join(pluginScriptsDir, 'build-bundle.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeJointHash } from '../../../scripts/vwf-build-stamp.mjs'
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const dist = join(root, 'dist')
mkdirSync(join(dist, 'dynamic'), { recursive: true })
const stamp = { repoRoot: createHash('sha256').update(dirname(dirname(root))).digest('hex') }
stamp.jointHash = computeJointHash(stamp)
writeFileSync(join(dist, '.src-stamp.json'), JSON.stringify(stamp, null, 2) + '\\n')
for (const name of ['host.js', 'client.js']) {
  writeFileSync(join(dist, 'dynamic', name), 'const EXPECTED_JOINT_HASH = ' + JSON.stringify(stamp.jointHash) + ';\\nreturn{};\\n')
}
`,
  )
  const distDir = join(tempRepo, 'packages', 'dsh-visual-workflow', 'dist')
  mkdirSync(join(distDir, 'dynamic'), { recursive: true })
  const stamp = { repoRoot: computeJointHash({ repoRoot: 'isolated' }) }
  stamp.jointHash = computeJointHash(stamp)
  writeFileSync(join(distDir, '.src-stamp.json'), JSON.stringify(stamp, null, 2) + '\n')
  for (const name of ['host.js', 'client.js']) {
    writeFileSync(join(distDir, 'dynamic', name), `const EXPECTED_JOINT_HASH = ${JSON.stringify(stamp.jointHash)};\nreturn{};\n`)
  }
  return { tempRepo, tempScriptPath: join(scriptsDir, 'dev-plugin.mjs') }
}

test('Windows 命令解析与 Node 垫片解包（跨平台单元测试：macOS/Linux/Windows 均运行）', () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-win-unit-'))
  try {
    const spacedDir = join(root, 'npm bin with space')
    const v9Dir = join(root, 'npm v9 bin with space')
    const pkgDir = join(root, 'pkg lib')
    const posixOnlyDir = join(root, 'posix only')
    const emptyCwdDir = join(root, 'empty cwd')
    const cwdNodeDir = join(root, 'cwd with node')
    const cwdCmdBlockDir = join(root, 'cwd with node cmd')
    const pathNodeDir = join(root, 'custom path node')
    const jsShadowDir = join(root, 'js shadow')
    const cmdNodeDir = join(root, 'cmd node wrapper')
    const explicitNodeDir = join(root, 'explicit node dir')
    for (const d of [
      spacedDir, v9Dir, pkgDir, posixOnlyDir, emptyCwdDir,
      cwdNodeDir, cwdCmdBlockDir, pathNodeDir, jsShadowDir, cmdNodeDir, explicitNodeDir,
    ]) {
      mkdirSync(d, { recursive: true })
    }

    const entryJs = join(pkgDir, 'bin.js')
    writeFileSync(entryJs, '// fake dsh entry\n')

    // 完整 npm 三件套（v8 与 v9.0.2）：同目录同时存在无扩展 POSIX `dsh`、`dsh.cmd`、`dsh.ps1`，
    // 并放一个同名目录 `dsh.exe` 验证 isExistingFile 绝不误命中目录。
    const { posixPath, cmdPath } = writeNpmMultiEntryFixture(
      spacedDir,
      'dsh',
      '..\\pkg lib\\bin.js',
      { version: '8' },
    )
    const { posixPath: v9PosixPath, cmdPath: v9CmdPath } = writeNpmMultiEntryFixture(
      v9Dir,
      'dsh',
      '..\\pkg lib\\bin.js',
      { version: '9' },
    )
    mkdirSync(join(spacedDir, 'dsh.exe'))
    writeFileSync(join(posixOnlyDir, 'dsh'), '#!/bin/sh\nexit 99\n')

    // 1) A1-R2 #1：带路径无扩展名即便同名 POSIX 文件存在，仍优先按 PATHEXT 命中 dsh.cmd
    assert.equal(
      resolveWindowsCommand(posixPath, { env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      cmdPath,
    )
    // 裸名按大小写不敏感的 Path / PathExt 查找，并跳过仅含 POSIX 脚本的前置目录
    assert.equal(
      resolveWindowsCommand('dsh', {
        env: { Path: `${posixOnlyDir};"${spacedDir}"`, PathExt: '.COM;.EXE;.BAT;.CMD' },
      }),
      cmdPath,
    )
    // 裸名配合 cwd：未设 NoDefaultCurrentDirectoryInExePath 时 cwd 优先于 PATH；设置（含空串）后跳过 cwd
    const cwdDshCmd = join(cwdNodeDir, 'dsh.cmd')
    writeFileSync(cwdDshCmd, '@echo off\r\n')
    assert.equal(
      resolveWindowsCommand('dsh', {
        env: { PATH: spacedDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        cwd: cwdNodeDir,
      }),
      cwdDshCmd,
    )
    for (const flagVal of ['1', '']) {
      assert.equal(
        resolveWindowsCommand('dsh', {
          env: {
            PATH: spacedDir,
            PATHEXT: '.COM;.EXE;.BAT;.CMD',
            NoDefaultCurrentDirectoryInExePath: flagVal,
          },
          cwd: cwdNodeDir,
        }),
        cmdPath,
      )
    }
    // 精确遵守 PATHEXT 顺序（.CMD 在 .EXE 之前时优先 .cmd）
    const toolExe = join(spacedDir, 'tool.exe')
    const toolCmd = join(spacedDir, 'tool.cmd')
    writeFileSync(toolExe, '')
    writeFileSync(toolCmd, '@echo off\r\n')
    assert.equal(
      resolveWindowsCommand(join(spacedDir, 'tool'), { env: { PATHEXT: '.CMD;.EXE;.BAT' } }),
      toolCmd,
    )
    assert.equal(
      resolveWindowsCommand(join(spacedDir, 'tool'), { env: { PATHEXT: '.EXE;.CMD;.BAT' } }),
      toolExe,
    )
    // 带点号但后缀不在 PATHEXT 中的名称仍探测 PATHEXT
    const dottedCmd = join(spacedDir, 'my.tool.cmd')
    writeFileSync(dottedCmd, '@echo off\r\n')
    assert.equal(
      resolveWindowsCommand(join(spacedDir, 'my.tool'), { env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      dottedCmd,
    )
    // 已有 PATHEXT 扩展名：带路径原样返回；裸名按 PATH 定位文件
    assert.equal(resolveWindowsCommand(cmdPath, { env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' } }), cmdPath)
    assert.equal(
      resolveWindowsCommand('dsh.cmd', { env: { PATH: spacedDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      cmdPath,
    )

    // 2) A1-R2 #2 & A1-R3 #1/#2：npm cmd-shim (v8.0.0 & v9.0.2) 运行时选择与 cwd/NoDefaultCurrentDirectoryInExePath 语义
    const siblingNodeExe = join(spacedDir, 'node.exe')
    const v9SiblingNodeExe = join(v9Dir, 'node.exe')
    const cwdNodeExe = join(cwdNodeDir, 'node.exe')
    const pathNodeExe = join(pathNodeDir, 'node.exe')
    writeFileSync(cwdNodeExe, '')
    writeFileSync(pathNodeExe, '')
    writeFileSync(join(cwdCmdBlockDir, 'node.cmd'), '@echo off\r\n')
    writeFileSync(join(jsShadowDir, 'node.js'), '')
    writeFileSync(join(cmdNodeDir, 'node.cmd'), '@echo off\r\n')
    writeFileSync(join(posixOnlyDir, 'node'), '#!/bin/sh\n')

    // 2a) 未设 NoDefaultCurrentDirectoryInExePath 且未传 cwd → 无法证明等价，必须 fail closed 返回 null 回退 cmd.exe
    for (const [label, targetPosix, targetCmd] of [
      ['v8', posixPath, cmdPath],
      ['v9.0.2', v9PosixPath, v9CmdPath],
    ]) {
      const envNoFlag = { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' }
      assert.equal(resolveWindowsNodeShim(targetCmd, { env: envNoFlag }), null, `${label} 缺 cwd 必须 fail closed`)
      const noCwdSpec = prepareSpawn(targetPosix, ['web', '--port', '9527'], {
        platform: 'win32',
        env: envNoFlag,
      })
      assert.equal(noCwdSpec.command, 'C:\\Windows\\System32\\cmd.exe')
      assert.deepEqual(noCwdSpec.args.slice(0, 3), ['/d', '/s', '/c'])
      assert.equal(noCwdSpec.options.windowsVerbatimArguments, true)
    }

    // 2b) cwd vs PATH 优先级（v8 与 v9.0.2 均验证）：
    //     - 未设 NoDefaultCurrentDirectoryInExePath 时优先选 cwd\node.exe；
    //     - 设置 NoDefaultCurrentDirectoryInExePath（'1' 与空串 ''）时跳过 cwd 选 PATH\node.exe；
    //     - cwd 中存在 node.cmd 阻塞 PATH\node.exe 时必须 fail closed（返回 null，绝不跳过 cwd\node.cmd）！
    for (const [label, targetPosix, targetCmd] of [
      ['v8', posixPath, cmdPath],
      ['v9.0.2', v9PosixPath, v9CmdPath],
    ]) {
      const baseWinEnv = { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'cmd.exe' }
      const cwdSpec = prepareSpawn(targetPosix, ['web', '--port', '9527'], {
        platform: 'win32',
        env: baseWinEnv,
        cwd: cwdNodeDir,
      })
      assert.deepEqual(cwdSpec, {
        command: cwdNodeExe,
        args: [entryJs, 'web', '--port', '9527'],
        options: {},
      }, `${label} 未设 NoDefaultCurrentDirectoryInExePath 时必须先选 cwd\\node.exe`)
      assert.notEqual(cwdSpec.command, process.execPath)

      for (const flagVal of ['1', '']) {
        const skipCwdEnv = { ...baseWinEnv, NoDefaultCurrentDirectoryInExePath: flagVal }
        const pathSpec = prepareSpawn(targetPosix, ['web', '--port', '9527'], {
          platform: 'win32',
          env: skipCwdEnv,
          cwd: cwdNodeDir,
        })
        assert.deepEqual(pathSpec, {
          command: pathNodeExe,
          args: [entryJs, 'web', '--port', '9527'],
          options: {},
        }, `${label} NoDefaultCurrentDirectoryInExePath=${JSON.stringify(flagVal)} 必须跳过 cwd 选 PATH\\node.exe`)
        // 设置 NoDefaultCurrentDirectoryInExePath 后即便省略 cwd 也可安全解析 PATH\node.exe
        assert.deepEqual(
          resolveWindowsNodeShim(targetCmd, { env: skipCwdEnv }),
          { command: pathNodeExe, args: [entryJs] },
        )
      }

      // cwd\node.cmd 在 PATH\node.exe 之前 → 首命中非 .exe/.com → fail closed 返回 null
      assert.equal(
        resolveWindowsNodeShim(targetCmd, { env: baseWinEnv, cwd: cwdCmdBlockDir }),
        null,
        `${label} cwd\\node.cmd 必须阻塞解包，不可跳过选 PATH\\node.exe`,
      )
      const blockedSpec = prepareSpawn(targetPosix, ['web'], {
        platform: 'win32',
        env: baseWinEnv,
        cwd: cwdCmdBlockDir,
      })
      assert.equal(blockedSpec.command, 'cmd.exe')
      assert.equal(blockedSpec.options.windowsVerbatimArguments, true)
    }

    // 2c) cmd-shim@9.0.2 vs cmd-shim@8.0.0 的 PATHEXT `;.JS;` 语义差异：
    //     - v9.0.2 在 endLocal 之后执行 `set PATHEXT=%PATHEXT:;.JS;=;%`，故跳过前置 jsShadowDir\node.js 命中 pathNodeExe，
    //       且在 options.env 中将 PATHEXT 的 `;.JS;` 剥离传给子进程；
    //     - v8.0.0 的 SET PATHEXT 在 SETLOCAL 内，endLocal 已恢复原 PATHEXT，故前置 jsShadowDir\node.js 被首命中并 fail closed。
    const pathextWithJs = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'
    const pathextStripped = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JSE;.WSF;.WSH;.MSC'
    const jsEnv = { PATH: `${jsShadowDir};${pathNodeDir}`, PATHEXT: pathextWithJs, ComSpec: 'cmd.exe' }
    const v9JsSpec = prepareSpawn(v9PosixPath, ['web', '--port', '9527'], {
      platform: 'win32',
      env: jsEnv,
      cwd: emptyCwdDir,
    })
    assert.equal(v9JsSpec.command, pathNodeExe)
    assert.deepEqual(v9JsSpec.args, [entryJs, 'web', '--port', '9527'])
    assert.equal(v9JsSpec.options.env.PATHEXT, pathextStripped)
    assert.equal(
      resolveWindowsNodeShim(cmdPath, { env: jsEnv, cwd: emptyCwdDir }),
      null,
      'v8.0.0 endLocal 恢复 ;.JS; 后前置 node.js 必须 fail closed 回退 cmd.exe',
    )

    // 2d) 无同目录 node.exe 且 cwd/PATH 无法解析真实 node.exe（空 PATH / 仅有 node.cmd / 仅有 POSIX node）→ 返回 null 并退回 cmd.exe
    for (const emptyEnv of [
      { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      { PATH: cmdNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      { PATH: posixOnlyDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    ]) {
      assert.equal(resolveWindowsNodeShim(cmdPath, { env: emptyEnv, cwd: emptyCwdDir }), null)
      assert.equal(resolveWindowsNodeShim(v9CmdPath, { env: emptyEnv, cwd: emptyCwdDir }), null)
      const fallback = prepareSpawn(v9PosixPath, ['web', '--port', '9527'], {
        platform: 'win32',
        env: emptyEnv,
        cwd: emptyCwdDir,
      })
      assert.equal(fallback.command, 'C:\\Windows\\System32\\cmd.exe')
      assert.deepEqual(fallback.args.slice(0, 3), ['/d', '/s', '/c'])
      assert.equal(fallback.options.windowsVerbatimArguments, true)
      assert.match(fallback.args[3], /dsh\.cmd/)
    }

    // 2d-rel) WFM-1416 Option 1：PATH 相对目录按子进程 cwd 锚定，遇缺 cwd 或盘符相对/根相对条目 fail closed（绝不跳过）
    const relSpawnCwd = join(root, 'spawn cwd for rel path')
    const relRuntimeDir = join(relSpawnCwd, 'runtime')
    const relRuntimeNodeExe = join(relRuntimeDir, 'node.exe')
    const relCmdBlockCwd = join(root, 'spawn cwd rel cmd block')
    mkdirSync(relRuntimeDir, { recursive: true })
    mkdirSync(join(relCmdBlockCwd, 'runtime'), { recursive: true })
    writeFileSync(relRuntimeNodeExe, '')
    writeFileSync(join(relCmdBlockCwd, 'runtime', 'node.cmd'), '@echo off\r\n')
    assert.notEqual(process.cwd(), relSpawnCwd)
    assert.equal(existsSync(join(process.cwd(), 'runtime', 'node.exe')), false)

    // v8.0.0 与 v9.0.2 × NoDefaultCurrentDirectoryInExePath（未设 / '1' / ''）全部 6 种组合均命中 <spawnCwd>/runtime/node.exe
    for (const [label, targetPosix] of [
      ['v8', posixPath],
      ['v9.0.2', v9PosixPath],
    ]) {
      for (const flagVal of [undefined, '1', '']) {
        for (const relEntry of ['runtime', '.\\runtime']) {
          const relEnv = {
            PATH: `${relEntry};${pathNodeDir}`,
            PATHEXT: '.COM;.EXE;.BAT;.CMD',
            ComSpec: 'cmd.exe',
            ...(flagVal !== undefined ? { NoDefaultCurrentDirectoryInExePath: flagVal } : {}),
          }
          const relSpec = prepareSpawn(targetPosix, ['web', '--port', '9527'], {
            platform: 'win32',
            env: relEnv,
            cwd: relSpawnCwd,
          })
          assert.deepEqual(
            relSpec,
            { command: relRuntimeNodeExe, args: [entryJs, 'web', '--port', '9527'], options: {} },
            `${label} relEntry=${relEntry} NoDefaultCurrentDirectoryInExePath=${JSON.stringify(flagVal)} 必须锚定 child cwd`,
          )
        }
      }
    }

    // 缺 cwd（即便设了 NoDefaultCurrentDirectoryInExePath='1'）遇相对 PATH → fail closed 回退 cmd.exe
    for (const [label, targetPosix, targetCmd] of [
      ['v8', posixPath, cmdPath],
      ['v9.0.2', v9PosixPath, v9CmdPath],
    ]) {
      const noCwdRelEnv = {
        PATH: `runtime;${pathNodeDir}`,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        NoDefaultCurrentDirectoryInExePath: '1',
        ComSpec: 'cmd.exe',
      }
      assert.equal(resolveWindowsNodeShim(targetCmd, { env: noCwdRelEnv }), null, `${label} 相对 PATH 缺 cwd 必须 fail closed`)
      const fb = prepareSpawn(targetPosix, ['web'], { platform: 'win32', env: noCwdRelEnv })
      assert.equal(fb.command, 'cmd.exe')
      assert.equal(fb.options.windowsVerbatimArguments, true)

      // 盘符相对（C:runtime）、根相对（\runtime）、不完整 UNC（\\onlyhost）→ 立即 fail closed，绝不跳过到 pathNodeDir
      for (const ambiguousEntry of ['C:runtime', '\\runtime', '\\\\onlyhost']) {
        const ambEnv = {
          PATH: `${ambiguousEntry};${pathNodeDir}`,
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
          NoDefaultCurrentDirectoryInExePath: '1',
          ComSpec: 'cmd.exe',
        }
        assert.equal(
          resolveWindowsNodeShim(targetCmd, { env: ambEnv, cwd: relSpawnCwd }),
          null,
          `${label} ${ambiguousEntry} 必须 fail closed`,
        )
        const ambSpec = prepareSpawn(targetPosix, ['web'], {
          platform: 'win32',
          env: ambEnv,
          cwd: relSpawnCwd,
        })
        assert.equal(ambSpec.command, 'cmd.exe')
        assert.equal(ambSpec.options.windowsVerbatimArguments, true)
      }

      // <spawnCwd>/runtime/node.cmd 阻塞 pathNodeDir/node.exe → fail closed，绝不跳过
      const blockRelEnv = {
        PATH: `runtime;${pathNodeDir}`,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        NoDefaultCurrentDirectoryInExePath: '1',
        ComSpec: 'cmd.exe',
      }
      assert.equal(
        resolveWindowsNodeShim(targetCmd, { env: blockRelEnv, cwd: relCmdBlockCwd }),
        null,
        `${label} runtime\\node.cmd 必须阻塞后续 PATH\\node.exe`,
      )
    }

    // resolveWindowsCommand 裸名查找同样对相对 PATH 按 cwd 锚定，缺 cwd 时不跳过
    const relDshCmd = join(relRuntimeDir, 'dsh.cmd')
    writeFileSync(relDshCmd, '@echo off\r\n')
    assert.equal(
      resolveWindowsCommand('dsh', {
        env: { PATH: `runtime;${spacedDir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD', NoDefaultCurrentDirectoryInExePath: '1' },
        cwd: relSpawnCwd,
      }),
      relDshCmd,
    )
    assert.equal(
      resolveWindowsCommand('dsh', {
        env: { PATH: `runtime;${spacedDir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD', NoDefaultCurrentDirectoryInExePath: '1' },
      }),
      'dsh',
    )

    // 2e) 同目录存在 node.exe 时优先选 <shimDir>\node.exe（显式路径不受 cwd / NoDefaultCurrentDirectoryInExePath 影响），
    //     且 v9.0.2 仍按实际批处理语义在子进程 env 中剥离 `;.JS;`。
    writeFileSync(siblingNodeExe, '')
    writeFileSync(v9SiblingNodeExe, '')
    const siblingSpec = prepareSpawn(posixPath, ['web', '--port', '9527'], {
      platform: 'win32',
      env: { PATH: pathNodeDir, PATHEXT: pathextWithJs },
    })
    assert.deepEqual(siblingSpec, {
      command: siblingNodeExe,
      args: [entryJs, 'web', '--port', '9527'],
      options: {},
    })
    const v9SiblingSpec = prepareSpawn(v9PosixPath, ['web', '--port', '9527'], {
      platform: 'win32',
      env: { PATH: pathNodeDir, PATHEXT: pathextWithJs },
    })
    assert.equal(v9SiblingSpec.command, v9SiblingNodeExe)
    assert.deepEqual(v9SiblingSpec.args, [entryJs, 'web', '--port', '9527'])
    assert.equal(v9SiblingSpec.options.env.PATHEXT, pathextStripped)

    // 裸名命令（无路径分隔符）在缺 cwd 且未设 NoDefaultCurrentDirectoryInExePath 时，
    // 即便 PATH 中对应 .cmd 有同目录 node.exe，prepareSpawn 也 fail closed 回退 cmd.exe（避免遗漏 cwd 遮蔽）。
    const bareNoCwdSpec = prepareSpawn('dsh', ['web'], {
      platform: 'win32',
      env: { PATH: spacedDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'cmd.exe' },
    })
    assert.equal(bareNoCwdSpec.command, 'cmd.exe')
    assert.equal(bareNoCwdSpec.options.windowsVerbatimArguments, true)

    // 2f) 带安全 Node 标志（如 --no-warnings）的 npm cmd-shim（v8 与 v9.0.2）原样保留标志
    const flaggedCmd = join(spacedDir, 'dsh-flag.cmd')
    writeFileSync(flaggedCmd, npmCmdShimContent('..\\pkg lib\\bin.js', { version: '8', nodeFlags: '--no-warnings' }))
    assert.deepEqual(
      resolveWindowsNodeShim(flaggedCmd, { env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      { command: siblingNodeExe, args: ['--no-warnings', entryJs] },
    )
    const v9FlaggedCmd = join(v9Dir, 'dsh-flag.cmd')
    writeFileSync(v9FlaggedCmd, npmCmdShimContent('..\\pkg lib\\bin.js', { version: '9', nodeFlags: '--no-warnings' }))
    assert.deepEqual(
      resolveWindowsNodeShim(v9FlaggedCmd, { env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      { command: v9SiblingNodeExe, args: ['--no-warnings', entryJs] },
    )

    // 2g) 旧版 npm cmd-shim（@IF EXIST "%~dp0\node.exe"）同样按同目录 → [cwd, ...PATH] → null 解析
    const legacyDir = join(root, 'legacy npm bin')
    mkdirSync(legacyDir, { recursive: true })
    const legacyCmd = join(legacyDir, 'dsh.cmd')
    writeFileSync(legacyCmd, [
      '@IF EXIST "%~dp0\\node.exe" (',
      '  "%~dp0\\node.exe"  "%~dp0\\..\\pkg lib\\bin.js" %*',
      ') ELSE (',
      '  @SETLOCAL',
      '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
      '  node  "%~dp0\\..\\pkg lib\\bin.js" %*',
      ')',
      '',
    ].join('\r\n'))
    assert.equal(
      resolveWindowsNodeShim(legacyCmd, { env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      null,
    )
    assert.deepEqual(
      resolveWindowsNodeShim(legacyCmd, {
        env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        cwd: emptyCwdDir,
      }),
      { command: pathNodeExe, args: [entryJs] },
    )
    assert.deepEqual(
      resolveWindowsNodeShim(legacyCmd, {
        env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        cwd: cwdNodeDir,
      }),
      { command: cwdNodeExe, args: [entryJs] },
    )
    const legacySiblingNode = join(legacyDir, 'node.exe')
    writeFileSync(legacySiblingNode, '')
    assert.deepEqual(
      resolveWindowsNodeShim(legacyCmd, { env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      { command: legacySiblingNode, args: [entryJs] },
    )

    // 2h) 极简 Node .cmd 垫片：裸 node 按 [cwd, ...PATH] 规则解析，显式路径按显式可执行文件解析
    const minimalBareCmd = join(spacedDir, 'minimal-bare.cmd')
    writeFileSync(minimalBareCmd, `@echo off\r\nrem Multica shim\r\nnode "${entryJs}" %*\r\n`)
    assert.equal(
      resolveWindowsNodeShim(minimalBareCmd, { env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      null,
    )
    assert.deepEqual(
      resolveWindowsNodeShim(minimalBareCmd, {
        env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        cwd: cwdNodeDir,
      }),
      { command: cwdNodeExe, args: [entryJs] },
    )
    assert.deepEqual(
      resolveWindowsNodeShim(minimalBareCmd, {
        env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', NoDefaultCurrentDirectoryInExePath: '' },
        cwd: cwdNodeDir,
      }),
      { command: pathNodeExe, args: [entryJs] },
    )
    assert.equal(
      resolveWindowsNodeShim(minimalBareCmd, { env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' }, cwd: emptyCwdDir }),
      null,
    )
    const explicitNodeExe = join(explicitNodeDir, 'node.exe')
    writeFileSync(explicitNodeExe, '')
    const minimalExplicitCmd = join(spacedDir, 'minimal-explicit.cmd')
    writeFileSync(minimalExplicitCmd, `@echo off\r\n"${explicitNodeExe}" "${entryJs}" %*\r\n`)
    assert.deepEqual(
      resolveWindowsNodeShim(minimalExplicitCmd, { env: { PATH: '', PATHEXT: '.COM;.EXE;.BAT;.CMD' } }),
      { command: explicitNodeExe, args: [entryJs] },
    )

    // 2i) 含额外环境变量修改（含在 v9.0.2 末尾行注入任意 SET）/ CD / 重定向 / 未展开变量的非平凡 .cmd 垫片必须拒绝解包
    const nonTrivialCases = [
      `@echo off\r\nSET CUSTOM_MARKER=from-shim\r\n"${explicitNodeExe}" "${entryJs}" %*\r\n`,
      npmCmdShimContent('..\\pkg lib\\bin.js', { version: '8', extraLines: ['SET CUSTOM_MARKER=from-shim'] }),
      npmCmdShimContent('..\\pkg lib\\bin.js', { version: '9', extraLines: ['SET CUSTOM_MARKER=from-shim'] }),
      npmCmdShimContent('..\\pkg lib\\bin.js', { version: '9', execPrefix: 'set CUSTOM_MARKER=from-shim & ' }),
      npmCmdShimContent('..\\pkg lib\\bin.js', { version: '8', execPrefix: 'set PATHEXT=.EXE & ' }),
      `@echo off\r\nCD /D "%~dp0"\r\n"${explicitNodeExe}" "${entryJs}" %*\r\n`,
      `@echo off\r\n"${explicitNodeExe}" "${entryJs}" %* > out.log\r\n`,
      `@echo off\r\n"${explicitNodeExe}" "${entryJs}" %* & echo done\r\n`,
      `@echo off\r\n"${explicitNodeExe}" "%APP_DIR%\\bin.js" %*\r\n`,
    ]
    nonTrivialCases.forEach((content, idx) => {
      const p = join(spacedDir, `custom-${idx}.cmd`)
      writeFileSync(p, content)
      assert.equal(
        resolveWindowsNodeShim(p, {
          env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
          cwd: emptyCwdDir,
        }),
        null,
        `non-trivial shim #${idx} 必须拒绝解包`,
      )
      const spec = prepareSpawn(p, ['web'], {
        platform: 'win32',
        env: { PATH: pathNodeDir, PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'cmd.exe' },
        cwd: emptyCwdDir,
      })
      assert.equal(spec.command, 'cmd.exe')
      assert.equal(spec.options.windowsVerbatimArguments, true)
    })

    // 3) 非 Windows 平台透传不改写
    assert.deepEqual(
      prepareSpawn(posixPath, ['web', '--port', '9527'], { platform: 'darwin', env: {} }),
      { command: posixPath, args: ['web', '--port', '9527'], options: {} },
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Windows 批处理边界：含空格路径（npm v8/v9.0.2 三件套、cwd/NoDefaultCurrentDirectoryInExePath 优先级、纯批处理 CRLF 探针与自定义 SET 回退）、长驻 PID 与退出码传播', {
  skip: process.platform !== 'win32' ? 'Windows 批处理专项' : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-dev-plugin-win-'))
  const spacedDir = join(root, 'dir with space')
  mkdirSync(spacedDir, { recursive: true })
  let realChildPid = null
  let startProc = null
  try {
    const devHome = join(root, 'dev home')
    mkdirSync(devHome, { recursive: true })
    const canonical = realpathSync(devHome)

    // 1) 含空格目录内的纯 .cmd 探针（非 Node 垫片，验证 cmd.exe /d /s /c + windowsVerbatimArguments 引用），
    //    显式输出 CRLF 覆盖同一端口与开发 Home 复用识别（B2）。
    const pureProbe = join(spacedDir, 'pure lsof probe.cmd')
    const argsFile = join(spacedDir, 'dsh args.txt')
    const realPidFile = join(spacedDir, 'real child.pid')
    const dshJs = join(spacedDir, 'long dsh.cjs')
    const dshCmd = join(spacedDir, 'long dsh.cmd')
    writeFileSync(dshJs, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).join('\\n') + '\\n');
fs.writeFileSync(${JSON.stringify(realPidFile)}, String(process.pid));
setTimeout(() => {}, 30000);
`)
    writeFileSync(dshCmd, `@echo off\r\n"${process.execPath}" "${dshJs}" %*\r\n`)

    const emptyPureProbe = join(spacedDir, 'empty probe.cmd')
    writeFileSync(emptyPureProbe, '@echo off\r\nexit /b 0\r\n')

    // 2) 长驻子进程启动：解包 Node .cmd 垫片直接启动 node，pidFile 记录的是真实长驻子进程 PID（非外层 cmd.exe）
    const startExit = new Promise((resolveExit) => {
      startProc = spawn(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
        env: baseEnv({
          VWF_DEV_DSH_BIN: dshCmd,
          VWF_DEV_LSOF_BIN: emptyPureProbe,
          VWF_DEV_DSH_HOME: devHome,
          VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
        }),
      })
      let stdout = ''
      let stderr = ''
      startProc.stdout.on('data', (d) => { stdout += d })
      startProc.stderr.on('data', (d) => { stderr += d })
      startProc.once('exit', (code) => resolveExit({ status: code ?? 1, stdout, stderr }))
    })

    await waitForFile(realPidFile)
    await waitForFile(join(devHome, '.vwf-dev-dsh.pid'))
    realChildPid = Number(readFileSync(realPidFile, 'utf8').trim())
    const recordedPid = Number(readFileSync(join(devHome, '.vwf-dev-dsh.pid'), 'utf8').trim())
    assert.equal(recordedPid, realChildPid, '登记的 PID 必须是真实长驻 DSH 进程而非外层 cmd.exe')
    assert.equal(isRunning(realChildPid), true, '长驻 DSH 进程启动后应持续存活')
    assert.deepEqual(readArgs(argsFile), ['web', '--port', TEST_PORT])

    // 3) 用含空格纯 .cmd 探针输出显式 CRLF，验证同端口 + 同开发 Home 识别与复用不重启
    const cordisMarker = join(canonical, 'profiles', 'web', 'cordis.yml')
    const pkgMarker = join(canonical, 'profiles', 'web', 'package.json')
    writeFileSync(pureProbe, [
      '@echo off',
      'echo %* | findstr /C:"-iTCP" >nul',
      'if %errorlevel%==0 (',
      `  echo p${realChildPid}`,
      '  echo cnode',
      '  echo f19',
      `  echo n127.0.0.1:${TEST_PORT}`,
      '  exit /b 0',
      ')',
      `echo p${realChildPid}`,
      'echo cnode',
      'echo f20',
      `echo n${cordisMarker}`,
      'echo f21',
      `echo n${pkgMarker}`,
      'exit /b 0',
      '',
    ].join('\r\n'))
    const reuse = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: dshCmd,
        VWF_DEV_LSOF_BIN: pureProbe,
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(reuse.status, 0, reuse.stderr)
    assert.match(reuse.stdout, /无需重复启动/)

    // 4) stop --all 真正终止长驻进程并清理登记（不是只等外层 cmd.exe 退出）
    const stopRes = await new Promise((resolveStop) => {
      const child = spawn(process.execPath, [scriptPath, 'stop', '--all'], {
        env: baseEnv({
          VWF_DEV_DSH_BIN: dshCmd,
          VWF_DEV_LSOF_BIN: pureProbe,
          VWF_DEV_DSH_HOME: devHome,
          VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
        }),
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => { stdout += d })
      child.stderr.on('data', (d) => { stderr += d })
      child.once('exit', (code) => resolveStop({ status: code ?? 1, stdout, stderr }))
    })
    assert.equal(stopRes.status, 0, stopRes.stderr)
    assert.match(stopRes.stdout, /开发 DSH 已停止/)
    assert.equal(isRunning(realChildPid), false, 'stop --all 后真实长驻 DSH 进程必须已退出')
    assert.equal(existsSync(join(devHome, '.vwf-dev-dsh.pid')), false, 'pid 登记应被清理')
    const ledger = JSON.parse(readFileSync(join(devHome, '.vwf-active-task.json'), 'utf8'))
    assert.equal(ledger.current, null, '激活登记应清空')
    await startExit

    // 5) 隔离临时 repoRoot 实测 cmd-shim@9.0.2 & cmd-shim@8.0.0 三件套（`dsh` + `dsh.cmd` + `dsh.ps1`）、
    //    `repoRoot` 作为 spawn cwd 的优先级、以及 `NoDefaultCurrentDirectoryInExePath`（未设 / '1' / ''）与 PATHEXT 语义：
    const { tempRepo, tempScriptPath } = createIsolatedRepoRoot(root, 'temp repo root')
    const tempRepoNorm = realpathSync(tempRepo).toLowerCase()
    const callerExecNorm = realpathSync(process.execPath).toLowerCase()
    const pathNodeDir = join(root, 'path node runtime')
    mkdirSync(pathNodeDir, { recursive: true })
    const pathNodeExe = join(pathNodeDir, 'node.exe')
    createDistinctNodeExe(pathNodeExe)
    const pathNodeNorm = realpathSync(pathNodeExe).toLowerCase()
    assert.notEqual(pathNodeNorm, callerExecNorm, 'PATH node.exe 必须与调用方 process.execPath 不同')

    const cwdNodeExe = join(tempRepo, 'node.exe')
    createDistinctNodeExe(cwdNodeExe)
    const cwdNodeNorm = realpathSync(cwdNodeExe).toLowerCase()
    assert.notEqual(cwdNodeNorm, callerExecNorm, 'tempRepo\\node.exe 必须与调用方 process.execPath 不同')
    assert.notEqual(cwdNodeNorm, pathNodeNorm, 'tempRepo\\node.exe 必须与 PATH node.exe 不同')

    const pathextWithJs = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'
    const pathextStripped = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JSE;.WSF;.WSH;.MSC'

    const runNpmFixtureCase = async ({
      caseDirName,
      version,
      withSiblingNode,
      noDefaultCwdValue,
      expectedNodeNorm,
      expectedPathext,
      label,
    }) => {
      const binDir = join(root, caseDirName)
      mkdirSync(binDir, { recursive: true })
      const infoFile = join(binDir, 'child info.json')
      const entryFile = join(binDir, 'npm shim dsh.cjs')
      writeFileSync(entryFile, `const fs = require('node:fs');
const dest = ${JSON.stringify(infoFile)};
fs.writeFileSync(dest + '.tmp', JSON.stringify({
  pid: process.pid,
  execPath: process.execPath,
  cwd: process.cwd(),
  pathext: process.env.PATHEXT || null,
  args: process.argv.slice(2),
}));
fs.renameSync(dest + '.tmp', dest);
setTimeout(() => {}, 30000);
`)
      const { posixPath } = writeNpmMultiEntryFixture(binDir, 'dsh', 'npm shim dsh.cjs', { version })
      let expected = expectedNodeNorm
      if (withSiblingNode) {
        const siblingNodeExe = join(binDir, 'node.exe')
        createDistinctNodeExe(siblingNodeExe)
        expected = realpathSync(siblingNodeExe).toLowerCase()
        assert.notEqual(expected, callerExecNorm, '同目录 node.exe 必须与调用方 process.execPath 不同')
        assert.notEqual(expected, pathNodeNorm, '同目录 node.exe 必须与 PATH node.exe 不同')
        assert.notEqual(expected, cwdNodeNorm, '同目录 node.exe 必须与 tempRepo\\node.exe 不同')
      }

      let caseEnv = withPrependedPath(
        baseEnv({
          VWF_DEV_DSH_BIN: posixPath,
          VWF_DEV_LSOF_BIN: emptyPureProbe,
          VWF_DEV_DSH_HOME: devHome,
          VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
        }),
        pathNodeDir,
      )
      caseEnv = withEnvOverride(caseEnv, 'PATHEXT', pathextWithJs)
      caseEnv = withEnvOverride(caseEnv, 'NoDefaultCurrentDirectoryInExePath', noDefaultCwdValue)

      let proc = null
      let childPid = null
      try {
        const procExit = new Promise((resolveExit) => {
          proc = spawn(process.execPath, [tempScriptPath, 'start', '--task', 'loc-020-r1'], { env: caseEnv })
          proc.once('exit', (code) => resolveExit(code ?? 1))
        })
        await waitForFile(infoFile)
        await waitForFile(join(devHome, '.vwf-dev-dsh.pid'))
        const info = JSON.parse(readFileSync(infoFile, 'utf8'))
        childPid = info.pid
        assert.equal(
          realpathSync(info.execPath).toLowerCase(),
          expected,
          `${label}：必须通过预期 Node 可执行文件启动`,
        )
        assert.notEqual(
          realpathSync(info.execPath).toLowerCase(),
          callerExecNorm,
          `${label}：不得静默代换为调用方 process.execPath`,
        )
        assert.equal(realpathSync(info.cwd).toLowerCase(), tempRepoNorm, `${label}：子进程 cwd 必须为 repoRoot`)
        assert.equal(info.pathext, expectedPathext, `${label}：子进程 PATHEXT 必须匹配垫片实际语义`)
        assert.deepEqual(info.args, ['web', '--port', TEST_PORT])
        assert.equal(
          Number(readFileSync(join(devHome, '.vwf-dev-dsh.pid'), 'utf8').trim()),
          childPid,
          `${label}：pidFile 必须登记真实子进程 PID`,
        )

        const stopCode = await new Promise((resolveStop) => {
          const c = spawn(process.execPath, [tempScriptPath, 'stop', '--all'], { env: caseEnv })
          c.once('exit', (code) => resolveStop(code ?? 1))
        })
        assert.equal(stopCode, 0)
        assert.equal(isRunning(childPid), false, `${label}：stop --all 必须终止真实长驻进程`)
        await procExit
      } finally {
        if (childPid && isRunning(childPid)) {
          spawnSync('taskkill', ['/PID', String(childPid), '/T', '/F'], { stdio: 'ignore' })
        }
        if (proc && proc.exitCode === null) {
          try { proc.kill() } catch { /* 已退出 */ }
        }
      }
    }

    await runNpmFixtureCase({
      caseDirName: 'npm v9 sibling node dir',
      version: '9',
      withSiblingNode: true,
      noDefaultCwdValue: undefined,
      expectedNodeNorm: null,
      expectedPathext: pathextStripped,
      label: 'cmd-shim@9.0.2 三件套（同目录 node.exe 优先 + 剥离 ;.JS;）',
    })
    await runNpmFixtureCase({
      caseDirName: 'npm v9 cwd node dir',
      version: '9',
      withSiblingNode: false,
      noDefaultCwdValue: undefined,
      expectedNodeNorm: cwdNodeNorm,
      expectedPathext: pathextStripped,
      label: 'cmd-shim@9.0.2 三件套（未设 NoDefaultCurrentDirectoryInExePath → tempRepo\\node.exe + 剥离 ;.JS;）',
    })
    await runNpmFixtureCase({
      caseDirName: 'npm v9 nodir1 path dir',
      version: '9',
      withSiblingNode: false,
      noDefaultCwdValue: '1',
      expectedNodeNorm: pathNodeNorm,
      expectedPathext: pathextStripped,
      label: 'cmd-shim@9.0.2 三件套（NoDefaultCurrentDirectoryInExePath=1 → 跳过 cwd 选 PATH\\node.exe）',
    })
    await runNpmFixtureCase({
      caseDirName: 'npm v9 nodir-empty path dir',
      version: '9',
      withSiblingNode: false,
      noDefaultCwdValue: '',
      expectedNodeNorm: pathNodeNorm,
      expectedPathext: pathextStripped,
      label: 'cmd-shim@9.0.2 三件套（NoDefaultCurrentDirectoryInExePath="" → 跳过 cwd 选 PATH\\node.exe）',
    })
    await runNpmFixtureCase({
      caseDirName: 'npm v8 cwd node dir',
      version: '8',
      withSiblingNode: false,
      noDefaultCwdValue: undefined,
      expectedNodeNorm: cwdNodeNorm,
      expectedPathext: pathextWithJs,
      label: 'cmd-shim@8.0.0 三件套（未设 NoDefaultCurrentDirectoryInExePath → tempRepo\\node.exe + endLocal 保留原 PATHEXT）',
    })
    await runNpmFixtureCase({
      caseDirName: 'npm v8 nodir-empty path dir',
      version: '8',
      withSiblingNode: false,
      noDefaultCwdValue: '',
      expectedNodeNorm: pathNodeNorm,
      expectedPathext: pathextWithJs,
      label: 'cmd-shim@8.0.0 三件套（NoDefaultCurrentDirectoryInExePath="" → 跳过 cwd 选 PATH\\node.exe）',
    })

    // 5b) cwd\node.cmd 阻塞 PATH\node.exe：移除 tempRepo\node.exe，放置 tempRepo\node.cmd 设置标记，
    //     验证 dev-plugin.mjs start 必须 fail closed 回退 quoted cmd.exe，真正走 cwd\node.cmd 而非跳过直连 PATH\node.exe。
    rmSync(cwdNodeExe, { force: true, maxRetries: 5, retryDelay: 100 })
    const cwdBlockBinDir = join(root, 'npm cwd cmd block dir')
    mkdirSync(cwdBlockBinDir, { recursive: true })
    const cwdBlockOutFile = join(cwdBlockBinDir, 'cwd block out.json')
    const cwdBlockEntry = join(cwdBlockBinDir, 'cwd block dsh.cjs')
    writeFileSync(cwdBlockEntry, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(cwdBlockOutFile)}, JSON.stringify({
  nodeCmdMarker: process.env.NODE_CMD_MARKER || null,
  args: process.argv.slice(2),
}));
process.exit(0);
`)
    const { posixPath: cwdBlockPosix } = writeNpmMultiEntryFixture(
      cwdBlockBinDir,
      'dsh',
      'cwd block dsh.cjs',
      { version: '9' },
    )
    writeFileSync(
      join(tempRepo, 'node.cmd'),
      `@echo off\r\nSET NODE_CMD_MARKER=from-cwd-node-cmd\r\n"${pathNodeExe}" %*\r\n`,
    )
    let blockEnv = withPrependedPath(
      baseEnv({
        VWF_DEV_DSH_BIN: cwdBlockPosix,
        VWF_DEV_LSOF_BIN: emptyPureProbe,
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
      pathNodeDir,
    )
    blockEnv = withEnvOverride(blockEnv, 'NoDefaultCurrentDirectoryInExePath', undefined)
    const blockRes = spawnSync(process.execPath, [tempScriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: blockEnv,
    })
    assert.equal(blockRes.status, 0, blockRes.stderr)
    const blockOut = JSON.parse(readFileSync(cwdBlockOutFile, 'utf8'))
    assert.equal(blockOut.nodeCmdMarker, 'from-cwd-node-cmd', 'cwd\\node.cmd 必须经 cmd.exe 真实执行，绝不可跳过选 PATH\\node.exe')
    assert.deepEqual(blockOut.args, ['web', '--port', TEST_PORT])

    // 5c) WFM-1416 Option 1 实测：相对 PATH 条目 `runtime;...` 锚定到子进程 repoRoot（而非调用方 process.cwd()）
    rmSync(join(tempRepo, 'node.cmd'), { force: true, maxRetries: 5, retryDelay: 100 })
    const tempRuntimeDir = join(tempRepo, 'runtime')
    mkdirSync(tempRuntimeDir, { recursive: true })
    const tempRuntimeNodeExe = join(tempRuntimeDir, 'node.exe')
    createDistinctNodeExe(tempRuntimeNodeExe)
    const tempRuntimeNodeNorm = realpathSync(tempRuntimeNodeExe).toLowerCase()
    assert.notEqual(tempRuntimeNodeNorm, callerExecNorm)
    assert.notEqual(tempRuntimeNodeNorm, pathNodeNorm)
    assert.notEqual(realpathSync(process.cwd()).toLowerCase(), tempRepoNorm)

    for (const flagVal of [undefined, '1']) {
      const relBinDir = join(root, `npm rel path ${flagVal ?? 'unset'}`)
      mkdirSync(relBinDir, { recursive: true })
      const relInfoFile = join(relBinDir, 'child info.json')
      const relEntryFile = join(relBinDir, 'rel dsh.cjs')
      writeFileSync(relEntryFile, `const fs = require('node:fs');
const dest = ${JSON.stringify(relInfoFile)};
fs.writeFileSync(dest + '.tmp', JSON.stringify({ pid: process.pid, execPath: process.execPath, cwd: process.cwd(), args: process.argv.slice(2) }));
fs.renameSync(dest + '.tmp', dest);
setTimeout(() => {}, 30000);
`)
      const { posixPath: relPosix } = writeNpmMultiEntryFixture(relBinDir, 'dsh', 'rel dsh.cjs', { version: '9' })
      let relCaseEnv = withPrependedPath(
        baseEnv({
          VWF_DEV_DSH_BIN: relPosix,
          VWF_DEV_LSOF_BIN: emptyPureProbe,
          VWF_DEV_DSH_HOME: devHome,
          VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
        }),
        `runtime;${pathNodeDir}`,
      )
      relCaseEnv = withEnvOverride(relCaseEnv, 'NoDefaultCurrentDirectoryInExePath', flagVal)
      let relProc = null
      let relChildPid = null
      try {
        const relExit = new Promise((resolveExit) => {
          relProc = spawn(process.execPath, [tempScriptPath, 'start', '--task', 'loc-020-r1'], { env: relCaseEnv })
          relProc.once('exit', (code) => resolveExit(code ?? 1))
        })
        await waitForFile(relInfoFile)
        await waitForFile(join(devHome, '.vwf-dev-dsh.pid'))
        const relInfo = JSON.parse(readFileSync(relInfoFile, 'utf8'))
        relChildPid = relInfo.pid
        assert.equal(
          realpathSync(relInfo.execPath).toLowerCase(),
          tempRuntimeNodeNorm,
          `相对 PATH (NoDefaultCurrentDirectoryInExePath=${JSON.stringify(flagVal)}) 必须启动 tempRepo\\runtime\\node.exe`,
        )
        assert.equal(realpathSync(relInfo.cwd).toLowerCase(), tempRepoNorm)
        assert.equal(Number(readFileSync(join(devHome, '.vwf-dev-dsh.pid'), 'utf8').trim()), relChildPid)
        const stopCode = await new Promise((resolveStop) => {
          const c = spawn(process.execPath, [tempScriptPath, 'stop', '--all'], { env: relCaseEnv })
          c.once('exit', (code) => resolveStop(code ?? 1))
        })
        assert.equal(stopCode, 0)
        assert.equal(isRunning(relChildPid), false)
        await relExit
      } finally {
        if (relChildPid && isRunning(relChildPid)) {
          spawnSync('taskkill', ['/PID', String(relChildPid), '/T', '/F'], { stdio: 'ignore' })
        }
        if (relProc && relProc.exitCode === null) {
          try { relProc.kill() } catch { /* 已退出 */ }
        }
      }
    }

    // 6) 含自定义 SET 语义的 .cmd 垫片（即便含空格路径且旁边有同名 POSIX 文件）必须拒绝解包并保留环境变量语义
    const customMarkerFile = join(spacedDir, 'custom marker.json')
    const customJs = join(spacedDir, 'custom env dsh.cjs')
    const customBase = join(spacedDir, 'custom env dsh')
    const customCmd = customBase + '.cmd'
    writeFileSync(customBase, '#!/bin/sh\nexit 99\n')
    writeFileSync(customJs, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(customMarkerFile)}, JSON.stringify({
  marker: process.env.CUSTOM_MARKER || null,
  args: process.argv.slice(2),
}));
process.exit(0);
`)
    writeFileSync(
      customCmd,
      `@echo off\r\nSET CUSTOM_MARKER=from-shim\r\n"${process.execPath}" "${customJs}" %*\r\n`,
    )
    assert.equal(resolveWindowsNodeShim(customCmd), null, '含 SET CUSTOM_MARKER 的 .cmd 必须拒绝解包')
    const customRes = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: customBase,
        VWF_DEV_LSOF_BIN: emptyPureProbe,
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(customRes.status, 0, customRes.stderr)
    const customOut = JSON.parse(readFileSync(customMarkerFile, 'utf8'))
    assert.equal(customOut.marker, 'from-shim', '回退 cmd.exe 必须完整保留 SET CUSTOM_MARKER=from-shim')
    assert.deepEqual(customOut.args, ['web', '--port', TEST_PORT])

    // 7) 非零退出码真实传播（含空格路径 .cmd）
    const failJs = join(spacedDir, 'fail dsh.cjs')
    const failCmd = join(spacedDir, 'fail dsh.cmd')
    writeFileSync(failJs, 'process.exit(42);\n')
    writeFileSync(failCmd, `@echo off\r\n"${process.execPath}" "${failJs}" %*\r\n`)
    const failRes = spawnSync(process.execPath, [scriptPath, 'start', '--task', 'loc-020-r1'], {
      encoding: 'utf8',
      env: baseEnv({
        VWF_DEV_DSH_BIN: failCmd,
        VWF_DEV_LSOF_BIN: emptyPureProbe,
        VWF_DEV_DSH_HOME: devHome,
        VWF_PRODUCT_DSH_HOME: join(root, 'product-home'),
      }),
    })
    assert.equal(failRes.status, 42, 'DSH 非零退出码必须原样传播：' + failRes.stderr)
  } finally {
    if (realChildPid && isRunning(realChildPid)) {
      spawnSync('taskkill', ['/PID', String(realChildPid), '/T', '/F'], { stdio: 'ignore' })
    }
    if (startProc && startProc.exitCode === null) {
      try { startProc.kill() } catch { /* 已退出 */ }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

function readArgs(path) {
  return readFileSync(path, 'utf8').trim().split(/\r?\n/)
}

/** 造「上一个任务仍激活、其开发实例仍在跑」的现场（供单激活纪律用例复用）。 */
async function setupSwitchScene(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const devHome = join(root, 'dev-home')
  mkdirSync(devHome)
  const canonical = realpathSync(devHome)
  const fakePidPath = join(root, 'fake.pid')
  // `exec` 让记录的 PID 就是 sleep 本身（无 shell 包装）；detached 让它自成进程组，
  // 与 dev-plugin 的 `kill(-pid)` 语义一致，且不会误伤测试进程组。
  const holder = spawn('/bin/sh', ['-c', `echo $$ > '${fakePidPath}'; exec /bin/sleep 30`], { detached: true })
  await waitForFile(fakePidPath)
  const fakePid = Number(readFileSync(fakePidPath, 'utf8').trim())
  const lsofPath = fakeLsof(root, {
    listenLines: `p${fakePid}\\ncnode\\nf19\\nn127.0.0.1:${TEST_PORT}\\n`,
    homeFiles: `p${fakePid}\\ncnode\\nf20\\nn${canonical}/profiles/web/cordis.yml\\nf21\\nn${canonical}/profiles/web/package.json\\n`,
  })
  writeFileSync(join(devHome, '.vwf-dev-dsh.pid'), `${fakePid}\n`)
  writeFileSync(
    join(devHome, '.vwf-active-task.json'),
    JSON.stringify({
      current: {
        namespace: 'loc-022-r1',
        plugin_name: 'loc-022-r1-vwf-deadbeef0000',
        pid: fakePid,
        port: Number(TEST_PORT),
        activated_at: '2026-09-13T11:00:00.000Z',
      },
      releases: [],
    }, null, 2),
  )
  return {
    root, devHome, lsofPath, fakePid,
    cleanup: () => {
      if (isRunning(fakePid)) {
        try { process.kill(-fakePid, 'SIGKILL') } catch { try { process.kill(fakePid, 'SIGKILL') } catch { /* 已退出 */ } }
      }
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/** 异步启动 dev-plugin 并收集输出。
 *  必须用异步 spawn 而非 spawnSync：spawnSync 会阻塞本进程事件循环，导致「上一个任务的
 *  开发实例」（本测试的子进程）退出后无法被回收成僵尸态，dev-plugin 的 isRunning 永远为真，
 *  从而误判「未能退出」。 */
async function spawnSwitch(ctx, namespace) {
  return new Promise((resolveResult) => {
    const child = spawn(process.execPath, [scriptPath, 'start', '--task', namespace], {
      env: baseEnv({
        VWF_DEV_DSH_BIN: fakeDsh(ctx.root),
        VWF_DEV_LSOF_BIN: ctx.lsofPath,
        VWF_DEV_DSH_HOME: ctx.devHome,
        VWF_PRODUCT_DSH_HOME: join(ctx.root, 'product-home'),
      }),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.once('exit', (code) => resolveResult({ status: code ?? 1, stdout, stderr }))
    child.once('error', (error) => resolveResult({ status: 1, stdout, stderr: String(error) }))
  })
}

/**
 * 本平台是否真的能终止另一个进程。
 * 某些受沙箱约束的环境里 `process.kill` 不报错但信号被丢弃——此时「切换成功路径」不可自动验证，
 * 用例应显式跳过而不是给出假绿。
 * 必须异步轮询：同步忙等会阻塞事件循环，导致子进程退出后无法被回收（僵尸态），探针永远误判。
 */
async function signalsSupported() {
  const p = spawn('/bin/sh', ['-c', 'exec /bin/sleep 5'], { detached: true, stdio: 'ignore' })
  try {
    try { process.kill(-p.pid, 'SIGTERM') } catch { process.kill(p.pid, 'SIGTERM') }
  } catch {
    return false
  }
  const deadline = Date.now() + 1000
  while (Date.now() < deadline) {
    if (!isRunning(p.pid)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  try { process.kill(-p.pid, 'SIGKILL') } catch { /* 已退出 */ }
  return false
}

function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function waitForFile(path) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000
    const check = () => {
      if (existsSync(path)) return resolve()
      if (Date.now() >= deadline) return reject(new Error(`未等到文件：${path}`))
      setTimeout(check, 20)
    }
    check()
  })
}
