#!/usr/bin/env bash
# 本地质量闸门（issue-33 / QUALITY_GATES Gate1-4）
# Gate1 知识/API 来源可追溯：dsh-tools 与 SDK client 以 peerDependencies ^0.2.0-rc.2 || ^0.3.0-rc.4 对齐宿主公共包
# Gate2 本地化：本脚本与包内中文说明保持一致（不引入未翻译对外文案）
# Gate3 构建：npm run build
# Gate4 一致性 + 包测试：check-dist-fresh + node --test
set -euo pipefail
cd "$(dirname "$0")"

echo '—— Gate3 构建 ——'
node scripts/build-bundle.mjs

echo '—— Gate4 dist 新鲜度 ——'
node scripts/check-dist-fresh.mjs

echo '—— Gate1 dsh-tools 版本 ——'
node --input-type=module -e "
import { readFileSync } from 'node:fs'
const pkg = JSON.parse(readFileSync('./package.json','utf8'))
const tools = pkg.peerDependencies?.['@deepseek-ai/dsh-tools']
const sdk = pkg.peerDependencies?.['@deepseek-ai/dsh-sdk-client']
if (pkg.dependencies?.['@deepseek-ai/dsh-tools'] || pkg.dependencies?.['@deepseek-ai/dsh-sdk-client']) {
  console.error('❌ 宿主公共包出现在 dependencies：应只声明在 peerDependencies（shared-host-package-dependency）')
  process.exit(1)
}
if (tools !== '^0.2.0-rc.2 || ^0.3.0-rc.4' || sdk !== tools) {
  console.error('❌ dsh-tools=' + tools + ' / dsh-sdk-client=' + sdk + '，期望 peer 为 ^0.2.0-rc.2 || ^0.3.0-rc.4（开发线与宿主线）')
  process.exit(1)
}
console.log('✅ dsh-tools / dsh-sdk-client peer=' + tools + '（peer ^0.2.0-rc.2）')
"

echo '—— Gate4 包测试 ——'
node --test tests/host.test.mjs tests/runs-persistence.test.mjs tests/client.smoke.mjs tests/static-bundle.test.mjs tests/dist-fresh.test.mjs tests/schema-template.test.mjs

echo
echo '✅ verify.sh 全绿'
