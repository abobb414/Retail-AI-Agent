/**
 * D1 schema:
 *
 * CREATE TABLE IF NOT EXISTS products (
 *     id TEXT PRIMARY KEY,
 *     vector_id TEXT UNIQUE,
 *     name TEXT NOT NULL,
 *     brand TEXT,
 *     price REAL,
 *     price_display TEXT,
 *     url TEXT,
 *     description TEXT,
 *     image TEXT,
 *     ideal_for TEXT,
 *     avoid_for TEXT,
 *     department TEXT,
 *     product_type TEXT,
 *     subcategory TEXT,
 *     gender TEXT,
 *     size_options TEXT,
 *     attributes TEXT
 * );
 *
 * If you already created the smaller table from the first import version, add:
 *
 * ALTER TABLE products ADD COLUMN vector_id TEXT;
 * ALTER TABLE products ADD COLUMN brand TEXT;
 * ALTER TABLE products ADD COLUMN price_display TEXT;
 * ALTER TABLE products ADD COLUMN image TEXT;
 * ALTER TABLE products ADD COLUMN ideal_for TEXT;
 * ALTER TABLE products ADD COLUMN avoid_for TEXT;
 * CREATE UNIQUE INDEX IF NOT EXISTS products_vector_id_idx ON products(vector_id);
 */

export interface Env {
  DB: D1Database;
  VECTOR_INDEX: VectorizeIndex;
  AI: Ai;
  /** 商品图 R2 桶（可选：未绑定时 Worker 只是不做回源，不影响检索）。 */
  PRODUCT_IMAGES?: R2Bucket;
  /** 商品入库口令（wrangler secret put INGEST_TOKEN）。未配置则入库接口整体关闭。 */
  INGEST_TOKEN?: string;
  /** 可选：检索接口鉴权口令（wrangler secret put WORKER_API_TOKEN）。未配置时默认放行，避免误杀现有调用。 */
  WORKER_API_TOKEN?: string;
}

import {
  DEPARTMENT_LABELS,
  brandMatches,
  detectRequestProfile,
  getProductTypeLabel,
  getSearchTerms,
  getSpecificIntentLabel,
  getSpecificIntentTerms,
  normalizeText,
  type Department,
  type Gender,
  type RequestProfile,
} from "./catalogTaxonomy.ts";
import {
  buildSpecBadges,
  parseSpecsJson,
  type SpecBadge,
  type SpecRecord,
} from "./specSchemas.ts";
import {
  checkSceneConstraints,
  describeSceneConstraints,
  hasSceneConstraints,
  parseSceneConstraints,
  resolveSceneConstraints,
  type AmbientConstraintInput,
  type SceneConstraints,
} from "./sceneConstraints.ts";

type RawProduct = {
  id: string;
  name: string;
  brand?: string;
  category?: string;
  source_category?: string;
  price_range?: string;
  materials?: string;
  craftsmanship?: string;
  signature_specs?: string[];
  style_tags?: string[];
  room_tags?: string[];
  pairing_note?: string;
  scenarios?: string[];
  source_url?: string;
  image?: string;
  feature?: string;
  keywords?: string[];
  ideal_for?: string[];
  avoid_for?: string[];
  department?: Department;
  product_type?: string;
  subcategory?: string;
  gender?: Gender | null;
  size_options?: string[];
  attributes?: Record<string, unknown>;
  price_cny?: number | null;
  price_display?: string;
};

type CleanProduct = {
  id: string;
  vectorId: string;
  name: string;
  brand: string;
  price: number;
  priceDisplay: string;
  url: string;
  description: string;
  image: string;
  idealFor: string[];
  avoidFor: string[];
  department: Department;
  productType: string;
  subcategory: string;
  gender: Gender | null;
  sizeOptions: string[];
  attributes: Record<string, unknown>;
  embeddingText: string;
};

type ProductRow = {
  id: string;
  vector_id: string | null;
  name: string;
  brand: string | null;
  price: number | null;
  price_display: string | null;
  url: string | null;
  description: string | null;
  image: string | null;
  ideal_for: string | null;
  avoid_for: string | null;
  department: Department | null;
  product_type: string | null;
  subcategory: string | null;
  gender: Gender | null;
  size_options: string | null;
  attributes: string | null;
  image_status: string | null;
  temp_min_c: number | null;
  weather_protection: string | null;
  specs_json: string | null;
  specs_source: string | null;
  is_verified: number | null;
};

type ProductContext = {
  id: string;
  vector_id: string;
  name: string;
  brand: string;
  price: number;
  price_display: string;
  url: string;
  description: string;
  image: string;
  ideal_for: string[];
  avoid_for: string[];
  department: Department;
  product_type: string;
  subcategory: string;
  gender: Gender | null;
  size_options: string[];
  attributes: Record<string, unknown>;
  vector_score: number;
  /** 图片状态，决定前端是否走品牌规格卡降级。 */
  image_status: "r2_verified" | "source_verified" | "missing" | "unknown";
  temp_min_c: number | null;
  weather_protection: string | null;
  specs: SpecRecord;
  specs_source: string | null;
  is_verified: boolean;
  /** 已核实参数徽章（最多 3 个），由后端统一算，前端只渲染。 */
  spec_badges: SpecBadge[];
  /** 融合排序分（RRF + 软加权），仅用于排序与观测。 */
  rank_score: number;
  /** 场景约束判定：verified / unknown（参数缺失）。violated 已被过滤掉。 */
  constraint_status?: "verified" | "unknown";
  /** 缺失的条件，用于给模型提示「哪些参数没核实」。 */
  constraint_missing?: string[];
};

type ChatPayload = {
  message: string;
  /**
   * 实时背景（目前是气温/风力），由前端「只在需要时才联网」查到后带进来。
   * 它只作为筛选参数参与约束计算，绝不充当商品数据源。
   */
  ambient?: AmbientInput | null;
  /** 本会话已展示过的 SKU ID 列表，用于多轮去重（最多 50 个）。 */
  excluded_sku_ids?: string[];
};

type AmbientInput = {
  temp_min_c?: number | null;
  wind_level?: string | null;
  summary?: string | null;
};

type AiEmbeddingResponse = {
  data?: number[][] | number[];
  shape?: number[];
};

type RecommendedProduct = {
  id: string;
  /** 与 id 同值，显式给出方便前后端统一叫「货号」。 */
  sku_id: string;
  name: string;
  brand: string;
  category: string;
  department: string;
  product_type: string;
  gender: Gender | null;
  attributes: Record<string, unknown>;
  /** 数值价格。红线：这里永远是 > 0 的真实价格，前端拿它做二次断言。 */
  price: number;
  price_display: string;
  image: string;
  image_status: "r2_verified" | "source_verified" | "missing" | "unknown";
  spec_badges: SpecBadge[];
  is_verified: boolean;
  url: string;
  why_buy: string;
  ideal_for: string[];
  avoid_for: string[];
  next_step_tip: string;
};

/**
 * 三态输出契约（G2）：recommend / clarify / abstain。
 * `stage` 是历史字段，前端与 system-test 还在用，故保留并与 status 一一对应。
 */
type ChatStatus = "recommend" | "clarify" | "abstain";

type ChatResponse = {
  chat_reply: string;
  status: ChatStatus;
  recommended_product: RecommendedProduct | null;
  stage?: "clarify_slots" | "rag_recommendation" | "no_vector_match";
  /** 命中的场景约束（人话版），便于前端显示「我按什么条件筛的」。 */
  constraints_note?: string;
};

/** 给 LLM 选品用的候选响应（G1：只注入 Top 8–12 条精简字段）。 */
type CandidatesResponse = {
  ok: true;
  candidates: Array<{
    sku_id: string;
    name: string;
    brand: string;
    category: string;
    department: string;
    price: number;
    price_display: string;
    image_status: string;
    is_verified: boolean;
    constraint_status: "verified" | "unknown";
    spec_badges: SpecBadge[];
    /** 一句话卖点，压缩到 40 字以内，避免把长篇营销文案塞进 prompt。 */
    highlight: string;
    url: string;
    image: string;
  }>;
  constraints: {
    note: string;
    evidence: string[];
  };
  /** 用来做「验钞机」的合法 ID 集合，前端不必再算一遍。 */
  valid_ids: string[];
};

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;
const INGEST_BATCH_SIZE = 8;
const VECTOR_TOP_K = 40;
const LEXICAL_TOP_K = 120;
/** 注入给模型 / 返回给前端的候选上限。超过 12 条只会稀释模型注意力。 */
const MAX_CANDIDATES = 12;
/** 单次请求允许排除的已展示 SKU 上限。 */
const MAX_EXCLUDED_SKU_IDS = 50;
/** RRF 的平滑常数，业界默认 60。 */
const RRF_K = 60;

/**
 * 商品表统一取列。
 *
 * 三条检索（结构化 / 词法 / 语义）必须共用同一份列清单 —— 之前是各自手写 SELECT，
 * 加字段时漏掉一条，那条链路就会静默返回 undefined，前端表现为「有的商品有图有的是空」。
 */
