#!/usr/bin/env node
/**
 * 清理「实在获取不到合格 R2 图片」的商品：
 * 1. 先把待删清单归档到 scripts/output/pruned-missing-image-products.json（可追溯）；
 * 2. 删除线上 Vectorize 向量（防止语义检索召回已删 SKU）；
 * 3. 删除线上 D1 products 表对应行；
 * 4. 同步清理本地数据源 JSON（realProductsEnriched / productFacets / productSpecsEnriched / productMediaAudit）。
 *
 * 默认 --dry-run，只输出统计，不改动任何数据；传 --execute 才真正执行。
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = join(ROOT, 'frontend/server/data')
const OUT_DIR = join(ROOT, 'scripts/output')
const WORKER_DIR = join(ROOT, 'worker')

const EXECUTE = process.argv.includes('--execute')
const DB_NAME = process.env.D1_DATABASE_NAME || 'retail-ai-agent-db'
const VECTOR_INDEX = process.env.VECTORIZE_INDEX_NAME || 'retail-ai-agent-products-bge-m3'
const WRANGLER_BIN = process.env.WRANGLER_BIN || 'wrangler'

function runWrangler(args) {
  return execFileSync(WRANGLER_BIN, args, {
    cwd: WORKER_DIR,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function queryD1Json(sql) {
  const out = runWrangler(['d1', 'execute', DB_NAME, '--remote', '--json', '--command', sql])
  const parsed = JSON.parse(out)
  const first = Array.isArray(parsed) ? parsed[0] : parsed
  return first?.results ?? []
}

function sqlText(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function chunk(list, size) {
  const out = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

function main() {
  const auditPath = join(DATA_DIR, 'productMediaAudit.json')
  const audit = JSON.parse(readFileSync(auditPath, 'utf8'))
  const localMissingIds = new Set(
    (audit.items ?? []).filter((item) => item.image_status !== 'r2_verified').map((item) => item.id),
  )

  const remoteRows = queryD1Json(
    "SELECT id, vector_id, name, brand, image_status, image FROM products WHERE image_status != 'r2_verified' OR image_status IS NULL OR TRIM(COALESCE(image, '')) = ''",
  )

  const remoteById = new Map(remoteRows.map((row) => [row.id, row]))
  const targetIds = [...new Set([...localMissingIds, ...remoteById.keys()])].sort()

  const vectorIds = [...new Set(remoteRows.map((row) => row.vector_id || row.id).concat(targetIds))].filter(Boolean)

  const byBrand = {}
  for (const row of remoteRows) {
    const b = row.brand || '(unknown)'
    byBrand[b] = (byBrand[b] || 0) + 1
  }

  console.log('\n── 无图商品清理计划 ──────────────────────────────────────')
  console.log(`模式: ${EXECUTE ? 'EXECUTE（真实删除）' : 'DRY-RUN（仅预览）'}`)
  console.log(`本地非 r2_verified: ${localMissingIds.size} 件`)
  console.log(`线上 D1 无图商品:   ${remoteRows.length} 件`)
  console.log(`合并待删 SKU 总数:  ${targetIds.length} 件`)
  console.log('线上按品牌分布:', JSON.stringify(byBrand))

  mkdirSync(OUT_DIR, { recursive: true })
  const archivePath = join(OUT_DIR, 'pruned-missing-image-products.json')
  writeFileSync(
    archivePath,
    `${JSON.stringify(
      {
        generated_at: new Date().toISOString(),
        executed: EXECUTE,
        count: targetIds.length,
        ids: targetIds,
        remote_rows: remoteRows,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  console.log(`已归档待删清单: ${archivePath}`)

  if (!EXECUTE || targetIds.length === 0) {
    console.log(targetIds.length === 0 ? '无需删除任何商品。' : 'DRY-RUN 结束，未做任何修改。')
    return
  }

  // 1. 删除 Vectorize 向量（每批 50 个，避免命令行参数过长）
  console.log(`\n[1/3] 清理 Vectorize (${VECTOR_INDEX}) 共 ${vectorIds.length} 条向量…`)
  for (const batch of chunk(vectorIds, 50)) {
    runWrangler(['vectorize', 'delete-vectors', VECTOR_INDEX, '--ids', ...batch])
  }
  console.log('  ✓ Vectorize 清理完成')

  // 2. 删除 D1 商品行（生成 SQL 文件分批执行）
  console.log(`\n[2/3] 清理 D1 (${DB_NAME}) 共 ${targetIds.length} 条商品…`)
  const deleteSqlPath = join(OUT_DIR, 'prune-missing-image-products.sql')
  const deleteStatements = chunk(targetIds, 100).map(
    (batch) => `DELETE FROM products WHERE id IN (${batch.map(sqlText).join(', ')});`,
  )
  writeFileSync(deleteSqlPath, `${deleteStatements.join('\n')}\n`, 'utf8')
  runWrangler(['d1', 'execute', DB_NAME, '--remote', '--file', deleteSqlPath])
  console.log('  ✓ D1 清理完成')

  // 3. 同步清理本地 JSON 文件
  console.log('\n[3/3] 同步清理本地数据源 JSON…')
  const dropSet = new Set(targetIds)

  const enrichedPath = join(DATA_DIR, 'realProductsEnriched.json')
  if (existsSync(enrichedPath)) {
    const doc = JSON.parse(readFileSync(enrichedPath, 'utf8'))
    const before = doc.products.length
    doc.products = doc.products.filter((p) => !dropSet.has(p.id))
    if (typeof doc.total === 'number') doc.total = doc.products.length
    writeFileSync(enrichedPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    console.log(`  ✓ realProductsEnriched.json: ${before} → ${doc.products.length}`)
  }

  const facetsPath = join(DATA_DIR, 'productFacets.json')
  if (existsSync(facetsPath)) {
    const doc = JSON.parse(readFileSync(facetsPath, 'utf8'))
    const before = doc.products.length
    doc.products = doc.products.filter((p) => !dropSet.has(p.id))
    if (doc.summary) doc.summary.total = doc.products.length
    writeFileSync(facetsPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    console.log(`  ✓ productFacets.json: ${before} → ${doc.products.length}`)
  }

  const specsPath = join(DATA_DIR, 'productSpecsEnriched.json')
  if (existsSync(specsPath)) {
    const doc = JSON.parse(readFileSync(specsPath, 'utf8'))
    const before = doc.products.length
    doc.products = doc.products.filter((p) => !dropSet.has(p.id))
    if (doc.summary) doc.summary.total = doc.products.length
    writeFileSync(specsPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    console.log(`  ✓ productSpecsEnriched.json: ${before} → ${doc.products.length}`)
  }

  // 更新 productMediaAudit.json
  const beforeAudit = audit.items.length
  audit.items = audit.items.filter((item) => !dropSet.has(item.id))
  if (audit.summary) {
    audit.summary.total = audit.items.length
    audit.summary.processed = audit.items.length
    audit.summary.r2_verified = audit.items.filter((i) => i.image_status === 'r2_verified').length
    audit.summary.missing = audit.items.filter((i) => i.image_status === 'missing').length
    audit.summary.source_verified = audit.items.filter((i) => i.image_status === 'source_verified').length
  }
  writeFileSync(auditPath, `${JSON.stringify(audit, null, 2)}\n`, 'utf8')
  console.log(`  ✓ productMediaAudit.json: ${beforeAudit} → ${audit.items.length}`)

  const remaining = queryD1Json(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN image_status = 'r2_verified' THEN 1 ELSE 0 END) AS r2_ok FROM products",
  )
  console.log('\n── 线上 D1 清理后复核 ────────────────────────────────────')
  console.log(JSON.stringify(remaining[0]))
}

main()
