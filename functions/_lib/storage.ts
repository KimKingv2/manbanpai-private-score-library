export const RESTORE_CONTROL_KEY = '__manbanpai_restore_control'
export const RESTORE_WRITE_GATE_KEY = '__manbanpai_restore_write_gate'
export const RESTORE_WRITE_LEASE_PREFIX = '__manbanpai_write_lease__'
export const RESTORE_CLEANUP_PREFIX = '__manbanpai_restore_cleanup__'
export const RESTORE_MULTIPART_PREFIX = '__manbanpai_restore_multipart__'
export const RESTORE_OBJECT_ROOT = '__mb_generation/'

export const RESTORE_WRITE_LEASE_TTL_MS = 60 * 60 * 1000
export const RESTORE_WRITE_LOCK_TTL_MS = 30 * 60 * 1000

export type RestoreControl = {
  activePrefix:string
  rollbackPrefix:string | null
  restoreId:string | null
  committedAt?:string
  rolledBackAt?:string
}

export type RestoreWriteGate = {
  locked:boolean
  owner:string | null
  lockedAt:number | null
  lockExpiresAt:number | null
}

const EMPTY_CONTROL:RestoreControl = {activePrefix:'',rollbackPrefix:null,restoreId:null}
const EMPTY_WRITE_GATE:RestoreWriteGate = {locked:false,owner:null,lockedAt:null,lockExpiresAt:null}
const VALID_PREFIX = /^__mb_generation\/[a-f0-9]{32}\/$/
const VALID_OWNER = /^[A-Za-z0-9:_-]{1,160}$/

export function isValidStoragePrefix(prefix:string):boolean {
  return !prefix || VALID_PREFIX.test(prefix)
}

export function isRestoreInternalAppStateKey(key:string):boolean {
  return key === RESTORE_CONTROL_KEY ||
    key === RESTORE_WRITE_GATE_KEY ||
    key.startsWith(RESTORE_WRITE_LEASE_PREFIX) ||
    key.startsWith(RESTORE_CLEANUP_PREFIX) ||
    key.startsWith(RESTORE_MULTIPART_PREFIX)
}

export async function ensureRestoreWriteGate(db:D1Database):Promise<void> {
  await db.prepare(
    'INSERT OR IGNORE INTO app_state(state_key,value_json,updated_at) VALUES(?,?,?)'
  ).bind(RESTORE_WRITE_GATE_KEY,JSON.stringify(EMPTY_WRITE_GATE),Date.now()).run()
}

export async function getRestoreWriteGate(db:D1Database):Promise<RestoreWriteGate> {
  const row = await db.prepare('SELECT value_json FROM app_state WHERE state_key=?')
    .bind(RESTORE_WRITE_GATE_KEY).first<{value_json:string}>()
  if (!row) return {...EMPTY_WRITE_GATE}
  try {
    const parsed = JSON.parse(row.value_json) as Partial<RestoreWriteGate> | null
    if (!parsed || typeof parsed !== 'object' || typeof parsed.locked !== 'boolean') {
      throw new Error('Restore write gate has an invalid shape.')
    }
    const owner = parsed.owner === null || typeof parsed.owner === 'string' ? parsed.owner : null
    const lockedAt = parsed.lockedAt === null || (typeof parsed.lockedAt === 'number' && Number.isFinite(parsed.lockedAt))
      ? parsed.lockedAt : null
    const lockExpiresAt = parsed.lockExpiresAt === null || (typeof parsed.lockExpiresAt === 'number' && Number.isFinite(parsed.lockExpiresAt))
      ? parsed.lockExpiresAt : null
    if (parsed.locked && (!owner || !VALID_OWNER.test(owner) || !lockedAt || !lockExpiresAt)) {
      throw new Error('Restore write gate lock metadata is incomplete.')
    }
    return {locked:parsed.locked,owner,lockedAt,lockExpiresAt}
  } catch {
    throw new Error('還原維護鎖資料損毀，系統已拒絕新的寫入操作。')
  }
}

