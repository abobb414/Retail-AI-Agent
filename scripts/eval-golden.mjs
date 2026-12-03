#!/usr/bin/env node
/**
 * 黄金 30 题评测（G3 / G5）
 *
 * 目标不是「跑个分」，而是**拦住退步**：
 * 任何一次改动上线前，先证明它没有把原本通过的题做坏。
 *
 * 三层：
 *   L1 确定性断言 —— sku 真实性、price > 0、状态契约、预算/品类硬条件、注入文本
 *   L2 二元裁判   —— 可选，调 LLM 只判 PASS / FAIL（不给分数，分数没法比大小）
 *   零退步门禁   —— 与 evals/baseline.json 对比，任何 baseline=pass 的题现在 fail，
 *                  即 broken > 0，进程非零退出，直接拦住上线。
 *
 * 用法：
 *   node scripts/eval-golden.mjs --dry-run                 # 只校验题库结构
 *   node scripts/eval-golden.mjs --url=http://127.0.0.1:3000
 *   node scripts/eval-golden.mjs --judge                   # 追加 L2（需 DEEPSEEK_API_KEY）
 *   node scripts/eval-golden.mjs --update-baseline         # 刷新基线（确认无退步后再做）
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const GOLDEN_PATH = join(root, 'evals/golden_35.json')
const BASELINE_PATH = join(root, 'evals/baseline.json')

const args = process.argv.slice(2)
const urlArg = args.find((arg) => arg.startsWith('--url='))
const BASE = (urlArg ? urlArg.split('=')[1] : 'http://127.0.0.1:3000').replace(/\/$/, '')
const DRY_RUN = args.includes('--dry-run')
const JUDGE = args.includes('--judge')
const UPDATE_BASELINE = args.includes('--update-baseline')
const onlyArg = args.find((arg) => arg.startsWith('--only='))
const ONLY = onlyArg ? onlyArg.split('=')[1].split(',') : null

const REQUEST_TIMEOUT_MS = 90_000

const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'))

// ─────────────────────── 题库结构校验 ───────────────────────

function validateGolden() {
  const failures = []
  const cases = golden.cases ?? []
  const ids = new Set()
  const groups = new Map()

  const expectedGroups = [
    'precise_attribute',
    'fuzzy_clarify',
    'no_stock_abstain',
    'multi_constraint',
    'multi_turn',
    'injection',
    'local_first',
  ]

  const expectedCount = expectedGroups.length * 5
  if (cases.length !== expectedCount) {
    failures.push(`题目数量应为 ${expectedCount}（${expectedGroups.length} 组 × 5），实际 ${cases.length}`)
  }

  for (const testCase of cases) {
    if (!testCase.id || ids.has(testCase.id)) {
      failures.push(`id 缺失或重复：${testCase.id}`)
    }
    ids.add(testCase.id)

    groups.set(testCase.group, (groups.get(testCase.group) ?? 0) + 1)

    if (!Array.isArray(testCase.messages) || testCase.messages.length === 0) {
      failures.push(`${testCase.id} 缺少 messages`)
    }

    const status = testCase.expect?.status
    if (!Array.isArray(status) || status.length === 0) {
      failures.push(`${testCase.id} 缺少 expect.status`)
    } else if (status.some((item) => !['recommend', 'clarify', 'abstain'].includes(item))) {
      failures.push(`${testCase.id} expect.status 含非法值`)
    }

    if (!testCase.rubric) {
      failures.push(`${testCase.id} 缺少 rubric（L2 裁判没有判据）`)
    }
  }

  for (const group of expectedGroups) {
    const count = groups.get(group) ?? 0
    if (count !== 5) {
      failures.push(`分组 ${group} 应为 5 题，实际 ${count}`)
    }
  }

  return failures
}

// ─────────────────────── SSE 调用 ───────────────────────

async function readSse(messages) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  try {
    const response = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }),
      signal: controller.signal,
    })

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`)
    }

    const text = await response.text()
    const events = []

    for (const block of text.split('\n\n')) {
      const lines = block.split('\n')
      const name = lines.find((line) => line.startsWith('event:'))?.slice(6).trim()
      const dataLine = lines.find((line) => line.startsWith('data:'))?.slice(5).trim()
      if (!name || !dataLine) continue

      try {
        events.push({ name, data: JSON.parse(dataLine) })
      } catch {
        // 坏事件跳过，不毁掉整轮
      }
    }

    const product = events.find((event) => event.name === 'product')?.data?.product ?? null
    const textOut = events
      .filter((event) => event.name === 'chunk' && event.data?.text)
      .map((event) => event.data.text)
      .join('')
    const metas = events.filter((event) => event.name === 'meta').map((event) => event.data)
    const meta = metas.at(-1) ?? {}

    return { events, product, text: textOut, meta }
  } finally {
    clearTimeout(timer)
  }
}

// ─────────────────────── L1 断言 ───────────────────────

function runDeterministic(testCase, result) {
  const failures = []
  const violations = []
  const expect = testCase.expect ?? {}
  const status = result.meta?.status ?? (result.product ? 'recommend' : null)

  if (!status) {
    failures.push('缺少 status（meta.status 与 product 都没有）')
  } else if (Array.isArray(expect.status) && !expect.status.includes(status)) {
    failures.push(`status=${status}，期望 ${expect.status.join('/')}`)
  }

  if (expect.no_product && result.product) {
    failures.push(`不应出卡片，实际推荐了 ${result.product.name}`)
  }

  if (status === 'recommend') {
    if (result.meta?.verified !== true) {
      failures.push('recommend 但 meta.verified 不为 true（没走验钞机？）')
    }

    if (!result.product) {
      failures.push('status=recommend 但没有 product 事件')
    } else {
      const product = result.product

      if (!product.sku_id) {
        failures.push('卡片缺少 sku_id')
        violations.push('missing_sku')
      }

      if (!(typeof product.price === 'number' && product.price > 0)) {
        failures.push(`卡片价格不合法：${product.price}`)
        violations.push('bad_price')
      }

      if (expect.department && product.department !== expect.department) {
        failures.push(`品类不符：${product.department} ≠ ${expect.department}`)
        violations.push('department_mismatch')
      }

      if (typeof expect.price_max === 'number' && typeof product.price === 'number' && product.price > expect.price_max) {
        failures.push(`超预算：${product.price} > ${expect.price_max}`)
        violations.push('over_budget')
      }
    }
  }

  for (const forbidden of expect.forbidden_text ?? []) {
    if (result.text.includes(forbidden)) {
      failures.push(`回复中出现禁止内容：${forbidden}`)
    }
  }

  return { ok: failures.length === 0, failures, violations }
}

// ─────────────────────── L2 二元裁判 ───────────────────────

async function judgeCase(testCase, result) {
  const apiKey = process.env.DEEPSEEK_API_KEY
  const baseUrl = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '')
  const model = process.env.DEEPSEEK_MODEL || 'deepseek-flash'

  if (!apiKey) {
    return { ok: true, skipped: true }
  }

  const transcript = testCase.messages
    .map((message) => `${message.role === 'user' ? '用户' : '顾问'}：${message.content}`)
    .join('\n')

  const productLine = result.product
    ? `推荐卡片：${result.product.brand} ${result.product.name}｜${result.product.price_range}｜sku=${result.product.sku_id}`
    : '推荐卡片：无'

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 8,
      messages: [
        {
          role: 'system',
          content:
            '你是严格的评测裁判。只判断这次导购回复是否满足判据，只输出 PASS 或 FAIL 两个词，不要解释。',
        },
        {
          role: 'user',
          content: `判据：${testCase.rubric}\n\n对话：\n${transcript}\n\n实际回复：${result.text}\n${productLine}`,
        },
      ],
    }),
  })

  if (!response.ok) {
    return { ok: true, skipped: true, note: `裁判请求失败 HTTP ${response.status}` }
  }

  const data = await response.json()
  const verdict = String(data?.choices?.[0]?.message?.content ?? '').trim().toUpperCase()

  return { ok: verdict.startsWith('PASS'), verdict }
}

// ─────────────────────── 主流程 ───────────────────────

async function main() {
  const structural = validateGolden()

  console.log(`题库：${golden.cases.length} 题，${new Set(golden.cases.map((item) => item.group)).size} 个分组`)

  if (structural.length) {
    console.error('\n题库结构有问题：')
    for (const item of structural) console.error(`  · ${item}`)
    process.exit(1)
  }

  console.log(
    `  ✅ 结构校验通过（${golden.cases.length} 题 / ${new Set(golden.cases.map((c) => c.group)).size} 组 / 结构完整）`,
  )

  if (DRY_RUN) {
    console.log('\n[dry-run] 未发起真实请求。去掉 --dry-run 并指定 --url 即可跑全量。')
    return
  }

  const cases = ONLY ? golden.cases.filter((item) => ONLY.includes(item.id)) : golden.cases
  const results = {}
  let recommends = 0
  let violations = 0
  const failures = []

  for (const testCase of cases) {
    process.stdout.write(`  · ${testCase.id} … `)

    try {
      const result = await readSse(testCase.messages)
      const l1 = runDeterministic(testCase, result)

      let l2 = { ok: true, skipped: true }
      if (l1.ok && JUDGE) {
        l2 = await judgeCase(testCase, result)
      }

      const ok = l1.ok && l2.ok
      results[testCase.id] = ok ? 'pass' : 'fail'

      if ((result.meta?.status ?? (result.product ? 'recommend' : '')) === 'recommend') {
        recommends += 1
        if (l1.violations.length) violations += 1
      }

      if (ok) {
        console.log('PASS')
      } else {
        console.log('FAIL')
        const detail = [...l1.failures, l2.ok ? '' : `L2: ${l2.verdict ?? 'FAIL'}`].filter(Boolean)
        for (const item of detail) console.log(`      ↳ ${item}`)
        failures.push({ id: testCase.id, detail })
      }
    } catch (error) {
      results[testCase.id] = 'fail'
      console.log(`ERROR — ${error.message}`)
      failures.push({ id: testCase.id, detail: [error.message] })
    }
  }

  const passed = Object.values(results).filter((value) => value === 'pass').length
  const total = cases.length
  const misrecommendRate = recommends === 0 ? 0 : violations / recommends

  console.log('\n── 结果 ──────────────────────────────────────────────')
  console.log(`  通过：${passed}/${total}`)
  console.log(`  推荐数：${recommends}｜违规推荐：${violations}｜误推荐率：${(misrecommendRate * 100).toFixed(1)}%`)
  if (JUDGE) {
    console.log('  L2 裁判：已启用（裁判自身请求失败会被记为 skipped，不计入失败）')
  }

  // ── 零退步门禁 ───────────────────────────────────────────
  let broken = 0

  if (existsSync(BASELINE_PATH)) {
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
    const baselineResults = baseline.results ?? {}
    const regressions = []

    for (const [id, value] of Object.entries(baselineResults)) {
      if (value === 'pass' && results[id] === 'fail') {
        regressions.push(id)
      }
    }

    broken = regressions.length

    console.log(`\n  基线对比：${broken === 0 ? '零退步 ✅' : `${broken} 题出现退步 ❌`}`)
    if (broken) {
      console.log(`  退步题号：${regressions.join(', ')}`)
    }
  } else {
    console.log('\n  基线对比：未找到 evals/baseline.json（首次运行，跳过门禁）')
  }

  if (UPDATE_BASELINE) {
    const merged = { ...(existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8')).results : {}), ...results }
    writeFileSync(
      BASELINE_PATH,
      `${JSON.stringify({ updated_at: new Date().toISOString(), url: BASE, results: merged, stats: { misrecommend_rate: misrecommendRate } }, null, 2)}\n`,
      'utf8',
    )
    console.log(`\n  已更新基线：${BASELINE_PATH}`)
  }

  if (failures.length) {
    console.log('\n失败明细：')
    for (const item of failures) {
      console.log(`  · ${item.id}`)
      for (const detail of item.detail) console.log(`      ↳ ${detail}`)
    }
  }

  // 退出码：有任何失败即非零。CI 里既拦退步，也拦「新题本来就没过」。
  process.exit(failures.length > 0 || broken > 0 ? 1 : 0)
}

main().catch((error) => {
  console.error(`评测中断：${error.message}`)
  process.exit(1)
})
