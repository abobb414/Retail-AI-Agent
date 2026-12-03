/**
 * imageTrust.ts / imageProxy.ts 的 Node 侧镜像（零依赖）。
 *
 * 为什么不直接 import 那两个 .ts：
 * - 它们用的是无扩展名相对导入（`./netGuard`），Node 22 的 ESM 解析器不认；
 * - 仓库没有 tsx / ts-node / node_modules。
 *
 * 所以这里手工镜像必要规则。**任何改动都要同步**：
 * `scripts/test-image-audit.mjs` 会正则解析 imageProxy.ts 的 host→Referer 表来防漂移。
 */

// ── 与 imageTrust.ts 保持一致 ────────────────────────────────────

export const IMAGE_PROBE_TIMEOUT_MS = 6_000
export const IMAGE_HEAD_BYTES = 64 * 1024
/** 最短边下限：小于此值的图在卡片上会糊。 */
export const MIN_IMAGE_SIDE = 300
/** 长宽比区间（上界 2.1 的来历见 imageTrust.ts 注释）。 */
export const MIN_ASPECT = 0.55
export const MAX_ASPECT = 2.1

export const IMAGE_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

export const IMAGE_ACCEPT = 'image/webp,image/jpeg,image/png,image/*,*/*;q=0.8'

/**
 * host 后缀 → Referer。镜像 imageProxy.ts 的 `getImageRequestHeaders`。
 * 顺序无关；匹配规则是 hostname.endsWith(suffix)。
 */
export const REFERER_RULES = [
  { suffix: 'haier.com', referer: 'https://www.haier.com/' },
  { suffix: 'gree.com', referer: 'https://www.gree.com/' },
  { suffix: 'quanyou.com.cn', referer: 'https://www.quanyou.com.cn/' },
  { suffix: 'aliyuncs.com', referer: 'https://www.quanyou.com.cn/' },
  { suffix: 'tcl.com', referer: 'https://www.tcl.com/' },
  { suffix: 'uniqlo.cn', referer: 'https://www.uniqlo.cn/' },
]

/** 与 imageProxy.ts 的 getImageRequestHeaders 同口径。 */
export function imageRequestHeaders(rawUrl) {
  const hostname = (() => {
    try {
      return new URL(rawUrl).hostname.toLowerCase()
    } catch {
      return ''
    }
  })()

  const headers = {
    Accept: IMAGE_ACCEPT,
    'User-Agent': IMAGE_UA,
  }

  for (const rule of REFERER_RULES) {
    if (hostname.endsWith(rule.suffix)) {
      headers.Referer = rule.referer
      break
    }
  }

  return headers
}

// ── 品牌官域判定（镜像 imageTrust.ts）──────────────────────────────

const BRAND_ALIASES = {
  索尼: ['sony'],
  森海塞尔: ['sennheiser'],
  博士: ['bose'],
  苹果: ['apple'],
  华为: ['huawei'],
  小米: ['xiaomi', 'mi'],
  米家: ['xiaomi', 'mi'],
  红米: ['redmi', 'mi'],
  绿联: ['ugreen'],
  倍思: ['baseus'],
  西昊: ['sihoo'],
  追觅: ['dreame'],
  石头: ['roborock'],
  科沃斯: ['ecovacs'],
  云鲸: ['narwal'],
  添可: ['tineco'],
  雷柏: ['rapoo'],
  洛斐: ['lofree'],
  紫米: ['zmi'],
  北通: ['betop'],
  真我: ['realme'],
  一加: ['oneplus'],
  魅族: ['meizu'],
  极米: ['xgimi'],
  当贝: ['dangbei'],
  图拉斯: ['torras'],
  黑鲨: ['blackshark'],
  nb: ['nbzr'],
  'north bayou': ['nbzr'],
  三星: ['samsung'],
  戴森: ['dyson'],
  飞利浦: ['philips'],
  松下: ['panasonic'],
  铁三角: ['audiotechnica'],
  拜雅: ['beyerdynamic'],
  拜亚动力: ['beyerdynamic'],
  漫步者: ['edifier'],
  罗技: ['logitech'],
  雷蛇: ['razer'],
  大疆: ['dji'],
  安克: ['anker'],
  捷波朗: ['jabra'],
  韶音: ['shokz'],
  声阔: ['soundcore'],
  万魔: ['1more'],
  'b&o': ['bang-olufsen'],
  铂傲: ['bang-olufsen'],
  哈曼卡顿: ['harmankardon'],
  马歇尔: ['marshall'],
  魔声: ['monster'],
  捷波朗耳机: ['jabra'],
  耐克: ['nike'],
  阿迪达斯: ['adidas'],
  优衣库: ['uniqlo'],
  李宁: ['lining'],
  安踏: ['anta'],
  新秀丽: ['samsonite'],
  海尔: ['haier'],
  美的: ['midea'],
  格力: ['gree'],
  九阳: ['joyoung'],
  苏泊尔: ['supor'],
  方太: ['fotile'],
  老板: ['robam'],
  全友: ['quanyou'],
  顾家: ['kuka'],
  海信: ['hisense'],
  创维: ['skyworth'],
  联想: ['lenovo'],
  戴尔: ['dell'],
  华硕: ['asus'],
  宏碁: ['acer'],
  微星: ['msi'],
  tcl: ['tcl'],
  jbl: ['jbl'],
  群晖: ['synology'],
  bosch: ['bosch', 'bsh'],
  xiaomi: ['xiaomi', 'mi'],
  'the north face': ['thenorthface'],
  lg: ['lg'],
  'ge appliances': ['geappliances', 'bigcommerce'],
  thuma: ['thuma', 'ctfassets'],
  panasonic: ['panasonic', 'shopify'],
}

