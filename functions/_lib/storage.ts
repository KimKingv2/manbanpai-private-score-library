export const RESTORE_CONTROL_KEY = '__manbanpai_restore_control'
export const RESTORE_OBJECT_ROOT = '__mb_generation/'

export type RestoreControl = {
  activePrefix:string
  rollbackPrefix?:string | null
  restoreId?:string | null
  committedAt?:string
  rolledBackAt?:string
}

const EMPTY_CONTROL:RestoreControl = {activePrefix:'',rollbackPrefix:null,restoreId:null}
const VALID_PREFIX = /^__mb_generation\/[a-f0-9]{32}\/$/

export async function getRestoreControl(db:D1Database):Promise<RestoreControl> {
  const row = await db.prepare('SELECT value_json FROM app_state WHERE state_key=?')
    .bind(RESTORE_CONTROL_KEY).first<{value_json:string}>()
  if (!row?.value_json) return EMPTY_CONTROL
  try {
    const parsed = JSON.parse(row.value_json) as Partial<RestoreControl>
    const activePrefix = typeof parsed.activePrefix === 'string' ? parsed.activePrefix : ''
    const rollbackPrefix = typeof parsed.rollbackPrefix === 'string' ? parsed.rollbackPrefix : null
    if (activePrefix && !VALID_PREFIX.test(activePrefix)) return EMPTY_CONTROL
    if (rollbackPrefix && !VALID_PREFIX.test(rollbackPrefix)) return EMPTY_CONTROL
    return {
      activePrefix,
      rollbackPrefix,
      restoreId:typeof parsed.restoreId === 'string' ? parsed.restoreId : null,
      committedAt:typeof parsed.committedAt === 'string' ? parsed.committedAt : undefined,
      rolledBackAt:typeof parsed.rolledBackAt === 'string' ? parsed.rolledBackAt : undefined
    }
  } catch {
    return EMPTY_CONTROL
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
