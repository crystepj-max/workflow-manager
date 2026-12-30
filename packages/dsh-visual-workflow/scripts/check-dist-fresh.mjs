#!/usr/bin/env node
// 安装/开发闭环：dist 必须由当前 src 重新生成。
// 失败即阻断——避免 link 安装继续加载过期 host-entry.mjs（issue-33）。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeJointHash, computeSourceStamp } from '../../../scripts/vwf-build-stamp.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const repoRoot = dirname(dirname(root))
const hostPath = join(root, 'src', 'host.js')
const clientPath = join(root, 'src', 'client.js')
const roleLibraryPath = join(root, '..', '..', 'scripts', 'role-library.cjs')
const projectionCorePath = join(root, '..', '..', 'scripts', 'projection-core.cjs')
const uiResumePath = join(root, '..', '..', 'scripts', 'ui-resume.cjs')
const stateRecoveryCorePath = join(root, '..', '..', 'scripts', 'state-recovery-core.cjs')
const nodeArtifactsPath = join(root, '..', '..', 'scripts', 'node-artifacts.mjs')
const roleManifestPath = join(root, '..', '..', 'dsh', 'roles', 'builtin-roles.json')
// WFM-79：handoff schema 随插件分发，是建设证据的判定规范真源；
// 未重建 dist 时若沿用旧副本，`cwf-record` 会按过期规则校验（影子副本的另一种形态）。
const handoffSchemaPath = join(root, '..', '..', 'docs', 'design', 'construction-workflow', 'handoff.schema.json')
const stampPath = join(root, 'dist', '.src-stamp.json')
const distHost = join(root, 'dist', 'host-entry.mjs')
const distClient = join(root, 'dist', 'client.js')
const distHostRuntime = join(root, 'dist', 'host-runtime.js')
const distClientRuntime = join(root, 'dist', 'client-runtime.js')
const distDynHost = join(root, 'dist', 'dynamic', 'host.js')
const distDynClient = join(root, 'dist', 'dynamic', 'client.js')
const distProjectionCore = join(root, 'dist', 'projection-core.cjs')
const distStateRecoveryCore = join(root, 'dist', 'state-recovery-core.cjs')
const distRoleLibrary = join(root, 'dist', 'role-library.cjs')
const distRoleManifest = join(root, 'dist', 'builtin-roles.json')

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const fail = (msg) => {
  console.error('❌ dist 与源码不一致：' + msg)
  console.error('   请在 packages/dsh-visual-workflow 运行：npm run build')
  process.exit(1)
}

if (!existsSync(distHost) || !existsSync(distClient) || !existsSync(stampPath)) {
  fail('缺少 dist/host-entry.mjs、dist/client.js 或 dist/.src-stamp.json')
}
if (!existsSync(distHostRuntime) || !existsSync(distClientRuntime) || !existsSync(distDynHost) || !existsSync(distDynClient)) {
  fail('缺少 dist/host-runtime.js、dist/client-runtime.js 或 dist/dynamic/{host,client}.js')
}
if (!existsSync(distProjectionCore) || !existsSync(distStateRecoveryCore) || !existsSync(distRoleLibrary) || !existsSync(distRoleManifest)) {
  fail('缺少 dist/projection-core.cjs、dist/state-recovery-core.cjs、dist/role-library.cjs 或 dist/builtin-roles.json（共享内核/清单随包分发）')
}

let stamp
try {
  stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
} catch (e) {
  fail('dist/.src-stamp.json 无法解析')
}