const EXTRA_TRUSTED_HOSTS = []

const GENERIC_BRAND_WORDS = new Set([
  'north', 'south', 'east', 'west', 'new', 'old', 'the', 'and',
  'inc', 'ltd', 'llc', 'corp', 'company', 'group', 'global',
  'china', 'chinese', 'official', 'store', 'shop', 'series',
  'pro', 'plus', 'max', 'mini', 'air', 'lite', 'ultra', 'smart',
  'home', 'tech', 'technology', 'digital', 'electronic',
  'electronics', 'life', 'living', 'lab', 'labs', 'studio',
])

function splitLabels(host) {
  return host
    .toLowerCase()
    .replace(/^www\./, '')
    .split(/[.\-_]+/)
    .filter(Boolean)
}

export function safeHostname(raw) {
  if (!raw) {
    return ''
  }
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

export function brandTokens(brand) {
  const tokens = new Set()
  const raw = (brand ?? '').toLowerCase()

  for (const [aliasKey, hosts] of Object.entries(BRAND_ALIASES)) {
    if (raw.includes(aliasKey)) {
      for (const host of hosts) {
        tokens.add(host)
      }
    }
  }

  const aliasWords = new Set()
  for (const aliasKey of Object.keys(BRAND_ALIASES)) {
    if (!aliasKey.includes(' ') || !raw.includes(aliasKey)) {
      continue
    }
    for (const word of aliasKey.split(' ')) {
      aliasWords.add(word)
    }
  }

  for (const word of raw.match(/[a-z0-9&]{3,}/g) ?? []) {
    if (!/[a-z]/.test(word) || GENERIC_BRAND_WORDS.has(word) || aliasWords.has(word)) {
      continue
    }
    tokens.add(word)
  }

  return [...tokens]
}

export function isBrandOfficialHost(hostOrUrl, tokens) {
  const host = hostOrUrl.includes('/') ? safeHostname(hostOrUrl) : hostOrUrl.toLowerCase()

  if (!host || !tokens.length) {
    return false
  }

  if (EXTRA_TRUSTED_HOSTS.some((trusted) => host === trusted || host.endsWith(`.${trusted}`))) {
    return true
  }

  const labels = splitLabels(host)

  return tokens.some((token) =>
    labels.some((label) => {
      if (token.length < 4) {
        return label === token
      }
      return label === token || label.startsWith(token)
    }),
  )
}

const MULTI_PART_SUFFIXES = [
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'co.uk',
  'com.hk', 'com.tw', 'com.sg', 'co.jp', 'co.kr', 'com.au',
]

export function registrableDomain(host) {
  const labels = host.toLowerCase().split('.').filter(Boolean)

  for (const suffix of MULTI_PART_SUFFIXES) {
    const suffixLabels = suffix.split('.').length
    if (host.endsWith(`.${suffix}`) && labels.length >= suffixLabels + 1) {
      return labels.slice(-(suffixLabels + 1)).join('.')
    }
  }

  return labels.slice(-2).join('.')
}

// ── SSRF 守卫（镜像 netGuard.ts，仅主机名/字面 IP）─────────────────

export function isBlockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true
  }

  const mapped = host.match(/^::ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/)
  if (mapped) {
    if (mapped[1]) {
      return isBlockedHost(mapped[1])
    }
    const high = Number.parseInt(mapped[2], 16)
    const low = Number.parseInt(mapped[3], 16)
    return isBlockedHost([high >> 8, high & 0xff, low >> 8, low & 0xff].join('.'))
  }

  if (host.includes(':')) {
    return host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host)
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/)
  if (!ipv4) {
    return false
  }

  const a = Number(ipv4[1])
  const b = Number(ipv4[2])

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

