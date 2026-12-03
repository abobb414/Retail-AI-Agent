#!/usr/bin/env node
/**
 * 全库可召回体检脚本（Task 5.2）
 *
 * 从 productFacets.json + realProductsEnriched.json 按品类/品牌分层抽样 N 件商品，
 * 为每件生成贴近真实用户的查询句，并发请求 Worker `/api/candidates`，统计：
 *   - Recall@12（目标商品进入 Top 12 比例）
 *   - Recall@3（目标商品进入 Top 3 比例）
 *   - 各品类（department）命中率
 *   - 未命中的「低曝光商品样本清单」
 *
 * 用法：
 *   node scripts/audit-recall.mjs
 *   node scripts/audit-recall.mjs --sample=25
 *   node scripts/audit-recall.mjs --sample=40 --url=https://retail-ai-agent-worker.abobb-retail-ai-agent.workers.dev/api/candidates
 */

import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_URL = "https://retail-ai-agent-worker.abobb-retail-ai-agent.workers.dev/api/candidates";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const args = process.argv.slice(2);
const SAMPLE_SIZE = Math.max(1, parseIntArg("--sample=", 25));
const WORKER_URL = parseStringArg("--url=", DEFAULT_URL);
const CONCURRENCY = Math.max(1, Math.min(12, parseIntArg("--concurrency=", 5)));
const SEED = parseIntArg("--seed=", 20261203);
const TIMEOUT_MS = Math.max(3000, parseIntArg("--timeout=", 20_000));
const JSON_OUTPUT = args.includes("--json");

function parseStringArg(prefix, fallback) {
  const raw = args.find((arg) => arg.startsWith(prefix));
  return raw ? raw.slice(prefix.length).trim() || fallback : fallback;
}