const PRODUCT_COLUMNS = `id, vector_id, name, brand, price, price_display, url, description, image,
       ideal_for, avoid_for, department, product_type, subcategory, gender, size_options, attributes,
       image_status, temp_min_c, weather_protection, specs_json, specs_source, is_verified`;
const textEncoder = new TextEncoder();

const jsonHeaders = {
  "content-type": "application/json; charset=utf-8",
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(),
      });
    }

    const url = new URL(request.url);

    try {
      if (
        url.pathname === "/api/chat" ||
        url.pathname === "/api/candidates" ||
        url.pathname === "/api/products/by-ids"
      ) {
        assertWorkerApiAuth(request, env);
      }

      if (url.pathname === "/api/chat") {
        return await handleChat(request, env);
      }

      if (url.pathname === "/api/candidates") {
        return await handleCandidates(request, env);
      }

      if (url.pathname === "/api/products/by-ids") {
        return await handleProductsByIds(request, env);
      }

      return await handleIngest(request, env);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "Worker request failed",
          path: url.pathname,
          error: error instanceof Error ? error.message : String(error),
        }),
      );

      return jsonResponse(
        {
          ok: false,
          error: error instanceof Error ? error.message : "Unknown worker error.",
        },
        error instanceof HttpError ? error.status : 500,
      );
    }
  },
};

async function handleChat(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "Method Not Allowed. Please use POST." },
      405,
      { Allow: "POST, OPTIONS" },
    );
  }

  const payload = validateChatPayload(await parseJsonBody(request));
  const profile = detectRequestProfile(payload.message);
  let products: ProductContext[] | null = null;

  // A concrete category with a stated budget is searchable now. If the catalog
  // has no exact candidate, return that fact instead of delaying the answer and
  // risking a recommendation from a neighboring category.
  if (profile.department && profile.productType && profile.budget !== null) {
    products = await retrieveProductsForMessage(env, payload.message);

    if (products.length === 0) {
      const nearestProduct = await findNearestProductForMessage(env, payload.message);
      return jsonResponse(buildNoMatchResponse(payload.message, nearestProduct), 200);
    }
  }

  const clarificationReply = getClarificationReply(payload.message);

  if (clarificationReply) {
    return jsonResponse(
      {
        chat_reply: clarificationReply,
        recommended_product: null,
        stage: "clarify_slots",
      },
      200,
    );
  }

  products ??= await retrieveProductsForMessage(env, payload.message);

  if (products.length === 0) {
    const nearestProduct = await findNearestProductForMessage(env, payload.message);
    return jsonResponse(buildNoMatchResponse(payload.message, nearestProduct), 200);
  }

  return jsonResponse(buildRecommendationResponse(payload.message, products[0]), 200);
}

/** 卡片载荷（Nuxt 验钞机回填时直接用这个形状，不再二次转换）。 */
function toCardPayload(product: ProductContext) {
  return {
    sku_id: product.id,
    name: product.name,
    brand: product.brand,
    category: DEPARTMENT_LABELS[product.department],
    department: product.department,
    product_type: product.product_type,
    gender: product.gender,
    price: product.price,
    price_display: product.price_display,
    image: product.image,
    image_status: product.image_status,
    url: product.url,
    spec_badges: product.spec_badges,
    is_verified: product.is_verified,
    ideal_for: product.ideal_for,
    avoid_for: product.avoid_for,
  };
}

/**
 * 候选接口：给 Nuxt 的「LLM 从候选里挑一款」用（G1/G7）。
 *
 * 这个接口是整条链路的事实来源：模型只能从这里给的 sku_id 里选，
 * 选完再由 /api/products/by-ids 回读一次，卡片字段一律以回读结果为准。
 */
async function handleCandidates(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ ok: false, error: "Method Not Allowed. Please use POST." }, 405, { Allow: "POST, OPTIONS" });
  }

  const payload = validateChatPayload(await parseJsonBody(request));
  const startedAt = Date.now();
  const constraints = resolveSceneConstraints(payload.message, payload.ambient);
  const profile = detectRequestProfile(payload.message);
  const products = await retrieveProductsForMessage(
    env,
    payload.message,
    payload.ambient,
    payload.excluded_sku_ids,
  );
  const retrievalMs = Date.now() - startedAt;

  const candidates = products.slice(0, MAX_CANDIDATES).map((product) => ({
    sku_id: product.id,
    name: product.name,
    brand: product.brand,
    category: DEPARTMENT_LABELS[product.department],
    department: product.department,
    price: product.price,
    price_display: product.price_display,
    image_status: product.image_status,
    is_verified: product.is_verified,
    constraint_status: product.constraint_status ?? "unknown",
    spec_badges: product.spec_badges,
    highlight: truncate(product.description || product.name, 48),
    url: product.url,
    image: product.image,
  }));

  return jsonResponse(
    {
      ok: true,
      candidates,
      constraints: {
        note: describeSceneConstraints(constraints),
        evidence: constraints.evidence,
      },
      // 让上层能判断「是没货，还是压根没听懂要买什么」：
      // 前者 abstain，后者 clarify。
      profile: {
        department: profile.department,
        product_type: profile.productType,
        budget: profile.budget,
        gender: profile.gender,
      },
      valid_ids: candidates.map((candidate) => candidate.sku_id),
      retrieval_ms: retrievalMs,
      candidate_count: candidates.length,
    },
    200,
  );
}

/** 按 SKU 回读：验钞机与卡片回填的唯一入口。price <= 0 的一律不返回。 */
async function handleProductsByIds(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ ok: false, error: "Method Not Allowed. Please use POST." }, 405, { Allow: "POST, OPTIONS" });
  }

  const body = await parseJsonBody(request);
  const rawIds = (body as { ids?: unknown })?.ids;
  const ids = Array.isArray(rawIds)
    ? [...new Set(rawIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))].slice(0, 30)
    : [];

  if (ids.length === 0) {
    throw new HttpError(400, 'Request body must include a non-empty "ids" string array.');
  }

  const placeholders = ids.map(() => "?").join(", ");
  const result = await env.DB.prepare(
    `SELECT ${PRODUCT_COLUMNS}
     FROM products
     WHERE price > 0 AND id IN (${placeholders})`,
  )
    .bind(...ids)
    .all<ProductRow>();

  const products = (result.results ?? []).map((row) => toCardPayload(rowToProductContext(row, 0)));
  const foundIds = new Set(products.map((product) => product.sku_id));

  return jsonResponse(
    {
      ok: true,
      products,
      // 请求了但查不到（或价格不合法）的 ID —— 调用方据此判断「模型编了货号」。
      rejected_ids: ids.filter((id) => !foundIds.has(id)),
    },
    200,
  );
}

async function handleIngest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "Method Not Allowed. Please use POST." },
      405,
      { Allow: "POST, OPTIONS" },
    );
  }

  // 入库会写 D1 并消耗 embedding 额度，workers.dev 地址是公开的，必须有口令。
  if (!env.INGEST_TOKEN) {
    throw new HttpError(403, "Ingest is disabled: INGEST_TOKEN is not configured.");
  }

  if (!timingSafeEqual(request.headers.get("x-ingest-token") ?? "", env.INGEST_TOKEN)) {
    throw new HttpError(401, "Invalid ingest token.");
  }

  const payload = await parseJsonBody(request);
  const products = parseProductsPayload(payload);

  if (products.length === 0) {
    throw new HttpError(400, "Request body must contain at least one product.");
  }

  const cleanedProducts = products.map(cleanProduct);
  const result = {
    ok: true,
    received: products.length,
    insertedD1: 0,
    upsertedVectorize: 0,
    batches: 0,
  };

  for (let offset = 0; offset < cleanedProducts.length; offset += INGEST_BATCH_SIZE) {
    const batch = cleanedProducts.slice(offset, offset + INGEST_BATCH_SIZE);
    const vectors = await generateProductVectors(env, batch);

    await writeProductsToD1(env, batch);
    await env.VECTOR_INDEX.upsert(vectors);

    result.insertedD1 += batch.length;
    result.upsertedVectorize += vectors.length;
    result.batches += 1;
  }

  return jsonResponse(result, 200);
}

async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Invalid JSON body.");
  }
}

function validateChatPayload(payload: unknown): ChatPayload {
  if (!payload || typeof payload !== "object") {
    throw new HttpError(400, "Request body must be an object.");
  }

  const message = (payload as Partial<ChatPayload>).message;

  if (typeof message !== "string" || message.trim().length === 0) {
    throw new HttpError(400, 'Request body must include a non-empty "message" string.');
  }

  return {
    message: message.trim(),
    ambient: validateAmbient((payload as Partial<ChatPayload>).ambient),
    excluded_sku_ids: validateExcludedSkuIds((payload as Partial<ChatPayload>).excluded_sku_ids),
  };
}

/**
 * 会话已展示 SKU 排除列表（可选）：非数组或非法元素安全忽略，去重并限制上限。
 */
function validateExcludedSkuIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const seen = new Set<string>();
  const ids: string[] = [];

  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
    if (ids.length >= MAX_EXCLUDED_SKU_IDS) break;
  }

  return ids;
}

/**
 * 实时背景是可选的：字段类型不对就整个丢掉，而不是 400。
 * 这类补充信息缺失只该让筛选变宽松，不该让整轮对话失败。
 */
function validateAmbient(raw: unknown): AmbientInput | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const source = raw as Record<string, unknown>;
  const temp = source.temp_min_c;
  const tempMinC =
    typeof temp === "number" && Number.isFinite(temp) && temp > -60 && temp < 60 ? temp : null;

  const wind = source.wind_level;
  const windLevel = typeof wind === "string" && wind.trim() ? wind.trim().slice(0, 20) : null;

  const summary = source.summary;
  const note = typeof summary === "string" && summary.trim() ? summary.trim().slice(0, 60) : null;

  if (tempMinC === null && !windLevel && !note) {
    return null;
  }

  return { temp_min_c: tempMinC, wind_level: windLevel, summary: note };
}

function parseProductsPayload(payload: unknown): RawProduct[] {
  if (Array.isArray(payload)) {
    return payload.map(validateRawProduct);
  }

  if (
    payload &&
    typeof payload === "object" &&
    "products" in payload &&
    Array.isArray((payload as { products: unknown }).products)
  ) {
    return (payload as { products: unknown[] }).products.map(validateRawProduct);
  }

  throw new HttpError(400, "Invalid request body. Expected a product JSON array.");
}

function validateRawProduct(item: unknown, index: number): RawProduct {
  if (!item || typeof item !== "object") {
    throw new HttpError(400, `Invalid product at index ${index}: item must be an object.`);
  }

  const product = item as Partial<RawProduct>;

  if (!product.id || typeof product.id !== "string") {
    throw new HttpError(400, `Invalid product at index ${index}: id must be a string.`);
  }

  if (!product.name || typeof product.name !== "string") {
    throw new HttpError(400, `Invalid product at index ${index}: name must be a string.`);
  }

  if (product.keywords !== undefined && !Array.isArray(product.keywords)) {
    throw new HttpError(400, `Invalid product at index ${index}: keywords must be an array.`);
  }

  return {
    id: product.id,
    name: product.name,
    brand: typeof product.brand === "string" ? product.brand : "",
    category: typeof product.category === "string" ? product.category : "",
    source_category: typeof product.source_category === "string" ? product.source_category : "",
    price_range: typeof product.price_range === "string" ? product.price_range : "",
    materials: typeof product.materials === "string" ? product.materials : "",
    craftsmanship: typeof product.craftsmanship === "string" ? product.craftsmanship : "",
    signature_specs: normalizeStringArray(product.signature_specs),
    style_tags: normalizeStringArray(product.style_tags),
    room_tags: normalizeStringArray(product.room_tags),
    pairing_note: typeof product.pairing_note === "string" ? product.pairing_note : "",
    scenarios: normalizeStringArray(product.scenarios),
    source_url: typeof product.source_url === "string" ? product.source_url : "",
    image: typeof product.image === "string" ? product.image : "",
    feature: typeof product.feature === "string" ? product.feature : "",
    keywords: normalizeStringArray(product.keywords),
    ideal_for: normalizeStringArray(product.ideal_for),
    avoid_for: normalizeStringArray(product.avoid_for),
    department: isDepartment(product.department) ? product.department : "other",
    product_type: typeof product.product_type === "string" ? product.product_type : "other",
    subcategory: typeof product.subcategory === "string" ? product.subcategory : "",
    gender: isGender(product.gender) ? product.gender : null,
    size_options: normalizeStringArray(product.size_options),
    attributes: isRecord(product.attributes) ? product.attributes : {},
    price_cny: typeof product.price_cny === "number" && Number.isFinite(product.price_cny)
      ? product.price_cny
      : product.price_cny === null
        ? null
        : undefined,
    price_display: typeof product.price_display === "string" ? product.price_display : "",
  };
}

function cleanProduct(item: RawProduct): CleanProduct {
  const keywords = item.keywords ?? [];
  const signatureSpecs = item.signature_specs ?? [];
  const styleTags = item.style_tags ?? [];
  const roomTags = item.room_tags ?? [];
  const scenarios = item.scenarios ?? [];
  const descriptionParts: string[] = [];
  const addDescriptionPart = (value: string | undefined, label = "") => {
    const text = value?.trim();
    if (!text || descriptionParts.some((part) => normalizeText(part) === normalizeText(text))) return;
    descriptionParts.push(label ? `${label}: ${text}` : text);
  };
  const sourceCategory = item.source_category?.trim() || item.category?.trim();
  addDescriptionPart(sourceCategory, "商品分类");
  const normalizedSubcategory = item.subcategory?.trim();
  addDescriptionPart(
    normalizedSubcategory && normalizedSubcategory !== "其他" ? normalizedSubcategory : "",
    "细分类目",
  );
  addDescriptionPart(item.feature, "商品特征");
  if (normalizeText(item.craftsmanship ?? "") !== normalizeText(item.feature ?? "")) {
    addDescriptionPart(item.craftsmanship, "工艺或系列");
  }
  if (normalizeText(item.materials ?? "") !== normalizeText(sourceCategory ?? "")) {
    addDescriptionPart(item.materials, "材质/颜色/系列信息");
  }
  addDescriptionPart(signatureSpecs.length ? signatureSpecs.join("；") : "", "规格");
  addDescriptionPart(styleTags.length ? styleTags.join("、") : "", "风格");
  addDescriptionPart(roomTags.length ? roomTags.join("、") : "", "适用场景/空间");
  addDescriptionPart(scenarios.length ? scenarios.join("、") : "", "使用场景");
  addDescriptionPart(item.pairing_note);
  const description = descriptionParts.join("。 ");
  const price = item.price_cny === null ? 0 : item.price_cny ?? parsePriceFromProduct(item);
  const priceDisplay = item.price_display?.trim() || (price > 0 ? `CNY ${price}` : item.price_cny === null ? "价格以官网为准" : item.price_range?.trim() ?? "价格以官网为准");
  const department = isDepartment(item.department) ? item.department : "other";
  const productType = item.product_type?.trim() || "other";
  const subcategory = item.subcategory?.trim() || "";
  const gender = isGender(item.gender) ? item.gender : null;
  const sizeOptions = item.size_options ?? [];
  const attributes = item.attributes ?? {};
  const avoidFor = (item.avoid_for ?? []).filter((value) => !isGenericAvoidFor(value));

  return {
    id: item.id,
    vectorId: createVectorId(item.id),
    name: item.name.trim(),
    brand: item.brand?.trim() || inferBrand(item),
    price,
    priceDisplay,
    url: item.source_url?.trim() ?? "",
    description,
    image: item.image?.trim() ?? "",
    idealFor: item.ideal_for ?? [],
    avoidFor,
    department,
    productType,
    subcategory,
    gender,
    sizeOptions,
    attributes,
    embeddingText: [
      `商品名称: ${item.name.trim()}`,
      `一级分类: ${DEPARTMENT_LABELS[department]}`,
      `商品类型: ${productType}`,
      subcategory ? `细分类目: ${subcategory}` : "",
      gender ? `性别: ${gender}` : "",
      sizeOptions.length ? `可选尺寸: ${sizeOptions.join(", ")}` : "",
      Object.keys(attributes).length ? `规格属性: ${JSON.stringify(attributes)}` : "",
      `商品描述: ${description}`,
      keywords.length ? `搜索关键词: ${keywords.join(", ")}` : "",
    ].filter(Boolean).join("。"),
  };
}

function parsePrice(priceRange?: string): number {
  if (!priceRange) {
    return 0;
  }

  const match = priceRange.replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : 0;
}

function parsePriceFromProduct(item: RawProduct): number {
  const explicitPrice = [...[item.name, ...(item.keywords ?? []), item.price_range ?? ""].join(" ").matchAll(/(\d{2,6}(?:\.\d+)?)\s*(?:元|块)(?:起)?/g)]
    .map((match) => Number(match[1]))
    .filter((value) => Number.isFinite(value));

  if (explicitPrice.length) return Math.min(...explicitPrice);
  return parsePrice(item.price_range);
}

async function generateSingleEmbedding(env: Env, text: string): Promise<number[]> {
  const response = (await env.AI.run(EMBEDDING_MODEL, { text: [text] })) as AiEmbeddingResponse;
  const [embedding] = normalizeEmbeddingResponse(response, 1);

  if (embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Query embedding dimension mismatch. Expected ${EMBEDDING_DIMENSIONS}, got ${embedding.length}.`,
    );
  }

  return embedding;
}

async function generateProductVectors(
  env: Env,
  products: CleanProduct[],
): Promise<VectorizeVector[]> {
  const response = (await env.AI.run(EMBEDDING_MODEL, {
    text: products.map((product) => product.embeddingText),
  })) as AiEmbeddingResponse;

  const embeddings = normalizeEmbeddingResponse(response, products.length);

  return products.map((product, index) => {
    const values = embeddings[index];

    if (values.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding dimension mismatch for product ${product.id}. Expected ${EMBEDDING_DIMENSIONS}, got ${values.length}.`,
      );
    }

    return {
      id: product.vectorId,
      values,
    };
  });
}