export async function clearExpiredRestoreWriteLeases(db:D1Database,now=Date.now()):Promise<void> {
  await db.prepare(
    "DELETE FROM app_state WHERE substr(state_key,1,?)=? AND CASE WHEN json_valid(value_json) THEN CAST(COALESCE(json_extract(value_json,'$.expiresAt'),0) AS INTEGER) ELSE 0 END <= ?"
  ).bind(RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,now).run()
}

export async function countActiveRestoreWriteLeases(db:D1Database,now=Date.now()):Promise<number> {
  const row = await db.prepare(
    "SELECT COUNT(*) AS count FROM app_state WHERE substr(state_key,1,?)=? AND CASE WHEN json_valid(value_json) THEN CAST(COALESCE(json_extract(value_json,'$.expiresAt'),0) AS INTEGER) ELSE 0 END > ?"
  ).bind(RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,now).first<{count:number}>()
  return Number(row?.count) || 0
}

/**
 * Remove an expired maintenance lock only after all non-expired application
 * write leases have drained. This also recovers a lock if the Worker was
 * terminated before its finally block could release it.
 */
export async function clearExpiredRestoreWriteLock(db:D1Database,now=Date.now()):Promise<void> {
  await ensureRestoreWriteGate(db)
  await clearExpiredRestoreWriteLeases(db,now)
  await db.prepare(
    `UPDATE app_state
     SET value_json=json_object('locked',0,'owner',NULL,'lockedAt',NULL,'lockExpiresAt',NULL),updated_at=?
     WHERE state_key=? AND json_valid(value_json)
       AND COALESCE(json_extract(value_json,'$.locked'),0)=1
       AND CAST(COALESCE(json_extract(value_json,'$.lockExpiresAt'),0) AS INTEGER) <= ?
       AND NOT EXISTS (
         SELECT 1 FROM app_state AS lease
         WHERE substr(lease.state_key,1,?)=?
           AND CASE WHEN json_valid(lease.value_json) THEN CAST(COALESCE(json_extract(lease.value_json,'$.expiresAt'),0) AS INTEGER) ELSE 0 END > ?
       )`
  ).bind(now,RESTORE_WRITE_GATE_KEY,now,RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,now).run()
}

/**
 * Atomically admit an application write only while the restore gate is open.
 * A separate short-lived D1 lease row lets restore wait for in-flight writes
 * and lets crashed requests expire without permanently wedging the counter.
 */
export async function acquireApplicationWriteLease(db:D1Database):Promise<string | null> {
  await ensureRestoreWriteGate(db)
  const now = Date.now()
  await clearExpiredRestoreWriteLock(db,now)
  const token = crypto.randomUUID().replace(/-/g,'')
  const leaseKey = RESTORE_WRITE_LEASE_PREFIX + token
  const expiresAt = now + RESTORE_WRITE_LEASE_TTL_MS
  const result = await db.prepare(
    `INSERT OR IGNORE INTO app_state(state_key,value_json,updated_at)
     SELECT ?,?,?
     WHERE EXISTS (
       SELECT 1 FROM app_state
       WHERE state_key=? AND json_valid(value_json)
         AND COALESCE(json_extract(value_json,'$.locked'),0)=0
     )`
  ).bind(leaseKey,JSON.stringify({startedAt:now,expiresAt}),now,RESTORE_WRITE_GATE_KEY).run()
  return Number(result.meta?.changes || 0) === 1 ? leaseKey : null
}

export async function releaseApplicationWriteLease(db:D1Database,leaseKey:string):Promise<void> {
  if (!leaseKey.startsWith(RESTORE_WRITE_LEASE_PREFIX)) return
  await db.prepare('DELETE FROM app_state WHERE state_key=?').bind(leaseKey).run()
}

