/**
 * 温和的接口防护工具（只拦明显刷接口/跨站盗刷，尽量不误杀正常用户）。
 *
 * 设计原则：
 * - 单 IP 滑动窗口默认每分钟 20 次（CHAT_RATE_LIMIT_PER_MIN=0 可一键关闭）；
 * - 跨站 Origin 检查只在「带了 Origin 且与当前 Host 不一致」时拦截，
 *   不带 Origin（curl、本地脚本、隐私浏览器）一律放行；
 * - 纯内存实现，零外部依赖，适合 Vercel Serverless 单实例热启动期止损。
 */

import type { H3Event } from 'h3'

const WINDOW_MS = 60_000
const MAX_TRACKED_IPS = 1000

const ipHits = new Map<string, number[]>()

function extractClientIp(event: H3Event): string {
  const headers = event.node.req.headers
  const forwarded = headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0]?.trim() || 'unknown'
  }
  const realIp = headers['x-real-ip']
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim()
  }
  return event.node.req.socket?.remoteAddress || 'unknown'
}

function pruneStaleEntries(now: number) {
  if (ipHits.size <= MAX_TRACKED_IPS) {
    return
  }

  for (const [ip, timestamps] of ipHits.entries()) {
    const fresh = timestamps.filter((ts) => now - ts < WINDOW_MS)
    if (fresh.length === 0) {
      ipHits.delete(ip)
    } else {
      ipHits.set(ip, fresh)
    }
  }
}

export interface RateLimitResult {
  allowed: boolean
  retryAfterSec: number
}

export function checkChatRateLimit(event: H3Event, maxPerMinute: number): RateLimitResult {
  // 设为 0 或负数时关闭限流
  if (!Number.isFinite(maxPerMinute) || maxPerMinute <= 0) {
    return { allowed: true, retryAfterSec: 0 }
  }

  const now = Date.now()
  const ip = extractClientIp(event)
  const history = (ipHits.get(ip) ?? []).filter((ts) => now - ts < WINDOW_MS)

  if (history.length >= maxPerMinute) {
    const oldest = history[0] ?? now
    const retryAfterSec = Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000))
    ipHits.set(ip, history)
    return { allowed: false, retryAfterSec }
  }

  history.push(now)
  ipHits.set(ip, history)
  pruneStaleEntries(now)
  return { allowed: true, retryAfterSec: 0 }
}

/**
 * 温和的同源检查：
 * - 没带 Origin（例如 curl、验收脚本、隐私浏览器）直接放行；
 * - 带了 Origin 但和当前请求的 Host 一致，放行；
 * - 明确来自其他域名的浏览器跨域 POST，拦截。
 */
export function isAllowedOrigin(event: H3Event): boolean {
  const origin = event.node.req.headers.origin
  if (typeof origin !== 'string' || !origin.trim()) {
    return true
  }

  const hostHeader = event.node.req.headers['x-forwarded-host'] || event.node.req.headers.host
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader
  if (!host) {
    return true
  }

  try {
    const originHost = new URL(origin).host.toLowerCase()
    return originHost === host.toLowerCase()
  } catch {
    return false
  }
}