function normalizeEmbeddingResponse(
  response: AiEmbeddingResponse,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(response.data)) {
    throw new Error("Workers AI embedding response is missing data.");
  }

  const data = response.data;
  const embeddings = Array.isArray(data[0]) ? (data as number[][]) : [data as number[]];

  if (embeddings.length !== expectedCount) {
    throw new Error(
      `Embedding count mismatch. Expected ${expectedCount}, got ${embeddings.length}.`,
    );
  }

  for (const [index, embedding] of embeddings.entries()) {
    if (!embedding.every((value) => typeof value === "number" && Number.isFinite(value))) {
      throw new Error(`Invalid embedding values at batch index ${index}.`);
    }
  }

  return embeddings;
}

async function writeProductsToD1(env: Env, products: CleanProduct[]): Promise<void> {
  const statements = products.map((product) =>
    env.DB.prepare(
      `INSERT INTO products (
         id, vector_id, name, brand, price, price_display, url, description, image, ideal_for, avoid_for,
         department, product_type, subcategory, gender, size_options, attributes
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         vector_id = excluded.vector_id,
         name = excluded.name,
         brand = excluded.brand,
         price = excluded.price,
         price_display = excluded.price_display,
         url = excluded.url,
         description = excluded.description,
         image = excluded.image,
         ideal_for = excluded.ideal_for,
         avoid_for = excluded.avoid_for,
         department = excluded.department,
         product_type = excluded.product_type,
         subcategory = excluded.subcategory,
         gender = excluded.gender,
         size_options = excluded.size_options,
         attributes = excluded.attributes`,
    ).bind(
      product.id,
      product.vectorId,
      product.name,
      product.brand,
      product.price,
      product.priceDisplay,
      product.url,
      product.description,
      product.image,
      JSON.stringify(product.idealFor),
      JSON.stringify(product.avoidFor),
      product.department,
      product.productType,
      product.subcategory,
      product.gender,
      JSON.stringify(product.sizeOptions),
      JSON.stringify(product.attributes),
    ),
  );

  await env.DB.batch(statements);
}

async function fetchProductsByVectorMatches(
  env: Env,
  matches: VectorizeMatch[],
): Promise<ProductContext[]> {
  const ids = matches.map((match) => match.id).filter((id) => id.length > 0);

  if (ids.length === 0) {
    return [];
  }

  const placeholders = ids.map(() => "?").join(", ");
  const query = `SELECT ${PRODUCT_COLUMNS}
                 FROM products
                 WHERE price > 0 AND (vector_id IN (${placeholders}) OR id IN (${placeholders}))`;
  const result = await env.DB.prepare(query).bind(...ids, ...ids).all<ProductRow>();

  const rowsByVectorId = new Map(
    (result.results ?? []).map((row) => [row.vector_id || row.id, row]),
  );
  const scoreById = new Map(matches.map((match) => [match.id, match.score]));

  return ids
    .map((id) => {
      const row = rowsByVectorId.get(id);

      if (!row) {
        return null;
      }

      return rowToProductContext(row, scoreById.get(id) ?? 0);
    })
    .filter((product): product is ProductContext => product !== null);
}

/**
 * 混合检索（G8）。
 *
 * 旧实现的 Bug 很致命：词法 SQL 只要命中 ≥ 1 条就直接 return，**再也不跑向量检索**。
 * 「爬五台山 零下 10 度 防风外套」这种既有语义又带数值的查询，只要碰巧有个词法命中，
 * 就会被一条弱相关结果截胡，语义召回彻底失效。
 *
 * 现在的做法：
 * 1. 结构化 / 词法 / 语义**三路并行**，谁也不许短路谁；
 * 2. 各路先用自己的相关性排序，再用 RRF 融合（只看名次，不看分数量纲，
 *    因为 SQL 的 vector_score=0 和向量检索的 cosine 分数根本不可比）；
 * 3. 融合后过三道闸：price > 0（红线）、请求画像匹配、场景约束（违反者淘汰）；
 * 4. 同等相关度下，有稳定图（r2_verified）与已核实参数的商品软加权。
 */
export async function retrieveProductsForMessage(
  env: Env,
  message: string,
  ambient?: AmbientConstraintInput | null,
  excludedSkuIds?: string[],
): Promise<ProductContext[]> {
  const profile = detectRequestProfile(message);
  // 实时背景只补用户没说的那部分，且必须与「约束摘要」用同一份结果
  const constraints = resolveSceneConstraints(message, ambient);

  const [structured, lexical, semantic] = await Promise.all([
    safeProductSearch("Structured product search failed", () =>
      fetchProductsByStructuredProfile(env, message),
    ),
    safeProductSearch("Lexical product search failed", () =>
      fetchProductsByLexicalSearch(env, message),
    ),
    safeProductSearch("Semantic product search failed", () =>
      fetchProductsBySemanticSearch(env, message),
    ),
  ]);

  // 每一路都先按「与本轮问题的相关性」排序，RRF 才有意义。
  // 结构化查询没有相关度概念（SQL 返回顺序不确定），用同一套打分函数补上。
  const fused = fuseRanked([
    { products: rankProductsForMessage(message, structured), weight: 1.15 },
    { products: rankProductsForMessage(message, lexical), weight: 1.0 },
    // 语义召回已经是相似度顺序，不再重排：向量名次本身就是最强的相关性信号。
    { products: semantic, weight: 1.1 },
  ]);

  const sanitizedExcluded = validateExcludedSkuIds(excludedSkuIds);
  const excludedSet = sanitizedExcluded.length > 0 ? new Set(sanitizedExcluded) : null;

  const gatekept = fused
    .filter((product) => product.price > 0)
    .filter((product) => !excludedSet || !excludedSet.has(product.id))
    .filter((product) => productMatchesRequest(product, profile));

  const constrained = applySceneConstraints(gatekept, constraints);

  for (const product of constrained) {
    applyQualityBoost(product);
  }

  const prioritizeVerified =
    hasSceneConstraints(constraints) &&
    constrained.some((product) => product.constraint_status === "verified");
  const preferCheaper = /平替|更便宜|便宜点|便宜些|太贵|贵了|低价|性价比/.test(message);

  const sorted = constrained.sort((left, right) => {
    if (prioritizeVerified) {
      const leftTier = left.constraint_status === "verified" ? 0 : 1;
      const rightTier = right.constraint_status === "verified" ? 0 : 1;
      if (leftTier !== rightTier) {
        return leftTier - rightTier;
      }
    }
    if (preferCheaper && left.price !== right.price) {
      return left.price - right.price;
    }
    return right.rank_score - left.rank_score;
  });
  const requestedBrands = profile.brands?.length ? profile.brands : (profile.brand ? [profile.brand] : []);
  return diversifyByBrand(sorted, MAX_CANDIDATES, requestedBrands.length > 0 ? MAX_CANDIDATES : 4);
}

/**
 * 品牌多样性打散：未指定品牌时，首轮每个品牌最多占 maxPerBrand 个坑位，
 * 防止大品牌（MUJI/IKEA）霸屏 Top 12 导致其他品牌商品零曝光；若不足 maxCount 再按分数回填。
 */
function diversifyByBrand(
  sorted: ProductContext[],
  maxCount: number,
  maxPerBrand: number,
): ProductContext[] {
  if (sorted.length <= maxCount || maxPerBrand >= maxCount) {
    return sorted.slice(0, maxCount);
  }

  const picked: ProductContext[] = [];
  const deferred: ProductContext[] = [];
  const counts = new Map<string, number>();

  for (const product of sorted) {
    const key = normalizeText(product.brand || "unknown");
    const count = counts.get(key) ?? 0;
    if (count < maxPerBrand) {
      picked.push(product);
      counts.set(key, count + 1);
      if (picked.length >= maxCount) return picked;
    } else {
      deferred.push(product);
    }
  }

  for (const product of deferred) {
    picked.push(product);
    if (picked.length >= maxCount) break;
  }

  return picked;
}

/** RRF：把多路有序列表按名次融合。不依赖分数绝对值，适合异构检索源。 */
export function fuseRanked(groups: Array<{ products: ProductContext[]; weight: number }>): ProductContext[] {
  const byId = new Map<string, ProductContext>();

  for (const group of groups) {
    group.products.forEach((product, index) => {
      const contribution = group.weight / (RRF_K + index + 1);
      const existing = byId.get(product.id);

      if (existing) {
        existing.rank_score += contribution;
        // 语义那一路带着真实 vector_score，别被 SQL 那一路的 0 覆盖掉。
        if (product.vector_score > existing.vector_score) {
          existing.vector_score = product.vector_score;
        }
        if (!existing.image && product.image) existing.image = product.image;
      } else {
        byId.set(product.id, { ...product, rank_score: contribution });
      }
    });
  }

  return [...byId.values()];
}