function parseIntArg(prefix, fallback) {
  const raw = args.find((arg) => arg.startsWith(prefix));
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.slice(prefix.length), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffle(items, rng) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * 按 department + brand 分层轮询抽样，保证各品类与各品牌均被覆盖。
 */
function stratifiedSample(records, sampleSize, seed) {
  const rng = createRng(seed);
  const byDepartment = new Map();

  for (const record of records) {
    const dept = record.facet.department || "other";
    if (!byDepartment.has(dept)) byDepartment.set(dept, new Map());
    const byBrand = byDepartment.get(dept);
    const brand = record.facet.brand || "unknown";
    if (!byBrand.has(brand)) byBrand.set(brand, []);
    byBrand.get(brand).push(record);
  }

  // 每个 (department, brand) 桶内部打乱顺序，并在 department 内按品牌轮询展开
  const deptQueues = [];
  const deptNames = [...byDepartment.keys()].sort();
  for (const dept of deptNames) {
    const byBrand = byDepartment.get(dept);
    const brandLists = shuffle([...byBrand.values()].map((list) => shuffle(list, rng)), rng);
    const interleaved = [];
    let idx = 0;
    let remaining = true;
    while (remaining) {
      remaining = false;
      for (const list of brandLists) {
        if (idx < list.length) {
          interleaved.push(list[idx]);
          remaining = true;
        }
      }
      idx += 1;
    }
    deptQueues.push({ dept, items: interleaved, cursor: 0 });
  }

  // 按品类轮询抽取，优先保证每个品类至少抽到 1 件，再按剩余容量均匀分配
  const selected = [];
  const selectedIds = new Set();
  let progressed = true;
  while (selected.length < sampleSize && progressed) {
    progressed = false;
    for (const queue of deptQueues) {
      if (selected.length >= sampleSize) break;
      while (queue.cursor < queue.items.length) {
        const candidate = queue.items[queue.cursor];
        queue.cursor += 1;
        if (!selectedIds.has(candidate.facet.id)) {
          selectedIds.add(candidate.facet.id);
          selected.push(candidate);
          progressed = true;
          break;
        }
      }
    }
  }

  return selected;
}

/**
 * 为商品生成贴近真实用户的导购查询句，例如：
 *   - "{品牌} {子类} {核心词}"
 *   - "{品类} {核心卖点}"
 */
function buildUserQuery(facet, enriched, index) {
  const brand = String(facet.brand ?? enriched?.brand ?? "").trim();
  const name = String(facet.name ?? enriched?.name ?? "").trim();
  const subcategory = String(facet.subcategory ?? "").trim();
  const cleanName = name
    .replace(/\|.*$/g, "")
    .replace(/\b[A-Z0-9]{2,4}[-_][A-Z0-9]{2,}\b/g, "")
    .replace(/【[^】]*】/g, "")
    .replace(/\s+/g, " ")
    .trim();

  // 提炼商品名中的核心词段（去掉品牌重复和过长后缀）
  const brandLower = brand.toLowerCase();
  const tokens = cleanName
    .split(/[\s/·・,，()（）]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.toLowerCase() !== brandLower);

  const highlightTokens = tokens.slice(0, 3).join(" ");
  const subLabel = subcategory && subcategory !== "其他" ? subcategory : "";
  const budgetHint =
    typeof facet.price_cny === "number" && facet.price_cny > 0
      ? `预算${Math.ceil((facet.price_cny * 1.25) / 100) * 100}以内`
      : "";

  // 交替使用「品牌 + 品类/关键词」与「品类 + 核心卖点 + 预算」两种自然表达
  if (index % 3 === 2 && subLabel && highlightTokens) {
    return [subLabel, highlightTokens, budgetHint].filter(Boolean).join(" ").trim();
  }

  if (brand && highlightTokens) {
    const includesSub = subLabel && highlightTokens.includes(subLabel);
    return [brand, includesSub ? "" : subLabel, highlightTokens].filter(Boolean).join(" ").trim();
  }

  return [brand, subLabel, cleanName.slice(0, 24)].filter(Boolean).join(" ").trim();
}

async function queryCandidates(url, message) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": BROWSER_UA,
      },
      body: JSON.stringify({ message }),
      signal: controller.signal,
    });

    const elapsedMs = Date.now() - startedAt;
    if (!response.ok) {
      const snippet = (await response.text()).slice(0, 200);
      return { ok: false, error: `HTTP ${response.status}: ${snippet}`, elapsedMs, ids: [], candidates: [] };
    }

    const data = await response.json();
    const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
    const ids = Array.isArray(data?.valid_ids)
      ? data.valid_ids
      : candidates.map((item) => item?.sku_id).filter(Boolean);

    return {
      ok: true,
      elapsedMs,
      retrievalMs: typeof data?.retrieval_ms === "number" ? data.retrieval_ms : elapsedMs,
      ids,
      candidates,
      profile: data?.profile ?? null,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      elapsedMs: Date.now() - startedAt,
      ids: [],
      candidates: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

async function mapConcurrent(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function pct(hit, total) {
  if (!total) return "0.0%";
  return `${((hit / total) * 100).toFixed(1)}%`;
}

async function main() {
  const facetsPath = join(ROOT, "frontend/server/data/productFacets.json");
  const enrichedPath = join(ROOT, "frontend/server/data/realProductsEnriched.json");

  const [facetsRaw, enrichedRaw] = await Promise.all([
    readFile(facetsPath, "utf8").then((raw) => JSON.parse(raw)),
    readFile(enrichedPath, "utf8").then((raw) => JSON.parse(raw)),
  ]);

  const facetList = Array.isArray(facetsRaw) ? facetsRaw : facetsRaw.products ?? [];
  const enrichedList = Array.isArray(enrichedRaw) ? enrichedRaw : enrichedRaw.products ?? [];
  const enrichedById = new Map(enrichedList.map((item) => [String(item.id), item]));

  const pricedRecords = facetList
    .filter((facet) => facet?.id && facet?.name && typeof facet.price_cny === "number" && facet.price_cny > 0)
    .map((facet) => ({ facet, enriched: enrichedById.get(String(facet.id)) ?? null }));

  const pool =
    pricedRecords.length >= SAMPLE_SIZE
      ? pricedRecords
      : facetList
          .filter((facet) => facet?.id && facet?.name)
          .map((facet) => ({ facet, enriched: enrichedById.get(String(facet.id)) ?? null }));

  const sampled = stratifiedSample(pool, Math.min(SAMPLE_SIZE, pool.length), SEED);
  const tasks = sampled.map((record, index) => ({
    ...record,
    query: buildUserQuery(record.facet, record.enriched, index),
  }));

  if (!JSON_OUTPUT) {
    console.log(`全库可召回体检：抽样 ${tasks.length} 件（样本池 ${pool.length} 件，并发 ${CONCURRENCY}）`);
    console.log(`目标接口：${WORKER_URL}\n`);
  }

  const outcomes = await mapConcurrent(tasks, CONCURRENCY, async (task) => {
    const res = await queryCandidates(WORKER_URL, task.query);
    const rank = res.ids.indexOf(task.facet.id);
    const hit12 = rank >= 0 && rank < 12;
    const hit3 = rank >= 0 && rank < 3;

    return {
      sku_id: task.facet.id,
      brand: task.facet.brand,
      department: task.facet.department,
      product_type: task.facet.product_type,
      name: task.facet.name,
      price_cny: task.facet.price_cny,
      query: task.query,
      ok: res.ok,
      error: res.error ?? null,
      rank: rank >= 0 ? rank + 1 : null,
      hit3,
      hit12,
      returned_count: res.ids.length,
      elapsed_ms: res.elapsedMs,
      top3_returned: res.candidates.slice(0, 3).map((c) => `${c.sku_id} (${c.brand} ${c.name})`),
    };
  });

  const validOutcomes = outcomes.filter((item) => item.ok);
  const errorOutcomes = outcomes.filter((item) => !item.ok);
  const hit12Count = validOutcomes.filter((item) => item.hit12).length;
  const hit3Count = validOutcomes.filter((item) => item.hit3).length;
  const avgMs = validOutcomes.length
    ? Math.round(validOutcomes.reduce((sum, item) => sum + item.elapsed_ms, 0) / validOutcomes.length)
    : null;

  // 各品类命中率统计
  const byDepartment = {};
  for (const item of validOutcomes) {
    const dept = item.department || "other";
    if (!byDepartment[dept]) byDepartment[dept] = { total: 0, hit3: 0, hit12: 0 };
    byDepartment[dept].total += 1;
    if (item.hit3) byDepartment[dept].hit3 += 1;
    if (item.hit12) byDepartment[dept].hit12 += 1;
  }

  const missed = validOutcomes.filter((item) => !item.hit12);

  const report = {
    url: WORKER_URL,
    sample_size: tasks.length,
    succeeded: validOutcomes.length,
    failed_requests: errorOutcomes.length,
    recall_at_12: validOutcomes.length ? Number(((hit12Count / validOutcomes.length) * 100).toFixed(1)) : 0,
    recall_at_3: validOutcomes.length ? Number(((hit3Count / validOutcomes.length) * 100).toFixed(1)) : 0,
    avg_latency_ms: avgMs,
    by_department: byDepartment,
    low_exposure_samples: missed.map((item) => ({
      sku_id: item.sku_id,
      brand: item.brand,
      department: item.department,
      product_type: item.product_type,
      name: item.name,
      query: item.query,
      returned_count: item.returned_count,
      top3_returned: item.top3_returned,
    })),
    errors: errorOutcomes.map((item) => ({
      sku_id: item.sku_id,
      query: item.query,
      error: item.error,
    })),
  };

  if (JSON_OUTPUT) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log("── 核心召回指标 ──────────────────────────────────────");
  console.log(`  Recall@12：${hit12Count}/${validOutcomes.length} (${pct(hit12Count, validOutcomes.length)})`);
  console.log(`  Recall@3 ：${hit3Count}/${validOutcomes.length} (${pct(hit3Count, validOutcomes.length)})`);
  console.log(`  平均耗时 ：${avgMs !== null ? `${avgMs} ms` : "N/A"}｜请求失败：${errorOutcomes.length}`);

  console.log("\n── 各品类命中率 ──────────────────────────────────────");
  for (const [dept, stats] of Object.entries(byDepartment).sort((a, b) => b[1].total - a[1].total)) {
    console.log(
      `  ${dept.padEnd(16)} Recall@12=${String(stats.hit12).padStart(2)}/${String(stats.total).padEnd(2)} (${pct(stats.hit12, stats.total).padStart(5)})  |  Recall@3=${String(stats.hit3).padStart(2)}/${String(stats.total).padEnd(2)} (${pct(stats.hit3, stats.total).padStart(5)})`,
    );
  }

  if (missed.length) {
    console.log(`\n── 低曝光商品样本清单（未进入 Top 12，共 ${missed.length} 件） ──`);
    for (const item of missed) {
      console.log(`  · [${item.department}/${item.product_type}] ${item.sku_id} | ${item.brand} ${item.name}`);
      console.log(`      查询句：${item.query}（返回 ${item.returned_count} 条）`);
      if (item.top3_returned.length) {
        console.log(`      Top3  ：${item.top3_returned.join(" ; ")}`);
      }
    }
  } else if (validOutcomes.length > 0) {
    console.log("\n✅ 全部抽样商品均进入 Top 12，无低曝光样本。");
  }

  if (errorOutcomes.length) {
    console.log(`\n── 请求失败样本（共 ${errorOutcomes.length} 条） ──`);
    for (const item of errorOutcomes.slice(0, 10)) {
      console.log(`  · ${item.sku_id} (${item.query}) -> ${item.error}`);
    }
  }
}

main().catch((error) => {
  console.error(`召回体检执行失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
