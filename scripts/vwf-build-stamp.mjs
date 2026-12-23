import { createHash } from 'node:crypto'

// 联合哈希（jointHash）计算：对 stamp 做稳定键名排序后取 SHA-256 前 12 位。
// 构建期写入 dist/.src-stamp.json，dev-plugin 与薄加载器使用同一口径。
// builtAt 与由它派生的字段不参与，避免重建时间或运行时产物哈希形成循环。
export const JOINT_HASH_DERIVED_KEYS = new Set([
  'builtAt',
  'jointHash',
  'hostRuntimeSha256',
  'clientRuntimeSha256',
])

export function canonicalStampExclBuiltAt(stamp) {
  const canonical = {}
  for (const key of Object.keys(stamp).filter((k) => !JOINT_HASH_DERIVED_KEYS.has(k)).sort()) {
    canonical[key] = stamp[key]
  }
  return canonical
}

export function computeJointHash(stamp) {
  return createHash('sha256')
    .update(JSON.stringify(canonicalStampExclBuiltAt(stamp)))
    .digest('hex')
    .slice(0, 12)
}