/**
 * 场景约束执行。
 *
 * violated（有该参数但不达标）→ 直接淘汰，一步不让；
 * unknown（该商品缺这个参数）→ 保留、降权，并如实标注「未核实」。
 * 详见 sceneConstraints.ts 顶部关于「为什么不能一刀切」的说明。
 */
export function applySceneConstraints(products: ProductContext[], constraints: SceneConstraints): ProductContext[] {
  if (!hasSceneConstraints(constraints)) {
    return products;
  }

  const kept: ProductContext[] = [];

  for (const product of products) {
    const check = checkSceneConstraints(
      {
        name: product.name,
        description: product.description,
        department: product.department,
        temp_min_c: product.temp_min_c,
        weather_protection: product.weather_protection,
        specs: product.specs as Record<string, unknown>,
      },
      constraints,
    );

    if (check.verdict === "violated") {
      continue;
    }

    product.constraint_status = check.verdict === "verified" ? "verified" : "unknown";
    product.constraint_missing = check.missing;
    kept.push(product);
  }

  return kept;
}

/** 同等相关度下的软加权：稳定图 > 原站图 > 无图；已核实参数加成。 */
function applyQualityBoost(product: ProductContext): void {
  if (product.image_status === "r2_verified") {
    product.rank_score *= 1.06;
  } else if (product.image_status === "source_verified") {
    product.rank_score *= 1.02;
  } else if (product.image_status === "missing") {
    product.rank_score *= 0.94;
  }

  if (product.is_verified) {
    product.rank_score *= 1.03;
  }

  if (product.constraint_status === "verified") {
    product.rank_score *= 1.05;
  }
}

async function fetchProductsByStructuredProfile(env: Env, message: string, ignoreBudget = false): Promise<ProductContext[]> {
  const profile = detectRequestProfile(message);

  if (!profile.department || (!profile.productType && profile.budget === null && !profile.gender)) {
    return [];
  }

  // 红线一：0 元 / 未标价商品永远不进候选，写死在 SQL 里而不是靠上层过滤。
  const conditions = ["price > 0", "department = ?"];
  const bindings: Array<string | number> = [profile.department];

  if (profile.productType) {
    conditions.push("product_type = ?");
    bindings.push(profile.productType);
  }

  if (profile.gender && profile.department === "apparel") {
    conditions.push("gender IN (?, 'unisex')");
    bindings.push(profile.gender);
  }

  if (profile.budget !== null && !ignoreBudget) {
    conditions.push("price <= ?");
    bindings.push(profile.budget);
  }

  const result = await env.DB.prepare(
    `SELECT ${PRODUCT_COLUMNS}
     FROM products
     WHERE ${conditions.join(" AND ")}`,
  )
    .bind(...bindings)
    .all<ProductRow>();

  return (result.results ?? []).map((row) => rowToProductContext(row, 0));
}

async function safeProductSearch(
  logMessage: string,
  search: () => Promise<ProductContext[]>,
): Promise<ProductContext[]> {
  try {
    return await search();
  } catch (error) {
    console.error(
      JSON.stringify({
        message: logMessage,
        error: error instanceof Error ? error.message : String(error),
      }),
    );

    return [];
  }
}

async function findNearestProductForMessage(env: Env, message: string): Promise<ProductContext | null> {
  const profile = detectRequestProfile(message);

  if (profile.budget === null || !profile.department) {
    return null;
  }

  const products = await safeProductSearch("Nearest product search failed", () =>
    fetchProductsByStructuredProfile(env, message, true),
  );
  const candidates = products.filter((product) => productMatchesRequest(product, profile, true));

  return candidates
    .filter((product) => product.price > profile.budget!)
    .sort((left, right) => {
      const leftGenderRank = profile.gender && left.department === "apparel" && left.gender === profile.gender ? 0 : left.gender === "unisex" ? 1 : 2;
      const rightGenderRank = profile.gender && right.department === "apparel" && right.gender === profile.gender ? 0 : right.gender === "unisex" ? 1 : 2;
      return leftGenderRank - rightGenderRank || left.price - right.price;
    })[0] ?? null;
}

async function fetchProductsBySemanticSearch(env: Env, message: string): Promise<ProductContext[]> {
  const queryVector = await generateSingleEmbedding(env, message);
  const vectorMatches = await env.VECTOR_INDEX.query(queryVector, {
    topK: VECTOR_TOP_K,
    returnValues: false,
    returnMetadata: "none",
  });

  const matches = vectorMatches.matches ?? [];

  if (matches.length === 0) {
    return [];
  }

  return fetchProductsByVectorMatches(env, matches);
}

async function fetchProductsByLexicalSearch(env: Env, message: string): Promise<ProductContext[]> {
  const terms = buildLexicalSearchTerms(message).slice(0, 10);

  if (terms.length === 0) {
    return [];
  }

  const searchableColumns = [
    "id",
    "name",
    "brand",
    "description",
    "ideal_for",
    "avoid_for",
    "department",
    "product_type",
    "subcategory",
    "gender",
    "size_options",
    "attributes",
  ];
  const whereClauses: string[] = [];
  const bindings: string[] = [];

  for (const term of terms) {
    const likeTerm = `%${term}%`;

    for (const column of searchableColumns) {
      whereClauses.push(`LOWER(COALESCE(${column}, '')) LIKE ?`);
      bindings.push(likeTerm);
    }
  }

  const result = await env.DB.prepare(
    `SELECT ${PRODUCT_COLUMNS}
     FROM products
     WHERE price > 0 AND (${whereClauses.join(" OR ")})
     LIMIT ${LEXICAL_TOP_K}`,
  )
    .bind(...bindings)
    .all<ProductRow>();

  return (result.results ?? []).map((row) => rowToProductContext(row, 0));
}

export function rowToProductContext(row: ProductRow, score: number): ProductContext {
  const department = isDepartment(row.department) ? row.department : "other";
  const specs = parseSpecsJson(row.specs_json);
  const tempMinC = typeof row.temp_min_c === "number" ? row.temp_min_c : null;
  const weatherProtection = row.weather_protection ?? null;
  const isVerified = row.is_verified === 1;
  const imageStatus = normalizeImageStatus(row.image_status, row.image);

  return {
    id: row.id,
    vector_id: row.vector_id || row.id,
    name: row.name,
    brand: row.brand || inferBrand(row),
    price: typeof row.price === "number" ? row.price : 0,
    price_display: row.price_display || formatPrice(row.price),
    url: row.url || "",
    description: row.description || "",
    image: row.image || "",
    ideal_for: parseJsonStringArray(row.ideal_for),
    avoid_for: parseJsonStringArray(row.avoid_for),
    department,
    product_type: row.product_type || "other",
    subcategory: row.subcategory || "",
    gender: isGender(row.gender) ? row.gender : null,
    size_options: parseJsonStringArray(row.size_options),
    attributes: parseJsonRecord(row.attributes),
    vector_score: score,
    image_status: imageStatus,
    temp_min_c: tempMinC,
    weather_protection: weatherProtection,
    specs,
    specs_source: row.specs_source ?? null,
    is_verified: isVerified,
    spec_badges: buildSpecBadges(department, {
      specs,
      tempMinC,
      weatherProtection,
      isVerified,
    }),
    rank_score: score,
  };
}

/** 图片状态归一化：脏数据/老数据不能让前端渲染出裂图。 */
function normalizeImageStatus(
  raw: string | null,
  image: string | null,
): "r2_verified" | "source_verified" | "missing" | "unknown" {
  if (raw === "r2_verified" || raw === "source_verified" || raw === "missing" || raw === "unknown") {
    return raw;
  }

  // 老数据没有 image_status：有图当未知（前端 onerror 再降级），无图直接判 missing。
  return image && image.trim() ? "unknown" : "missing";
}

function productMatchesRequest(product: ProductContext, profile: RequestProfile, ignoreBudget = false): boolean {
  if (profile.department && product.department !== profile.department) return false;
  if (profile.productType === "activewear") {
    const productText = normalizeIntentText(`${product.name} ${product.description} ${product.subcategory}`);
    if (product.department !== "apparel" || !/瑜伽|yoga/.test(productText)) return false;
  } else if (profile.productType && product.product_type !== profile.productType) {
    return false;
  }

  if (profile.specificIntent && !productMatchesSpecificIntent(product, profile.specificIntent)) return false;

  const requestedBrands = profile.brands?.length ? profile.brands : (profile.brand ? [profile.brand] : []);
  if (requestedBrands.length && !requestedBrands.some((b) => brandMatches(product.brand, b))) return false;

  if (profile.gender && product.department === "apparel") {
    if (product.gender !== profile.gender && product.gender !== "unisex") return false;
  }

  if (!ignoreBudget && profile.budget !== null && product.price > 0 && product.price > profile.budget) return false;

  if (profile.size && product.department === "apparel") {
    if (!product.size_options.length || !product.size_options.some((size) => normalizeText(size) === normalizeText(profile.size!))) return false;
  }

  if (profile.screenSizeInch !== null) {
    const value = numericAttribute(product.attributes, "screen_size_inch");
    if (value === null || value !== profile.screenSizeInch) return false;
  }

  if (profile.storageGb !== null) {
    const value = numericAttribute(product.attributes, "storage_gb");
    if (value === null || value < profile.storageGb) return false;
  }

  return true;
}