export async function acquireRestoreWriteLock(db:D1Database,owner:string,now=Date.now()):Promise<boolean> {
  if (!VALID_OWNER.test(owner)) throw new Error('還原維護鎖識別碼不正確。')
  await ensureRestoreWriteGate(db)
  await clearExpiredRestoreWriteLock(db,now)
  const result = await db.prepare(
    `UPDATE app_state
     SET value_json=json_object('locked',1,'owner',?,'lockedAt',?,'lockExpiresAt',?),updated_at=?
     WHERE state_key=? AND json_valid(value_json)
       AND COALESCE(json_extract(value_json,'$.locked'),0)=0`
  ).bind(owner,now,now+RESTORE_WRITE_LOCK_TTL_MS,now,RESTORE_WRITE_GATE_KEY).run()
  return Number(result.meta?.changes || 0) === 1
}

export async function releaseRestoreWriteLock(db:D1Database,owner:string):Promise<void> {
  await db.prepare(
    `UPDATE app_state
     SET value_json=json_object('locked',0,'owner',NULL,'lockedAt',NULL,'lockExpiresAt',NULL),updated_at=?
     WHERE state_key=? AND json_valid(value_json) AND json_extract(value_json,'$.owner')=?`
  ).bind(Date.now(),RESTORE_WRITE_GATE_KEY,owner).run()
}

export async function getRestoreControl(db:D1Database):Promise<RestoreControl> {
  const row = await db.prepare('SELECT value_json FROM app_state WHERE state_key=?')
    .bind(RESTORE_CONTROL_KEY).first<{value_json:string}>()
  if (!row) return EMPTY_CONTROL
  try {
    const parsed = JSON.parse(row.value_json) as Partial<RestoreControl> | null
    if (!parsed || typeof parsed !== 'object' || typeof parsed.activePrefix !== 'string') {
      throw new Error('Storage control record has an invalid shape.')
    }
    const activePrefix = parsed.activePrefix
    const rollbackPrefix = parsed.rollbackPrefix === null || typeof parsed.rollbackPrefix === 'string'
      ? parsed.rollbackPrefix
      : null
    if (!isValidStoragePrefix(activePrefix) || (rollbackPrefix !== null && !isValidStoragePrefix(rollbackPrefix))) {
      throw new Error('Storage generation prefix is invalid.')
    }
    if (parsed.rollbackPrefix !== null && typeof parsed.rollbackPrefix !== 'string') {
      throw new Error('Rollback generation prefix is invalid.')
    }
    return {
      activePrefix,
      rollbackPrefix,
      restoreId:typeof parsed.restoreId === 'string' && /^[a-f0-9]{32}$/.test(parsed.restoreId) ? parsed.restoreId : null,
      committedAt:typeof parsed.committedAt === 'string' ? parsed.committedAt : undefined,
      rolledBackAt:typeof parsed.rolledBackAt === 'string' ? parsed.rolledBackAt : undefined
    }
  } catch {
    throw new Error('還原儲存版本指標損毀，系統已停止存取 R2，避免讀取錯誤版本。')
  }
}

export async function getActiveStoragePrefix(db:D1Database):Promise<string> {
  return (await getRestoreControl(db)).activePrefix
}

export function withStoragePrefix(prefix:string,key:string):string {
  return prefix + key
}

export function isRestoreId(value:unknown):value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

export function stagingStoragePrefix(restoreId:string):string {
  if (!isRestoreId(restoreId)) throw new Error('還原工作識別碼不正確。')
  return RESTORE_OBJECT_ROOT + restoreId + '/'
}

export function restoreStageTableName(restoreId:string,tableName:string):string {
  if (!isRestoreId(restoreId) || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(tableName)) {
    throw new Error('還原暫存資料表名稱不正確。')
  }
  return '__mb_restore_stage_' + restoreId + '_' + tableName
}

export function restorePreviousTableName(tableName:string):string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(tableName)) throw new Error('資料表名稱不正確。')
  return '__mb_restore_previous_' + tableName
}