// ── 尺寸解析（只读头部字节）──────────────────────────────────────

export function readImageSize(buffer) {
  if (buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }

  if (buffer.length > 10 && buffer.toString('ascii', 0, 3) === 'GIF') {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
  }

  if (buffer.length > 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const variant = buffer.toString('ascii', 12, 16)
    try {
      if (variant === 'VP8X') {
        return {
          width: (buffer.readUIntLE(24, 3) & 0xffffff) + 1,
          height: (buffer.readUIntLE(27, 3) & 0xffffff) + 1,
        }
      }
      if (variant === 'VP8L') {
        const bits = buffer.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
      if (variant === 'VP8 ') {
        return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
      }
    } catch {
      return { width: 0, height: 0 }
    }
  }

  if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = buffer[offset + 1]
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof) {
        return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) }
      }
      const segmentLength = buffer.readUInt16BE(offset + 2)
      if (segmentLength <= 0) {
        break
      }
      offset += 2 + segmentLength
    }
  }

  return { width: 0, height: 0 }
}

/** 产物是否为合法的 WebP 容器（RIFF/WEBP + RIFF 长度字段自洽）。 */
export function isValidWebp(buffer) {
  if (!buffer || buffer.length < 16) {
    return false
  }
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') {
    return false
  }
  // RIFF size = 文件总长 - 8（允许 1 字节对齐误差）
  return Math.abs(buffer.readUInt32LE(4) - (buffer.length - 8)) <= 1
}

// ── 体检（镜像 gateImage，但把失败细分到 HTTP 状态）──────────────────

const MAX_REDIRECTS = 3

function classifyHttpStatus(status) {
  if (status === 403) return 'http_403'
  if (status === 404) return 'http_404'
  return `http_other_${status}`
}

function declaredBytesFromHeaders(headers) {
  const length = Number(headers.get('content-length') || 0)
  if (Number.isFinite(length) && length > 0) {
    return length
  }
  const range = headers.get('content-range') || ''
  const match = range.match(/\/(\d+)\s*$/)
  return match ? Number(match[1]) : 0
}

/** 读响应头 + 前 64KB 正文；调用方负责 status/content-type 判定前的状态分类。 */
async function readHead(response) {
  if (!response.body) {
    return Buffer.alloc(0)
  }

  const reader = response.body.getReader()
  const chunks = []
  let received = 0

  try {
    while (received < IMAGE_HEAD_BYTES) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      chunks.push(value)
      received += value.byteLength
    }
  } finally {
    reader.cancel().catch(() => {})
  }

  return Buffer.concat(chunks)
}

/**
 * 对单张图做体检。
 *
 * 返回 reason ∈ ok | http_403 | http_404 | http_other_<code> | timeout |
 *              not_image | too_small | bad_aspect | not_brand_host | network_error
 *
 * `requireBrandHost` 默认 true（与 gateImage 一致）。
 */