function productMatchesSpecificIntent(product: ProductContext, intent: string) {
  const productNameText = normalizeIntentText(product.name);
  const productCoreText = normalizeIntentText(
    `${product.name} ${product.subcategory} ${product.product_type} ${JSON.stringify(product.attributes)}`,
  );
  const productText = normalizeIntentText(
    `${product.name} ${product.subcategory} ${product.description} ${JSON.stringify(product.attributes)}`,
  );

  if (intent === "earphones") {
    return /耳机|耳塞|buds|headphone|earphone/.test(productCoreText)
      && !/音箱|音响|speaker|soundbar/.test(productCoreText);
  }

  if (intent === "speakers") {
    return /音箱|音响|speaker|soundbar/.test(productCoreText)
      && !/耳机|耳塞|buds|headphone|earphone/.test(productCoreText);
  }

  if (intent === "coffee_pot") {
    return /咖啡壶|手冲壶|滤壶|coffee\s*pot/.test(productNameText)
      && !/咖啡机|coffee\s*machine|espresso\s*machine/.test(productNameText);
  }

  if (intent === "coffee_machine") {
    return /咖啡机|coffee\s*(?:and|&)\s*espresso\s*machine|coffee\s*machine|espresso\s*machine/.test(productNameText)
      && !/清洁|清洁片|清洁剂|cleaner|cleaning|tablets?|滤芯/.test(productNameText);
  }

  if (intent === "bed_frame") {
    return /床架|bed\s*frame|platform\s*bed/.test(productNameText)
      || (/床架|bed\s*frame/.test(productText) && !/床垫另售|mattress\s+sold\s+separately/.test(productText));
  }

  if (intent === "mattress") {
    return /床垫|mattress/.test(productNameText)
      || (/床垫|mattress/.test(productText) && !/床架|bed\s*frame|mattress\s+sold\s+separately/.test(productText));
  }

  if (intent === "office_chair") {
    return /办公椅|电脑椅|office\s*chair|desk\s*chair/.test(productText);
  }

  if (intent === "floor_lamp") {
    return /落地灯|floor\s*lamp/.test(productText);
  }

  return getSpecificIntentTerms(intent).some((term) => {
    const normalizedTerm = normalizeIntentText(term);

    if (intent === "running_shoe" && normalizedTerm === "跑鞋") {
      return productText.includes("跑鞋") && !productText.includes("跑鞋风");
    }

    return productText.includes(normalizedTerm);
  });
}

