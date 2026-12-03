#!/usr/bin/env node
/**
 * 迁移语法闸门。
 *
 * D1 用的是 SQLite 方言，`wrangler d1 migrations apply` 之前先在本地把
 * 001 → 002 → 003 全量跑一遍，能挡住 90% 的低级错误（列名拼错、索引引用不存在的列、
 * ALTER TABLE 顺序错乱）。用 node:sqlite，零依赖。
 *
 * 用法：node scripts/validate-migrations.mjs
 * 退出码：0 = 全部迁移可在空库上顺序执行；1 = 有语法/结构错误。
 */

import { DatabaseSync } from 'node:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const migrationsDir = join(root, 'worker', 'migrations')

const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort()

if (files.length === 0) {
  console.error('未找到任何迁移文件')
  process.exit(1)
}

const db = new DatabaseSync(':memory:')
let failed = 0

for (const file of files) {
  const sql = readFileSync(join(migrationsDir, file), 'utf8')

  try {
    db.exec(sql)
    console.log(`  ✅ ${file}`)
  } catch (error) {
    failed += 1
    console.error(`  ❌ ${file} — ${error.message}`)
  }
}

const columns = db.prepare('PRAGMA table_info(products)').all().map((row) => row.name)
const required = [
  'id',
  'name',
  'price',
  'image',
  'department',
  // 003 新增
  'image_status',
  'temp_min_c',
  'weather_protection',
  'specs_json',
  'specs_source',
  'is_verified',
]
const missing = required.filter((name) => !columns.includes(name))

if (missing.length) {
  failed += 1
  console.error(`  ❌ 缺少列：${missing.join(', ')}`)
} else {
  console.log(`  ✅ products 表结构完整（${columns.length} 列）`)
}

const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
for (const name of ['products_verified_temp_idx', 'products_image_status_idx', 'products_price_idx']) {
  if (!indexes.includes(name)) {
    failed += 1
    console.error(`  ❌ 缺少索引：${name}`)
  }
}

// 端到端写读一次：确认新列真的能承载数据（PRAGMA 过了不等于 INSERT 能过）。
try {
  db.exec(`
    INSERT INTO products (id, name, price, image_status, temp_min_c, weather_protection, specs_json, specs_source, is_verified)
    VALUES ('smoke-1', '测试羽绒服', 899, 'r2_verified', -15, 'windproof,waterproof', '{"fill_power_fp":800}', 'regex', 1)
  `)
  const row = db.prepare("SELECT json_extract(specs_json, '$.fill_power_fp') AS fp FROM products WHERE temp_min_c <= -10 AND is_verified = 1").get()
  if (Number(row?.fp) !== 800) {
    failed += 1
    console.error('  ❌ json_extract 过滤不符合预期')
  } else {
    console.log('  ✅ 写入 + json_extract 硬过滤可用')
  }
} catch (error) {
  failed += 1
  console.error(`  ❌ 写入冒烟失败：${error.message}`)
}

console.log(failed === 0 ? '\n迁移校验通过' : `\n迁移校验失败：${failed} 项`)
process.exit(failed === 0 ? 0 : 1)