export async function probeImage(rawUrl, tokens, options = {}) {
  const {
    requireBrandHost = true,
    timeoutMs = IMAGE_PROBE_TIMEOUT_MS,
    referer,
  } = options

  const host = safeHostname(rawUrl)
  const startedAt = Date.now()
  const fail = (reason, extra = {}) => ({
    ok: false,
    reason,
    host,
    contentType: '',
    width: 0,
    height: 0,
    bytes: 0,
    latencyMs: Date.now() - startedAt,
    finalUrl: rawUrl,
    ...extra,
  })

  if (!rawUrl) {
    return fail('network_error', { error: 'empty url' })
  }

  // 闸一：品牌官域
  if (requireBrandHost && !isBrandOfficialHost(host, tokens)) {
    return fail('not_brand_host')
  }

  let initialUrl
  try {
    initialUrl = new URL(rawUrl)
    if (!['http:', 'https:'].includes(initialUrl.protocol) || isBlockedHost(initialUrl.hostname)) {
      return fail('network_error', { error: 'url not allowed' })
    }
  } catch {
    return fail('network_error', { error: 'invalid url' })
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    let currentUrl = initialUrl
    let response = null

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const headers = imageRequestHeaders(currentUrl.href)
      if (referer) {
        headers.Referer = referer
      }
      headers.Range = `bytes=0-${IMAGE_HEAD_BYTES - 1}`

      response = await fetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      })

      const location = response.headers.get('location')
      if (response.status < 300 || response.status >= 400 || !location) {
        break
      }

      await response.body?.cancel()
      const nextUrl = new URL(location, currentUrl)
      if (!['http:', 'https:'].includes(nextUrl.protocol) || isBlockedHost(nextUrl.hostname)) {
        return fail('network_error', { error: 'redirect not allowed' })
      }
      currentUrl = nextUrl

      if (hop === MAX_REDIRECTS) {
        return fail('network_error', { error: 'too many redirects' })
      }
    }

    if (response.status >= 400) {
      await response.body?.cancel()
      return fail(classifyHttpStatus(response.status), { finalUrl: currentUrl.href })
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    const bytes = declaredBytesFromHeaders(response.headers)

    if (!/^image\//i.test(contentType) && !contentType.startsWith('application/octet-stream')) {
      await response.body?.cancel()
      return fail('not_image', { contentType, finalUrl: currentUrl.href })
    }

    const buffer = await readHead(response)
    const { width, height } = readImageSize(buffer)

    if (!width || !height) {
      return {
        ok: true,
        reason: 'ok',
        host,
        contentType,
        width: 0,
        height: 0,
        bytes: bytes || buffer.length,
        latencyMs: Date.now() - startedAt,
        finalUrl: currentUrl.href,
      }
    }

    if (Math.min(width, height) < MIN_IMAGE_SIDE) {
      return fail('too_small', { contentType, width, height, bytes, finalUrl: currentUrl.href })
    }

    const aspect = width / height
    if (aspect < MIN_ASPECT || aspect > MAX_ASPECT) {
      return fail('bad_aspect', { contentType, width, height, bytes, finalUrl: currentUrl.href })
    }

    return {
      ok: true,
      reason: 'ok',
      host,
      contentType,
      width,
      height,
      bytes: bytes || buffer.length,
      latencyMs: Date.now() - startedAt,
      finalUrl: currentUrl.href,
    }
  } catch (error) {
    const aborted = error?.name === 'AbortError' || controller.signal.aborted
    return fail(aborted ? 'timeout' : 'network_error', {
      error: error instanceof Error ? error.message : String(error),
    })
  } finally {
    clearTimeout(timer)
  }
}

/** 完整下载（压缩用）。返回 buffer 与 content-type；超过 maxBytes 直接中止。 */
export async function downloadImage(rawUrl, options = {}) {
  const { timeoutMs = 30_000, maxBytes = 15 * 1024 * 1024, referer } = options

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    let currentUrl = new URL(rawUrl)
    if (!['http:', 'https:'].includes(currentUrl.protocol) || isBlockedHost(currentUrl.hostname)) {
      throw new Error('url not allowed')
    }

    // 逐跳跟随并复检 SSRF（与 imageProxy.ts 的 fetchImage 同口径）
    let response = null
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const headers = imageRequestHeaders(currentUrl.href)
      if (referer) {
        headers.Referer = referer
      }

      response = await fetch(currentUrl, { headers, redirect: 'manual', signal: controller.signal })

      const location = response.headers.get('location')
      if (response.status < 300 || response.status >= 400 || !location) {
        break
      }

      await response.body?.cancel()
      if (hop === MAX_REDIRECTS) {
        throw new Error('too many redirects')
      }
      const nextUrl = new URL(location, currentUrl)
      if (!['http:', 'https:'].includes(nextUrl.protocol) || isBlockedHost(nextUrl.hostname)) {
        throw new Error('redirect not allowed')
      }
      currentUrl = nextUrl
    }

    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`HTTP ${response.status}`)
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    if (!/^image\//i.test(contentType) && !contentType.startsWith('application/octet-stream')) {
      await response.body?.cancel()
      throw new Error(`not an image: ${contentType || '(empty)'}`)
    }

    const declared = Number(response.headers.get('content-length') || 0)
    if (declared > maxBytes) {
      await response.body?.cancel()
      throw new Error(`too large: ${declared} bytes`)
    }

    const chunks = []
    let received = 0
    for await (const chunk of response.body) {
      received += chunk.byteLength
      if (received > maxBytes) {
        throw new Error(`too large: >${maxBytes} bytes`)
      }
      chunks.push(chunk)
    }

    return { buffer: Buffer.concat(chunks), contentType }
  } finally {
    clearTimeout(timer)
  }
}