function numericAttribute(attributes: Record<string, unknown>, key: string) {
  const value = attributes[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function buildLexicalSearchTerms(message: string): string[] {
  const terms = new Set<string>();
  const profile = detectRequestProfile(message);

  if (profile.department) terms.add(profile.department);
  if (profile.productType) terms.add(profile.productType);
  for (const term of getSearchTerms(profile)) terms.add(term);

  for (const code of message.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []) {
    if (!/^\d+$/.test(code)) {
      terms.add(code);
    }
  }

  for (const chunk of message.toLowerCase().split(/[，,。.!！?？；;\s]+/)) {
    const cleaned = chunk.replace(/\d+(?:\.\d+)?(?:元|块|rmb|cny)?/gi, "").trim();

    if (cleaned.length >= 2 && cleaned.length <= 24 && !isGenericSearchChunk(cleaned)) {
      terms.add(cleaned);
    }
  }

  return [...terms];
}

function isGenericSearchChunk(value: string): boolean {
  return /^(推荐|想买|想找|想看|看看|有没有|买|选|需要|预算|男生|女生|男士|女士|中性|以内|以下|左右|上下)$/.test(value);
}

function rankProductsForMessage(message: string, products: ProductContext[]): ProductContext[] {
  const profile = detectRequestProfile(message);
  const terms = buildLexicalSearchTerms(message);

  return [...products].sort((left, right) => {
    const rightScore = scoreProductForMessage(right, message, terms, profile);
    const leftScore = scoreProductForMessage(left, message, terms, profile);

    if (rightScore !== leftScore) {
      return rightScore - leftScore;
    }

    if (profile.budget !== null) {
      return Math.abs((left.price || profile.budget) - profile.budget) - Math.abs((right.price || profile.budget) - profile.budget);
    }

    return left.name.localeCompare(right.name, "zh-Hans-CN");
  });
}

function scoreProductForMessage(
  product: ProductContext,
  message: string,
  terms: string[],
  profile: RequestProfile,
): number {
  const productText = normalizeIntentText(
    `${product.id} ${product.name} ${product.brand} ${product.department} ${product.product_type} ${product.subcategory} ${product.gender ?? ""} ${JSON.stringify(product.attributes)} ${product.description}`,
  );
  let score = product.vector_score * 80;

  for (const term of terms) {
    const normalizedTerm = normalizeIntentText(term);

    if (!normalizedTerm) {
      continue;
    }

    if (normalizeIntentText(product.name).includes(normalizedTerm)) {
      score += 14;
    } else if (productText.includes(normalizedTerm)) {
      score += 5;
    }
  }

  if (productText.includes(normalizeIntentText(message))) {
    score += 20;
  }

  if (profile.department === product.department) score += 40;
  if (profile.productType === product.product_type) score += 80;
  const scoreBrands = profile.brands?.length ? profile.brands : (profile.brand ? [profile.brand] : []);
  if (scoreBrands.some((b) => brandMatches(product.brand, b))) score += 35;
  if (profile.gender && product.gender === profile.gender) score += 24;
  if (profile.budget !== null && product.price > 0) score += product.price <= profile.budget ? 18 : -80;

  return score;
}

export function getClarificationReply(message: string): string | null {
  const profile = detectRequestProfile(message);
  const text = normalizeIntentText(message);

  if (!profile.department && (isRecommendationRequest(text) || profile.brand)) {
    return "你想买哪类商品？比如手机、服饰、家具或家居用品。预算大概多少？";
  }

  if (!profile.department) return null;

  const missing: string[] = [];
  if (!profile.productType && !(profile.department === "apparel" && hasBroadApparelRequest(message))) {
    missing.push(getDepartmentTypePrompt(profile.department));
  }

  switch (profile.department) {
    case "apparel":
      if (!profile.gender && !profile.size) missing.push("穿着对象或尺码");
      if (profile.budget === null) missing.push("预算");
      break;
    case "digital":
      if (!profile.brand && ["phone", "tablet", "computer", "monitor"].includes(profile.productType ?? "")) {
        missing.push("品牌或具体型号");
      }
      if (profile.budget === null) missing.push("预算");
      break;
    case "appliance":
      if (profile.budget === null) missing.push("预算");
      if (requiresApplianceDetails(profile.productType) && !hasApplianceRequirement(message)) {
        missing.push("容量、面积或安装条件");
      }
      if (profile.productType === "kitchen_appliance" && !hasKitchenApplianceRequirement(message)) {
        missing.push("使用方式");
      }
      if (profile.productType === "cleaning_appliance" && !hasCleaningApplianceRequirement(message)) {
        missing.push("使用场景");
      }
      break;
    case "furniture":
      if (profile.budget === null) missing.push("预算");
      if (profile.productType && !hasFurnitureRequirement(message)) missing.push("摆放空间或尺寸");
      break;
    case "home_goods":
      if (profile.budget === null) missing.push("预算");
      if (!hasHomeGoodsRequirement(message)) missing.push("具体用途或尺寸");
      break;
    case "personal_care":
      if (profile.budget === null) missing.push("预算");
      if (!hasPersonalCareRequirement(message)) missing.push("使用需求或肤质");
      break;
    case "food":
      if (profile.budget === null) missing.push("预算");
      if (!hasFoodRequirement(message)) missing.push("口味或数量");
      break;
    case "baby":
      if (profile.budget === null) missing.push("预算");
      if (!hasBabyRequirement(message)) missing.push("适用年龄或对象");
      break;
    case "pet":
      if (profile.budget === null) missing.push("预算");
      if (!hasPetRequirement(message)) missing.push("宠物种类或年龄");
      break;
    case "lighting":
      if (profile.budget === null) missing.push("预算");
      if (!hasLightingRequirement(message)) missing.push("摆放位置或照明需求");
      break;
    case "toys":
      if (profile.budget === null) missing.push("预算");
      if (!hasToyRequirement(message)) missing.push("适用年龄或玩法");
      break;
    case "fitness":
      if (profile.budget === null) missing.push("预算");
      if (!hasFitnessRequirement(message)) missing.push("运动类型或摆放空间");
      break;
    case "stationery":
      if (profile.budget === null) missing.push("预算");
      break;
    default:
      if (profile.budget === null) missing.push("预算");
  }

  if (!missing.length) return null;

  return buildNaturalClarification(profile, message, missing);
}

function isRecommendationRequest(text: string) {
  return /推荐|想买|想找|想看|有没有|买|选|需要|预算|商品|产品|查一下|看看/.test(text);
}

function hasBroadApparelRequest(message: string) {
  return /运动服|运动服饰|运动装|户外服|户外服饰|健身服|瑜伽服|训练服|穿搭/.test(normalizeIntentText(message));
}

function getDepartmentTypePrompt(department: Department): string {
  const prompts: Record<Department, string> = {
    apparel: "上衣、裤装、鞋、外套或配件",
    digital: "手机、平板、电脑、显示器、耳机或配件",
    appliance: "空调、冰箱、洗衣机、厨房电器或清洁电器",
    furniture: "沙发、床、桌、椅或收纳柜",
    home_goods: "餐厨、床品、家居装饰或收纳用品",
    personal_care: "护肤、洗护或护手产品",
    food: "零食、茶、咖啡或饮品",
    pet: "主粮、零食或日用品",
    baby: "衣物、寝具或日用品",
    stationery: "书写、收纳或办公用品",
    lighting: "台灯、落地灯或其他灯具",
    toys: "积木、轨道或其他儿童玩具",
    fitness: "动感单车、跑步机或其他器材",
    other: "具体商品类型",
  };
  return prompts[department];
}

function requiresApplianceDetails(productType: string | null) {
  return ["air_conditioner", "refrigerator", "washer", "dishwasher"].includes(productType ?? "");
}

function buildNaturalClarification(profile: RequestProfile, message: string, missing: string[]) {
  const needs = new Set(missing);
  const budget = needs.has("预算") ? "预算大概多少" : "";
  const joinBudget = (question: string) => budget ? `${question}？${budget}？` : `${question}？`;

  switch (profile.department) {
    case "apparel":
      if (!profile.productType && needs.has(getDepartmentTypePrompt("apparel"))) {
        return joinBudget("你想找上衣、裤装、鞋、外套还是配件");
      }
      if (!profile.gender && !profile.size) {
        return joinBudget("准备给男士、女士还是中性款");
      }
      return budget ? `${budget}？` : "你平时穿什么尺码？";

    case "digital":
      if (!profile.productType) {
        return joinBudget("你想买手机、平板、电脑、耳机还是其他数码产品");
      }
      if (["phone", "tablet", "computer", "monitor"].includes(profile.productType) && !profile.brand) {
        return joinBudget("你想看哪个品牌或具体型号");
      }
      return budget ? `${budget}？` : "你对屏幕尺寸、内存或存储有要求吗？";

    case "appliance":
      if (profile.productType === "air_conditioner" && needs.has("容量、面积或安装条件")) {
        return joinBudget("房间大概多大、安装位置有什么限制");
      }
      if (profile.productType === "refrigerator" && needs.has("容量、面积或安装条件")) {
        return joinBudget("需要多大容量，摆放位置的宽度或深度有限制吗");
      }
      if (["washer", "dishwasher"].includes(profile.productType ?? "") && needs.has("容量、面积或安装条件")) {
        return joinBudget("需要多大容量，准备独立摆放还是嵌入安装");
      }
      if (!profile.productType) return joinBudget("你想看空调、冰箱、洗衣机还是其他电器");
      if (profile.productType === "kitchen_appliance" && needs.has("使用方式")) {
        return joinBudget("平时主要用它做什么");
      }
      if (profile.productType === "cleaning_appliance" && needs.has("使用场景")) {
        return joinBudget("主要清洁地板、地毯还是宠物毛发");
      }
      return budget ? `${budget}？` : "你更在意哪些功能？";

    case "furniture":
      if (!profile.productType) return joinBudget("你想找沙发、床、桌、椅还是收纳柜");
      if (needs.has("摆放空间或尺寸")) return joinBudget("准备放在哪个空间，尺寸大概多大");
      return budget ? `${budget}？` : "你准备把它放在哪个空间？";

    case "home_goods":
      if (!profile.productType) return joinBudget("你想看餐厨、床品、装饰还是收纳用品");
      if (needs.has("具体用途或尺寸")) return joinBudget("主要准备怎么用，尺寸有要求吗");
      return budget ? `${budget}？` : "主要准备怎么用？";

    case "personal_care":
      if (!profile.productType) return joinBudget("你想看护肤、洗护还是护手产品");
      if (needs.has("使用需求或肤质")) return joinBudget("你主要想解决什么问题，肤质有什么特点");
      return budget ? `${budget}？` : "你主要想改善哪方面？";

    case "food":
      if (!profile.productType) return joinBudget("你想看零食、茶、咖啡还是饮品");
      if (needs.has("口味或数量")) return joinBudget("想要什么口味或类型，需要多少");
      return budget ? `${budget}？` : "想要什么口味或类型？";

    case "pet":
      if (needs.has("宠物种类或年龄")) return joinBudget("家里养的是猫还是狗，年龄或体型怎样");
      return budget ? `${budget}？` : "家里养的是什么宠物？";

    case "baby":
      if (needs.has("适用年龄或对象")) return joinBudget("宝宝多大了，准备给谁用");
      return budget ? `${budget}？` : "准备给多大的宝宝用？";

    case "stationery":
      if (!profile.productType) return joinBudget("主要是书写、收纳还是办公使用");
      return budget ? `${budget}？` : "主要准备怎么用？";

    case "lighting":
      if (needs.has("摆放位置或照明需求")) return joinBudget("准备放在哪儿，主要是阅读照明还是氛围灯");
      return budget ? `${budget}？` : "准备放在哪个位置？";

    case "toys":
      if (needs.has("适用年龄或玩法")) return joinBudget("给多大的孩子玩，更想要哪种玩法");
      return budget ? `${budget}？` : "给多大的孩子玩？";

    case "fitness":
      if (!profile.productType) return joinBudget("想练什么，准备在家里还是健身房使用");
      if (needs.has("运动类型或摆放空间")) return joinBudget("想练什么，家里能留出多大空间");
      return budget ? `${budget}？` : "主要想练什么？";

    default:
      return budget ? `${budget}？` : "你想找哪类具体商品？";
  }
}

function hasApplianceRequirement(message: string) {
  return /面积|平米|㎡|容量|升|公斤|千克|kg|安装|预留|嵌入|台式|独立式|匹|能效|制冷|制热|除湿|厨房|客厅|卧室|阳台/.test(normalizeIntentText(message));
}

function hasKitchenApplianceRequirement(message: string) {
  return /浓缩|美式|拿铁|胶囊|全自动|半自动|烘焙|烤箱|面包|料理|微波|加热/.test(normalizeIntentText(message));
}

function hasCleaningApplianceRequirement(message: string) {
  return /地板|地毯|毛发|宠物|除螨|家具|车内|床垫/.test(normalizeIntentText(message));
}

function hasFurnitureRequirement(message: string) {
  return /卧室|书房|客厅|餐厅|玄关|厨房|办公室|办公|小户型|租房|儿童房|阳台|尺寸|宽|高|深|cm|厘米|平米|㎡|风格|材质/.test(normalizeIntentText(message));
}

function hasFitnessRequirement(message: string) {
  return /有氧|跑步|骑行|单车|力量|瑜伽|运动|健身房|家里|在家|地方|空间|占地|收纳|折叠|安装/.test(normalizeIntentText(message));
}

function hasHomeGoodsRequirement(message: string) {
  return /厨房|餐桌|卧室|床|收纳|装饰|香薰|用途|尺寸|宽|高|深|cm|厘米|套|个|件/.test(normalizeIntentText(message));
}

function hasPersonalCareRequirement(message: string) {
  return /肤质|敏感|干燥|保湿|清洁|香味|护手|洗发|沐浴|护肤|使用|需求/.test(normalizeIntentText(message));
}

function hasFoodRequirement(message: string) {
  return /口味|甜|咸|辣|无糖|咖啡因|数量|几包|几盒|送人|早餐|零食|饮料/.test(normalizeIntentText(message));
}

function hasBabyRequirement(message: string) {
  return /年龄|月龄|岁|男童|女童|宝宝|婴儿|儿童|对象|尺码/.test(normalizeIntentText(message));
}

function hasPetRequirement(message: string) {
  return /猫|狗|幼年|成年|年龄|体重|口味|对象/.test(normalizeIntentText(message));
}

function hasLightingRequirement(message: string) {
  return /卧室|书房|客厅|床头|床边|沙发|桌旁|办公|阅读|氛围|亮度|色温|摆放|位置|旁边/.test(normalizeIntentText(message));
}

function hasToyRequirement(message: string) {
  return /年龄|岁|儿童|孩子|宝宝|积木|轨道|玩法|送礼/.test(normalizeIntentText(message));
}

function normalizeIntentText(message: string): string {
  return message.toLowerCase().replace(/\s+/g, "");
}

function createVectorId(productId: string): string {
  if (textEncoder.encode(productId).length <= 64) {
    return productId;
  }

  return `pid_${hashUtf8ToBase36(productId)}_${productId.length}`;
}

function hashUtf8ToBase36(value: string): string {
  let hash = 0xcbf29ce484222325n;

  for (const byte of textEncoder.encode(value)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }

  return hash.toString(36);
}

function buildRecommendationResponse(message: string, source: ProductContext): ChatResponse {
  const profile = detectRequestProfile(message);
  const category = inferDisplayCategory(source, profile.specificIntent, profile.productType);
  const constraintsNote = describeSceneConstraints(parseSceneConstraints(message));
  return {
    chat_reply: buildDeterministicChatReply(source),
    status: "recommend",
    recommended_product: {
      id: source.id,
      sku_id: source.id,
      name: source.name,
      brand: source.brand || "精选品牌",
      category,
      department: DEPARTMENT_LABELS[source.department],
      product_type: source.product_type,
      gender: source.gender,
      attributes: source.attributes,
      price: source.price,
      price_display: source.price_display,
      image: source.image,
      image_status: source.image_status,
      spec_badges: source.spec_badges,
      is_verified: source.is_verified,
      url: source.url,
      why_buy: buildDeterministicWhyBuy(message, source),
      ideal_for: source.ideal_for,
      avoid_for: source.avoid_for,
      next_step_tip: buildDeterministicNextStep(source),
    },
    stage: "rag_recommendation",
    constraints_note: constraintsNote || undefined,
  };
}

function inferDisplayCategory(
  product: ProductContext,
  specificIntent: string | null = null,
  requestedProductType: string | null = null,
): string {
  const specificLabels: Record<string, string> = {
    earphones: "耳机",
    speakers: "音箱",
    coffee_pot: "咖啡壶",
    coffee_machine: "咖啡机",
    bed_frame: "床架",
    mattress: "床垫",
    office_chair: "办公椅",
    floor_lamp: "落地灯",
  };
  const typeLabels: Record<string, string> = {
    home_textile: "床品家纺",
    home_decor: "家居装饰",
    home_organization: "家居收纳",
    tableware: "餐厨用品",
    lamp: "灯具",
    toy: "儿童玩具",
    apparel_accessory: "服饰配件",
    digital_accessory: "数码配件",
    personal_care: "个护用品",
    hand_care: "手部护理",
    activewear: "瑜伽服",
  };
  const productText = normalizeIntentText(`${product.name} ${product.description} ${product.subcategory}`);
  if (product.department === "apparel" && /瑜伽|yoga/.test(productText)) {
    return `${DEPARTMENT_LABELS[product.department]} · 瑜伽服`;
  }
  const requestedLabel = requestedProductType === "activewear" ? "瑜伽服" : null;
  return `${DEPARTMENT_LABELS[product.department]} · ${specificLabels[specificIntent ?? ""] ?? requestedLabel ?? typeLabels[product.product_type] ?? getProductTypeLabel(product.product_type)}`;
}

function buildDeterministicChatReply(product: ProductContext): string {
  if (product.price <= 0) {
    return `商品库里有这款 ${product.name}，但目前没有记录价格；先到官网核对价格，再判断是否符合你的预算。`;
  }

  return `这款 ${product.name} 更贴近你刚才补充的条件，可以先作为第一候选看。`;
}

function buildDeterministicWhyBuy(message: string, product: ProductContext): string {
  const profile = detectRequestProfile(message);
  const facts = [`属于${DEPARTMENT_LABELS[product.department]}`];
  if (product.brand) facts.push(`品牌是${product.brand}`);
  if (product.price_display) facts.push(`价格为${product.price_display}`);
  if (profile.budget !== null && product.price > 0) facts.push(`符合不超过${profile.budget}元的预算`);
  if (profile.budget !== null && product.price <= 0) facts.push("商品库暂未记录价格，预算需要到官网核对");
  if (product.gender) facts.push(`适用对象为${product.gender === "unisex" ? "男女通用" : product.gender === "child" ? "儿童" : product.gender === "male" ? "男性" : "女性"}`);
  const attributeText = Object.entries(product.attributes).slice(0, 2).map(([key, value]) => `${key}为${String(value)}`);
  facts.push(...attributeText);
  return `${facts.join("，")}，可以作为当前条件下的真实商品候选。`;
}

function buildDeterministicNextStep(product: ProductContext): string {
  if (product.url) return "下一步查看官网的规格、库存和售后信息，再决定是否下单。";
  return "下一步先确认商品规格、库存和售后信息，再决定是否下单。";
}

export function buildNoMatchResponse(message?: string, nearestProduct?: ProductContext | null): ChatResponse {
  const profile = message ? detectRequestProfile(message) : null;
  const requestedDetails = profile
    ? [
        profile.brand,
        profile.specificIntent ? getSpecificIntentLabel(profile.specificIntent) : profile.productType ? getProductTypeLabel(profile.productType) : profile.department ? DEPARTMENT_LABELS[profile.department] : null,
        profile.gender ? profile.gender === "male" ? "男士" : profile.gender === "female" ? "女士" : profile.gender === "child" ? "儿童" : "中性款" : null,
        profile.size ? `尺码${profile.size}` : null,
        profile.screenSizeInch !== null ? `${profile.screenSizeInch}寸` : null,
        profile.storageGb !== null ? `${profile.storageGb}GB` : null,
      ].filter(Boolean).join("、")
    : "";
  const constraints = profile
    ? [
        requestedDetails,
        profile.budget !== null ? `预算${profile.budget}元以内` : null,
      ].filter(Boolean).join("、")
    : "";

  return {
    chat_reply: nearestProduct && profile !== null && profile.budget !== null && nearestProduct.price > profile.budget
      ? `我查了下商品库，${profile.budget}元以内暂时没有符合${requestedDetails || "这次要求"}的商品。最接近的是${nearestProduct.name}，价格为${nearestProduct.price_display}；如果预算能提高到${nearestProduct.price}元左右，我再帮你看。`
      : constraints
      ? `我查了下商品库，暂时没有找到符合${constraints}的商品。你可以换个品牌、型号或预算，我再帮你看看。`
      : "我查了下商品库，暂时没有找到符合这次需求的商品。你可以补充其他要求，我再帮你看看。",
    status: "abstain",
    recommended_product: null,
    stage: "no_vector_match",
    constraints_note: message ? describeSceneConstraints(parseSceneConstraints(message)) || undefined : undefined,
  };
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function isGenericAvoidFor(value: string) {
  return /还没有确定使用场景、尺码或安装条件的人|需要线下试穿、试坐或现场测量后再决定的人/.test(value);
}

function isDepartment(value: unknown): value is Department {
  return typeof value === "string" && value in DEPARTMENT_LABELS;
}

function isGender(value: unknown): value is Gender {
  return value === "male" || value === "female" || value === "child" || value === "unisex";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseJsonRecord(value: string | null): Record<string, unknown> {
  if (!value) return {};

  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function inferBrand(item: { id: string; name: string; source_url?: string; url?: string }): string {
  const text = `${item.id} ${item.name} ${item.source_url ?? item.url ?? ""}`.toLowerCase();
  const brandRules: Array<[RegExp, string]> = [
    [/adidas|阿迪达斯/, "Adidas"],
    [/nike|耐克/, "Nike"],
    [/uniqlo|优衣库/, "Uniqlo"],
    [/muji|无印良品/, "MUJI"],
    [/ikea|宜家/, "IKEA"],
    [/xiaomi|mi\.com|小米/, "Xiaomi"],
    [/samsung|三星/, "Samsung"],
    [/sony|索尼/, "Sony"],
    [/apple|苹果/, "Apple"],
  ];

  for (const [pattern, brand] of brandRules) {
    if (pattern.test(text)) {
      return brand;
    }
  }

  return "精选品牌";
}

function parseJsonStringArray(value: string | null): string[] {
  if (!value) {
    return [];
  }

  try {
    return normalizeStringArray(JSON.parse(value));
  } catch {
    return [];
  }
}

function formatPrice(price: number | null): string {
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    return "价格以官网为准";
  }

  return `CNY ${price}`;
}

/** 截断到指定长度。注入 prompt 的长文案只会烧 token，不增加判断力。 */
function truncate(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...jsonHeaders,
      ...corsHeaders(),
      ...headers,
    },
  });
}

/** 常量时间比较：不因「前缀对了多少」而早退，避免靠响应耗时逐字猜口令。 */
function timingSafeEqual(a: string, b: string): boolean {
  const left = textEncoder.encode(a);
  const right = textEncoder.encode(b);
  let diff = left.length ^ right.length;

  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }

  return diff === 0;
}

/** 可选鉴权：只有配置了 WORKER_API_TOKEN 才校验，未配置时默认放行。 */
function assertWorkerApiAuth(request: Request, env: Env): void {
  const expected = env.WORKER_API_TOKEN?.trim();
  if (!expected) {
    return;
  }

  const provided = request.headers.get("x-worker-token") ?? "";
  if (!timingSafeEqual(provided, expected)) {
    throw new HttpError(401, "Unauthorized worker request.");
  }
}

function corsHeaders(): HeadersInit {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-worker-token",
  };
}
