import { getSession, type CloudEnv } from './_lib/auth'
import { acquireApplicationWriteLease, releaseApplicationWriteLease } from './_lib/storage'
interface Env extends CloudEnv {}
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '1' } })

export const onRequest: PagesFunction<Env> = async (context) => {
  const url = new URL(context.request.url)
  const path = url.pathname
  const method = context.request.method.toUpperCase()
  const publicAuthRoutes = new Set(['/api/auth/login', '/api/auth/check', '/api/auth/logout'])
  const requiresCloudSession = path.startsWith('/api/') || path.startsWith('/media/')
  if (!requiresCloudSession || publicAuthRoutes.has(path)) return context.next()

  let leaseKey:string | null = null
  try {
    const session = await getSession(context.request, context.env)
    if (!session) return json({ error: '請先登入「慢半拍系列」。', code: 'AUTH_REQUIRED' }, 401)
    if (path.startsWith('/media/') && method !== 'GET' && method !== 'HEAD') return json({ error: '不允許的媒體請求。' }, 405)
    if (path.startsWith('/api/') && method !== 'GET' && method !== 'HEAD' && session.role !== 'admin') {
      // Guests may save their own chord-analysis corrections, namespaced by the API.
      if (!(path === '/api/state' && method === 'PUT' && session.role === 'guest')) {
        return json({ error: '訪客帳戶僅可瀏覽與播放，不能管理曲庫。', code: 'ADMIN_REQUIRED' }, 403)
      }
    }

    // Stage uploads and cleanup operations also take write leases so a final
    // cutover cannot overlap a request that is still mutating a generation.
    // Commit and rollback acquire the exclusive maintenance lock themselves.
    const restoreAction = path === '/api/admin/full-backup' ? url.searchParams.get('action') : null
    const ownsRestoreGate = restoreAction === 'restore-stage-commit' || restoreAction === 'restore-rollback' || restoreAction === 'restore-stage-cleanup'
    if (path.startsWith('/api/') && method !== 'GET' && method !== 'HEAD' && !ownsRestoreGate) {
      leaseKey = await acquireApplicationWriteLease(context.env.DB)
      if (!leaseKey) {
        return json({
          error: '曲庫正在執行完整還原切換，寫入暫時暫停，請稍後重試。',
          code: 'RESTORE_IN_PROGRESS',
          retryAfterMs: 1000
        }, 423)
      }
    }
  } catch (error) {
    console.error('[慢半拍] Auth / write-gate middleware error:', error)
    return json({ error: '雲端登入或維護鎖服務尚未正確設定。', code: 'WRITE_GATE_UNAVAILABLE' }, 503)
  }

  try {
    return await context.next()
  } finally {
    if (leaseKey) {
      try {
        await releaseApplicationWriteLease(context.env.DB,leaseKey)
      } catch (error) {
        // The lease expires automatically if a request is terminated before cleanup.
        console.error('[慢半拍] Failed to release application write lease:', error)
      }
    }
  }
}