const currentStamp = computeSourceStamp({
  repoRoot,
  pluginRoot: root,
  builderPath: join(root, 'scripts', 'build-bundle.mjs'),
})
const mismatches = []
for (const key of Object.keys(currentStamp)) {
  const current = JSON.stringify(currentStamp[key])
  const recorded = JSON.stringify(stamp[key])
  if (current !== recorded) {
    const brief = (v) => (v && v.length > 24 ? v.slice(0, 24) + '…' : String(v))
    mismatches.push(`${key}: current ${brief(current)} / stamp ${brief(recorded)}`)
  }
}
if (mismatches.length > 0) {
  fail('源码输入清单与 stamp 不一致（修改后未重建）：' + mismatches.join('；'))
}
const jointHash = computeJointHash(stamp)
if (typeof stamp.jointHash !== 'string' || !/^[0-9a-f]{12}$/.test(stamp.jointHash) || stamp.jointHash !== jointHash) {
  fail('stamp.jointHash 缺失或与源码清单不一致（expected ' + jointHash + ' / actual ' + String(stamp.jointHash || '无') + '）')
}
const hostRuntimeSha256 = sha256(distHostRuntime)
const clientRuntimeSha256 = sha256(distClientRuntime)
if (stamp.hostRuntimeSha256 !== hostRuntimeSha256 || stamp.clientRuntimeSha256 !== clientRuntimeSha256) {
  fail('运行时哈希与 stamp 不符（host-runtime ' + hostRuntimeSha256.slice(0, 12) + ' / client-runtime ' + clientRuntimeSha256.slice(0, 12) + '）')
}
if (!readFileSync(distClient, 'utf8').includes(readFileSync(distClientRuntime, 'utf8').trimEnd())) {
  fail('dist/client.js 未内嵌同源同产物的 dist/client-runtime.js 闭包')
}
const dynHostBody = readFileSync(distDynHost, 'utf8')
const dynClientBody = readFileSync(distDynClient, 'utf8')
for (const token of [stamp.jointHash, hostRuntimeSha256, clientRuntimeSha256]) {
  if (!dynHostBody.includes(token)) fail('dist/dynamic/host.js 未钉住当前联合哈希或运行时哈希（expected ' + token.slice(0, 12) + '）')
}
for (const token of [stamp.jointHash, clientRuntimeSha256]) {
  if (!dynClientBody.includes(token)) fail('dist/dynamic/client.js 未钉住当前联合哈希或客户端哈希（expected ' + token.slice(0, 12) + '）')
}
if (!existsSync(join(root, 'dist', 'node-artifacts.mjs')) || stamp.nodeArtifacts !== sha256(nodeArtifactsPath)) {
  fail('隔离节点产物交接内核缺失或未重建')
}
for (const [key, source, target] of [
  ['exploreHandoff', join(root, '..', '..', 'scripts', 'explore-handoff.mjs'), 'explore-handoff.mjs'],
  ['exploreHandoffTemplate', join(root, '..', '..', 'templates', 'wf-explore.json'), 'explore-handoff-template.json'],
  ...[
    ['nodeProviderBridgeAdapter', 'node-provider-bridge-adapter.mjs'],
    ['nodeProviderBridgeProtocol', 'node-provider-bridge-protocol.mjs'],
    ['nodeProviderWorker', 'node-provider-worker.mjs'], ['nodeProviderProxy', 'node-provider-loopback-proxy.mjs'],
  ].map(([key, target]) => [key, join(root, 'src', target), target]),
  ...[
    ['nodeIsolationLauncher', 'node-isolation-launcher.mjs'], ['nodeIsolation', 'node-isolation.mjs'],
    ['nodeIsolationHostClient', 'node-isolation-host-client.cjs'],
    ['nodeModelPolicy', 'node-model-policy.cjs'],
  ].map(([key, target]) => [key, join(root, '..', '..', 'scripts', target), target]),
]) {
  const bundled = join(root, 'dist', target)
  if (!existsSync(bundled) || stamp[key] !== sha256(source) || sha256(bundled) !== sha256(source)) fail('隔离执行运行件缺失或未重建：' + target)
}
// 角色库内核与清单也纳入新鲜度闸门：改内核/manifest 未重建 dist 时正式安装会加载过期逻辑
const roleLibrary = sha256(roleLibraryPath)
const projectionCore = sha256(projectionCorePath)
const stateRecoveryCore = sha256(stateRecoveryCorePath)
const roleManifest = sha256(roleManifestPath)
if (stamp.projectionCore !== projectionCore || stamp.stateRecoveryCore !== stateRecoveryCore || stamp.roleLibrary !== roleLibrary || stamp.roleManifest !== roleManifest) {
  fail('共享内核/清单哈希与 stamp 不符（projectionCore ' + projectionCore.slice(0, 12) + ' / stateRecoveryCore ' + stateRecoveryCore.slice(0, 12) + ' / roleLibrary ' + roleLibrary.slice(0, 12) + ' / roleManifest ' + roleManifest.slice(0, 12) + '）')
}

if (stamp.uiResume !== sha256(uiResumePath) || !existsSync(join(root, 'dist', 'ui-resume.cjs')) || sha256(join(root, 'dist', 'ui-resume.cjs')) !== sha256(uiResumePath)) fail('界面续跑内核缺失或未重建')

// WFM-79：handoff schema 必须与仓库真源字节一致——否则 dist 里的那份又成了滞后影子。
const distHandoffSchema = join(root, 'dist', 'handoff.schema.json')
if (!existsSync(distHandoffSchema)) fail('dist/handoff.schema.json 缺失（handoff 规范资产未随包分发）')
if (stamp.handoffSchema !== sha256(handoffSchemaPath) || sha256(distHandoffSchema) !== sha256(handoffSchemaPath)) {
  fail('dist/handoff.schema.json 与仓库真源不一致（handoff 规范资产未重建）')
}

const body = readFileSync(distHost, 'utf8')
if (!body.includes("typeof harness !== 'undefined'") || !body.includes('webServer')) {
  fail('dist/host-entry.mjs 缺少双模式守卫（疑似旧产物）')
}

console.log('✅ dist 与 src 一致（builtAt ' + (stamp.builtAt || 'unknown') + '）')
