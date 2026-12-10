import { getSession, type CloudEnv } from '../../_lib/auth'
import {
  acquireRestoreWriteLock,
  clearExpiredRestoreWriteLeases,
  countActiveRestoreWriteLeases,
  getRestoreControl,
  getRestoreWriteGate,
  isRestoreId,
  releaseRestoreWriteLock,
  restorePreviousTableName,
  restoreStageTableName,
  stagingStoragePrefix,
  RESTORE_CONTROL_KEY,
  RESTORE_WRITE_GATE_KEY,
  RESTORE_WRITE_LEASE_PREFIX,
  RESTORE_CLEANUP_PREFIX,
  RESTORE_MULTIPART_PREFIX,
  RESTORE_OBJECT_ROOT
} from '../../_lib/storage'

interface Env extends CloudEnv {}
type SchemaRow = { type:string; name:string; tbl_name:string; sql:string | null }
type HttpMetadata = {
  contentType?:string
  contentLanguage?:string
  contentDisposition?:string
  contentEncoding?:string
  cacheControl?:string
  cacheExpiry?:string
}
const json = (body:unknown,status=200) => new Response(JSON.stringify(body),{
  status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}
})
const quoteIdentifier = (value:string) => '"' + value.replace(/"/g,'""') + '"'
const isObjectKey = (value:unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 900 && !value.includes('\u0000')
const isTableName = (value:unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value)
const APP_PAGE_SIZE = 10

async function waitForApplicationWritesToDrain(env:Env,timeoutMs=10_000):Promise<number> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    await clearExpiredRestoreWriteLeases(env.DB)
    const active = await countActiveRestoreWriteLeases(env.DB)
    if (active === 0 || Date.now() >= deadline) return active
    await new Promise(resolve=>setTimeout(resolve,100))
  }
}

function appStateExportFilter():string {
  return "state_key NOT IN (?,?) AND substr(state_key,1,?) <> ? AND substr(state_key,1,?) <> ? AND substr(state_key,1,?) <> ?"
}

function bindAppStateExportFilter(statement:D1PreparedStatement):D1PreparedStatement {
  return statement.bind(
    RESTORE_CONTROL_KEY,RESTORE_WRITE_GATE_KEY,
    RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,
    RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX,
    RESTORE_MULTIPART_PREFIX.length,RESTORE_MULTIPART_PREFIX
  )
}

async function isStagingGenerationWritable(env:Env,restoreId:string):Promise<boolean> {
  const prefix = stagingStoragePrefix(restoreId)
  const control = await getRestoreControl(env.DB)
  if (control.activePrefix === prefix || control.rollbackPrefix === prefix) return false
  const cleanup = await env.DB.prepare('SELECT 1 AS present FROM app_state WHERE state_key=?')
    .bind(RESTORE_CLEANUP_PREFIX+restoreId).first<{present:number}>()
  if (Number(cleanup?.present) === 1) return false
  const finalizing = await env.DB.prepare(
    "SELECT 1 AS present FROM app_state WHERE substr(state_key,1,?)=? AND json_valid(value_json) AND json_extract(value_json,'$.status')='finalizing' LIMIT 1"
  ).bind(RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX).first<{present:number}>()
  return Number(finalizing?.present) !== 1
}

async function getSchema(env:Env):Promise<SchemaRow[]> {
  const result = await env.DB.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY type,name"
  ).all<SchemaRow>()
  return (result.results || [])
    .filter(row=>!String(row.name).startsWith('__mb_restore_'))
    .map(row => ({
      type:String(row.type),name:String(row.name),tbl_name:String(row.tbl_name),sql:row.sql === null ? null : String(row.sql)
    }))
}
async function schemaSignature(schema:SchemaRow[]):Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(schema))
  const digest = await crypto.subtle.digest('SHA-256',bytes)
  return Array.from(new Uint8Array(digest),value=>value.toString(16).padStart(2,'0')).join('')
}
function parseMetadata(value:string | null):{httpMetadata:Record<string,unknown>;customMetadata:Record<string,string>} {
  if (!value) return {httpMetadata:{},customMetadata:{}}
  try {
    const binary = atob(value)
    const bytes = Uint8Array.from(binary,char=>char.charCodeAt(0))
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {httpMetadata?:HttpMetadata;customMetadata?:Record<string,string>}
    const raw = parsed.httpMetadata || {}
    const httpMetadata:Record<string,unknown> = {}
    for (const key of ['contentType','contentLanguage','contentDisposition','contentEncoding','cacheControl'] as const) {
      const item = raw[key]
      if (typeof item === 'string') httpMetadata[key] = item
    }
    if (raw.cacheExpiry && Number.isFinite(Date.parse(raw.cacheExpiry))) httpMetadata.cacheExpiry = new Date(raw.cacheExpiry)
    const customMetadata:Record<string,string> = {}
    for (const [key,item] of Object.entries(parsed.customMetadata || {})) {
      if (typeof item === 'string' && key.length <= 128) customMetadata[key] = item
    }
    return {httpMetadata,customMetadata}
  } catch {
    throw new Error('備份中的 R2 Metadata 格式不正確。')
  }
}
function r2ObjectMetadata(object:R2Object,key=object.key):Record<string,unknown> {
  const http = object.httpMetadata || {}
  return {
    key,size:object.size,etag:object.etag,uploaded:object.uploaded?.toISOString?.() || null,
    httpMetadata:{
      contentType:http.contentType,contentLanguage:http.contentLanguage,contentDisposition:http.contentDisposition,
      contentEncoding:http.contentEncoding,cacheControl:http.cacheControl,
      cacheExpiry:http.cacheExpiry?.toISOString?.() || undefined
    },
    customMetadata:object.customMetadata || {}
  }
}
function activePrefixIsValid(prefix:string):boolean {
  return !prefix || /^__mb_generation\/[a-f0-9]{32}\/$/.test(prefix)
}
function activeObjectKey(prefix:string,key:string):string {
  return prefix + key
}
async function applicationTables(env:Env) {
  return getSchema(env).then(schema=>schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations'))
}
async function getTableColumns(env:Env,tableName:string):Promise<string[]> {
  const result = await env.DB.prepare('PRAGMA table_info('+quoteIdentifier(tableName)+')').all<{name:string}>()
  return (result.results || []).map(column=>String(column.name))
}
function validateRows(rows:unknown,columns:string[],tableName:string):Array<Record<string,unknown>> {
  if (!Array.isArray(rows) || rows.length > 50) throw new Error('每次最多還原 50 筆資料列。')
  return rows.map(row=>{
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('備份資料列格式不正確。')
    const keys = Object.keys(row).sort()
    const expected = [...columns].sort()
    if (keys.length !== expected.length || keys.some((key,index)=>key !== expected[index])) {
      throw new Error('資料表 '+tableName+' 的欄位與目前 Schema 不符。')
    }
    return row as Record<string,unknown>
  })
}
async function internalTableExists(env:Env,tableName:string):Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?")
    .bind(tableName).first<{present:number}>()
  return Number(row?.present) === 1
}
function isInternalObjectKey(key:string):boolean {
  return key.startsWith(RESTORE_OBJECT_ROOT)
}

export const onRequest:PagesFunction<Env> = async ({request,env}) => {
  const session = await getSession(request,env)
  if (!session) return json({error:'請先以管理員身分登入。'},401)
  if (session.role !== 'admin') return json({error:'完整備份與還原僅限管理員。'},403)

  const url = new URL(request.url)
  const action = url.searchParams.get('action') || ''
  const method = request.method.toUpperCase()

  try {
    if (method === 'GET' && action === 'database-schema') {
      const schema = await getSchema(env)
      const tables = []
      for (const table of schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')) {
        if (!isTableName(table.name)) throw new Error('資料表名稱包含不支援的字元。')
        const columns = await getTableColumns(env,table.name)
        let countSql = 'SELECT COUNT(*) AS count FROM '+quoteIdentifier(table.name)
        let countStatement = env.DB.prepare(countSql)
        if (table.name === 'app_state') {
          countSql += ' WHERE '+appStateExportFilter()
          countStatement = bindAppStateExportFilter(env.DB.prepare(countSql))
        }
        const countResult = await countStatement.first<{count:number}>()
        const rowCount = Number(countResult?.count) || 0
        tables.push({name:table.name,columns,rowCount,pageCount:Math.ceil(rowCount/APP_PAGE_SIZE)})
      }
      return json({schemaSignature:await schemaSignature(schema),schema,tables,pageSize:APP_PAGE_SIZE})
    }

    if (method === 'GET' && action === 'database-table') {
      const tableName = url.searchParams.get('table') || ''
      const offset = Number(url.searchParams.get('offset') || 0)
      const limit = Number(url.searchParams.get('limit') || APP_PAGE_SIZE)
      if (!isTableName(tableName) || !Number.isSafeInteger(offset) || offset < 0 || limit !== APP_PAGE_SIZE) {
        return json({error:'D1 分頁讀取參數不正確。'},400)
      }
      if (tableName === 'd1_migrations') return json({error:'不匯出 Wrangler 管理的 Migration 歷史。'},403)
      const schema = await getSchema(env)
      if (!schema.some(item=>item.type === 'table' && item.name === tableName)) return json({error:'找不到備份資料表。'},404)
      const quoted = quoteIdentifier(tableName)
      const statement = tableName === 'app_state'
        ? env.DB.prepare('SELECT * FROM '+quoted+' WHERE '+appStateExportFilter()+' ORDER BY rowid LIMIT ? OFFSET ?')
          .bind(RESTORE_CONTROL_KEY,RESTORE_WRITE_GATE_KEY,RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX,RESTORE_MULTIPART_PREFIX.length,RESTORE_MULTIPART_PREFIX,limit,offset)
        : env.DB.prepare('SELECT * FROM '+quoted+' ORDER BY rowid LIMIT ? OFFSET ?').bind(limit,offset)
      const result = await statement.all<Record<string,unknown>>()
      return json({rows:result.results || []})
    }

    if (method === 'GET' && action === 'database-counts') {
      const tables = []
      for (const table of await applicationTables(env)) {
        let statement = env.DB.prepare('SELECT COUNT(*) AS count FROM '+quoteIdentifier(table.name))
        if (table.name === 'app_state') {
          statement = env.DB.prepare('SELECT COUNT(*) AS count FROM app_state WHERE '+appStateExportFilter())
            .bind(RESTORE_CONTROL_KEY,RESTORE_WRITE_GATE_KEY,RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX,RESTORE_MULTIPART_PREFIX.length,RESTORE_MULTIPART_PREFIX)
        }
        const result = await statement.first<{count:number}>()
        tables.push({name:table.name,count:Number(result?.count) || 0})
      }
      return json({tables})
    }

    if (method === 'GET' && action === 'objects') {
      const control = await getRestoreControl(env.DB)
      if (!activePrefixIsValid(control.activePrefix)) return json({error:'目前 R2 儲存版本指標不正確，已停止讀取。'},500)
      const cursor = url.searchParams.get('cursor') || undefined
      const result = await env.DATA.list({
        limit:500,
        prefix:control.activePrefix || undefined,
        ...(cursor ? {cursor}:{}),
        include:['httpMetadata','customMetadata']
      })
      const objects = (result.objects || [])
        .filter(object=>control.activePrefix || !isInternalObjectKey(object.key))
        .map(object=>{
          const logicalKey = control.activePrefix ? object.key.slice(control.activePrefix.length) : object.key
          return r2ObjectMetadata(object,logicalKey)
        })
      return json({objects,truncated:result.truncated,cursor:result.truncated ? result.cursor : null})
    }

    if ((method === 'GET' || method === 'HEAD') && action === 'object') {
      const key = url.searchParams.get('key')
      if (!isObjectKey(key)) return json({error:'R2 Object Key 不正確。'},400)
      const control = await getRestoreControl(env.DB)
      if (!activePrefixIsValid(control.activePrefix)) return json({error:'目前 R2 儲存版本指標不正確。'},500)
      const object = await env.DATA.get(activeObjectKey(control.activePrefix,key))
      if (!object) return json({error:'備份所需的 R2 物件不存在：'+key},404)
      const headers = new Headers()
      // Do not forward Content-Encoding here: Fetch could transparently decode it.
      headers.set('ETag',object.httpEtag)
      headers.set('Content-Length',String(object.size))
      headers.set('Cache-Control','no-store')
      headers.set('X-Content-Type-Options','nosniff')
      return new Response(method === 'HEAD' ? null : object.body,{status:200,headers})
    }

    if (method === 'GET' && action === 'restore-state') {
      const control = await getRestoreControl(env.DB)
      const schema = await getSchema(env)
      let rollbackTablesReady = true
      for (const table of await applicationTables(env)) {
        if (!await internalTableExists(env,restorePreviousTableName(table.name))) { rollbackTablesReady = false; break }
      }
      const gate = await getRestoreWriteGate(env.DB)
      const maintenance = {
        locked:gate.locked,
        lockedAt:gate.lockedAt,
        activeWrites:await countActiveRestoreWriteLeases(env.DB)
      }
      const markerRows = await env.DB.prepare(
        'SELECT state_key,value_json FROM app_state WHERE substr(state_key,1,?)=?'
      ).bind(RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX).all<{state_key:string;value_json:string}>()
      const pendingFinalizations:string[] = []
      for (const row of markerRows.results || []) {
        try {
          const marker = JSON.parse(row.value_json) as {status?:unknown}
          const restoreId = row.state_key.slice(RESTORE_CLEANUP_PREFIX.length)
          if (marker.status === 'finalizing' && isRestoreId(restoreId)) pendingFinalizations.push(restoreId)
        } catch {
          // Invalid markers are not silently treated as completed work.
        }
      }
      return json({
        activeGeneration:!!control.activePrefix,
        activeRestoreId:control.restoreId || null,
        rollbackAvailable:control.rollbackPrefix !== null && rollbackTablesReady,
        committedAt:control.committedAt || null,
        rolledBackAt:control.rolledBackAt || null,
        pendingFinalizations,
        maintenance
      })
    }

    if (method === 'GET' && action === 'generation-inventory') {
      // Read-only inventory: never mutates D1 or R2. The browser aggregates
      // object summaries across R2 cursors so large buckets remain pageable.
      const control = await getRestoreControl(env.DB)
      const cursor = url.searchParams.get('cursor') || undefined
      const [objectPage,tableResult,markerResult,baseTables] = await Promise.all([
        env.DATA.list({limit:1000,...(cursor ? {cursor}:{})}),
        env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{name:string}>(),
        env.DB.prepare(
          'SELECT state_key,value_json FROM app_state WHERE substr(state_key,1,?)=? OR substr(state_key,1,?)=?'
        ).bind(
          RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX,
          RESTORE_MULTIPART_PREFIX.length,RESTORE_MULTIPART_PREFIX
        ).all<{state_key:string;value_json:string}>(),
        applicationTables(env)
      ])

      type ObjectSummary = {restoreId:string;objectCount:number;bytes:number;oldestUploadedAt:string|null;newestUploadedAt:string|null}
      const generations = new Map<string,ObjectSummary>()
      const legacyObjects = {objectCount:0,bytes:0,oldestUploadedAt:null as string|null,newestUploadedAt:null as string|null}
      const invalidReservedObjects = {objectCount:0,bytes:0}
      const updateTimeRange = (target:{oldestUploadedAt:string|null;newestUploadedAt:string|null},uploadedAt:string|null) => {
        if (!uploadedAt || !Number.isFinite(Date.parse(uploadedAt))) return
        if (!target.oldestUploadedAt || Date.parse(uploadedAt) < Date.parse(target.oldestUploadedAt)) target.oldestUploadedAt = uploadedAt
        if (!target.newestUploadedAt || Date.parse(uploadedAt) > Date.parse(target.newestUploadedAt)) target.newestUploadedAt = uploadedAt
      }
      for (const object of objectPage.objects || []) {
        const size = Math.max(0,Number(object.size) || 0)
        const uploadedAt = object.uploaded instanceof Date && Number.isFinite(object.uploaded.getTime())
          ? object.uploaded.toISOString()
          : null
        if (object.key.startsWith(RESTORE_OBJECT_ROOT)) {
          const match = object.key.match(/^__mb_generation\/([a-f0-9]{32})\/.+$/)
          if (!match) {
            invalidReservedObjects.objectCount++
            invalidReservedObjects.bytes += size
            continue
          }
          let summary = generations.get(match[1])
          if (!summary) {
            summary = {restoreId:match[1],objectCount:0,bytes:0,oldestUploadedAt:null,newestUploadedAt:null}
            generations.set(match[1],summary)
          }
          summary.objectCount++
          summary.bytes += size
          updateTimeRange(summary,uploadedAt)
        } else {
          legacyObjects.objectCount++
          legacyObjects.bytes += size
          updateTimeRange(legacyObjects,uploadedAt)
        }
      }

      const tableNames = (tableResult.results || []).map(row=>String(row.name))
      const stageTables = new Map<string,string[]>()
      for (const name of tableNames) {
        const match = name.match(/^__mb_restore_stage_([a-f0-9]{32})_[A-Za-z_][A-Za-z0-9_]{0,62}$/)
        if (!match) continue
        const names = stageTables.get(match[1]) || []
        names.push(name.slice(('__mb_restore_stage_'+match[1]+'_').length))
        stageTables.set(match[1],names)
      }
      const previousTableCount = tableNames.filter(name=>/^__mb_restore_previous_[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)).length
      const previousTablesReady = baseTables.length > 0 && baseTables.every(table=>
        tableNames.includes(restorePreviousTableName(table.name))
      )

      const cleanup = new Map<string,{restoreId:string;status:string;startedAt:string|null;completedAt:string|null}>()
      const pendingMultipart = new Map<string,number>()
      for (const row of markerResult.results || []) {
        if (row.state_key.startsWith(RESTORE_CLEANUP_PREFIX)) {
          const restoreId = row.state_key.slice(RESTORE_CLEANUP_PREFIX.length)
          if (!isRestoreId(restoreId)) continue
          try {
            const marker = JSON.parse(row.value_json) as {status?:unknown;startedAt?:unknown;completedAt?:unknown}
            cleanup.set(restoreId,{
              restoreId,
              status:typeof marker.status === 'string' ? marker.status : 'unknown',
              startedAt:typeof marker.startedAt === 'string' ? marker.startedAt : null,
              completedAt:typeof marker.completedAt === 'string' ? marker.completedAt : null
            })
          } catch {
            cleanup.set(restoreId,{restoreId,status:'invalid',startedAt:null,completedAt:null})
          }
        } else if (row.state_key.startsWith(RESTORE_MULTIPART_PREFIX)) {
          const suffix = row.state_key.slice(RESTORE_MULTIPART_PREFIX.length)
          const match = suffix.match(/^([a-f0-9]{32}):/)
          if (!match) continue
          pendingMultipart.set(match[1],(pendingMultipart.get(match[1]) || 0)+1)
        }
      }

      const locationForPrefix = (prefix:string|null) => {
        if (prefix === null) return null
        if (prefix === '') return {kind:'legacy-root' as const}
        const match = prefix.match(/^__mb_generation\/([a-f0-9]{32})\/$/)
        return match ? {kind:'generation' as const,restoreId:match[1]} : {kind:'unknown' as const}
      }
      const gate = await getRestoreWriteGate(env.DB)
      const activeWrites = await countActiveRestoreWriteLeases(env.DB)
      return json({
        generations:Array.from(generations.values()),
        legacyObjects,
        invalidReservedObjects,
        objectsScanned:(objectPage.objects || []).length,
        state:{
          active:locationForPrefix(control.activePrefix),
          rollback:locationForPrefix(control.rollbackPrefix),
          stageTables:Array.from(stageTables.entries()).map(([restoreId,names])=>({restoreId,tableCount:names.length,tableNames:names.sort()})),
          cleanup:Array.from(cleanup.values()),
          pendingMultipart:Array.from(pendingMultipart.entries()).map(([restoreId,count])=>({restoreId,count})),
          maintenance:{locked:gate.locked,lockedAt:gate.lockedAt,activeWrites},
          rollbackSnapshot:{requiredTables:baseTables.length,existingTables:previousTableCount,ready:previousTablesReady}
        },
        truncated:objectPage.truncated,
        cursor:objectPage.truncated ? objectPage.cursor : null
      })
    }

    if (method === 'POST' && action === 'restore-stage-init') {
      const body = await request.json() as {restoreId?:unknown;schemaSignature?:unknown}
      if (!isRestoreId(body.restoreId)) return json({error:'還原工作識別碼不正確。'},400)
      if (!await isStagingGenerationWritable(env,body.restoreId)) {
        return json({error:'這個暫存版本已是正式／回滾版本，或正在清理，不能重新初始化。'},409)
      }
      const schema = await getSchema(env)
      if (body.schemaSignature !== await schemaSignature(schema)) {
        return json({error:'備份與目前網站 D1 Schema 不相容，尚未建立暫存資料。'},409)
      }
      const statements:D1PreparedStatement[] = []
      const tables = schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')
      for (const table of tables) {
        if (!isTableName(table.name)) throw new Error('資料表名稱包含不支援的字元。')
        const stageName = restoreStageTableName(body.restoreId,table.name)
        statements.push(env.DB.prepare('DROP TABLE IF EXISTS '+quoteIdentifier(stageName)))
        statements.push(env.DB.prepare('CREATE TABLE '+quoteIdentifier(stageName)+' AS SELECT * FROM '+quoteIdentifier(table.name)+' WHERE 0'))
      }
      if (statements.length) await env.DB.batch(statements)
      return json({ok:true,restoreId:body.restoreId,tables:tables.map(table=>table.name)})
    }

    if (method === 'PUT' && action === 'restore-stage-database-table') {
      const restoreId = url.searchParams.get('restoreId')
      const tableName = url.searchParams.get('table') || ''
      if (!isRestoreId(restoreId) || !isTableName(tableName) || tableName === 'd1_migrations') {
        return json({error:'D1 暫存分頁參數不正確。'},400)
      }
      if (!await isStagingGenerationWritable(env,restoreId)) {
        return json({error:'這個暫存版本已是正式／回滾版本，或正在清理，不能再寫入。'},409)
      }
      const schema = await getSchema(env)
      if (!schema.some(item=>item.type === 'table' && item.name === tableName)) return json({error:'備份中的資料表不存在於目前 Schema。'},409)
      const stageName = restoreStageTableName(restoreId,tableName)
      if (!await internalTableExists(env,stageName)) return json({error:'尚未初始化這次還原的 D1 暫存資料表。'},409)
      const columns = await getTableColumns(env,tableName)
      const body = await request.json() as {rows?:unknown}
      const rows = validateRows(body.rows,columns,tableName)
      if (tableName === 'app_state' && rows.some(row =>
        row.state_key === RESTORE_CONTROL_KEY ||
        row.state_key === RESTORE_WRITE_GATE_KEY ||
        (typeof row.state_key === 'string' && (
          row.state_key.startsWith(RESTORE_WRITE_LEASE_PREFIX) ||
          row.state_key.startsWith(RESTORE_CLEANUP_PREFIX) ||
          row.state_key.startsWith(RESTORE_MULTIPART_PREFIX)
        ))
      )) {
        return json({error:'備份資料包含保留中的維護控制資料，拒絕寫入暫存表。'},400)
      }
      const quotedColumns = columns.map(quoteIdentifier).join(',')
      const placeholders = columns.map(()=>'?').join(',')
      const insertSql = 'INSERT INTO '+quoteIdentifier(stageName)+' ('+quotedColumns+') VALUES ('+placeholders+')'
      const statements = rows.map(row=>env.DB.prepare(insertSql).bind(...columns.map(column=>(row[column] ?? null))))
      if (statements.length) await env.DB.batch(statements)
      return json({ok:true,inserted:statements.length})
    }

    if ((method === 'PUT' || method === 'HEAD') && action === 'restore-stage-object') {
      const restoreId = url.searchParams.get('restoreId')
      const key = url.searchParams.get('key')
      if (!isRestoreId(restoreId) || !isObjectKey(key)) return json({error:'R2 暫存物件參數不正確。'},400)
      if (method === 'PUT' && !await isStagingGenerationWritable(env,restoreId)) {
        return json({error:'這個暫存版本已是正式／回滾版本，或正在清理，不能再上傳。'},409)
      }
      const physicalKey = stagingStoragePrefix(restoreId) + key
      if (physicalKey.length > 1024) return json({error:'加上暫存前綴後的 R2 Object Key 超過限制。'},400)
      if (method === 'HEAD') {
        const object = await env.DATA.head(physicalKey)
        if (!object) return json({error:'暫存 R2 物件不存在：'+key},404)
        return new Response(null,{status:200,headers:{'Content-Length':String(object.size),'ETag':object.httpEtag,'Cache-Control':'no-store'}})
      }
      const declaredSize = Number(request.headers.get('Content-Length') || 0)
      if (declaredSize > 32*1024*1024) return json({error:'此物件請改用分塊還原。'},413)
      const {httpMetadata,customMetadata} = parseMetadata(request.headers.get('X-Backup-Metadata'))
      const bytes = await request.arrayBuffer()
      if (bytes.byteLength > 32*1024*1024) return json({error:'單次還原物件超過 32 MB。'},413)
      const saved = await env.DATA.put(physicalKey,bytes,{
        httpMetadata:httpMetadata as R2HTTPMetadata,
        customMetadata
      })
      return json({ok:true,key, size:saved.size})
    }

    if (method === 'POST' && action === 'restore-stage-multipart-start') {
      const body = await request.json() as {restoreId?:unknown;key?:unknown;metadata?:string}
      if (!isRestoreId(body.restoreId) || !isObjectKey(body.key)) return json({error:'R2 Multipart 暫存參數不正確。'},400)
      if (!await isStagingGenerationWritable(env,body.restoreId)) {
        return json({error:'這個暫存版本已是正式／回滾版本，或正在清理，不能再建立分塊上傳。'},409)
      }
      const physicalKey = stagingStoragePrefix(body.restoreId) + body.key
      if (physicalKey.length > 1024) return json({error:'加上暫存前綴後的 R2 Object Key 超過限制。'},400)
      const {httpMetadata,customMetadata} = parseMetadata(typeof body.metadata === 'string' ? body.metadata : null)
      const upload = await env.DATA.createMultipartUpload(physicalKey,{
        httpMetadata:httpMetadata as R2HTTPMetadata,
        customMetadata
      })
      const markerKey = RESTORE_MULTIPART_PREFIX+body.restoreId+':'+upload.uploadId
      try {
        await env.DB.prepare('INSERT INTO app_state(state_key,value_json,updated_at) VALUES(?,?,?)')
          .bind(markerKey,JSON.stringify({key:body.key,uploadId:upload.uploadId,createdAt:Date.now()}),Date.now()).run()
      } catch (error) {
        await upload.abort().catch(()=>undefined)
        throw error
      }
      return json({ok:true,key:body.key,uploadId:upload.uploadId})
    }

    if (method === 'PUT' && action === 'restore-stage-multipart-part') {
      const restoreId = url.searchParams.get('restoreId')
      const key = url.searchParams.get('key')
      const uploadId = url.searchParams.get('uploadId') || ''
      const partNumber = Number(url.searchParams.get('partNumber') || 0)
      if (!isRestoreId(restoreId) || !isObjectKey(key) || !uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
        return json({error:'Multipart 分塊參數不正確。'},400)
      }
      if (!await isStagingGenerationWritable(env,restoreId)) {
        return json({error:'這個暫存版本已是正式／回滾版本，或正在清理，不能再上傳分塊。'},409)
      }
      const declaredSize = Number(request.headers.get('Content-Length') || 0)
      if (declaredSize > 9*1024*1024) return json({error:'單一分塊不能超過 9 MB。'},413)
      const bytes = await request.arrayBuffer()
      if (!bytes.byteLength || bytes.byteLength > 9*1024*1024) return json({error:'分塊內容為空或超過 9 MB。'},400)
      const upload = env.DATA.resumeMultipartUpload(stagingStoragePrefix(restoreId)+key,uploadId)
      const part = await upload.uploadPart(partNumber,bytes)
      return json({ok:true,part:{partNumber:part.partNumber,etag:part.etag}})
    }

    if (method === 'POST' && action === 'restore-stage-multipart-complete') {
      const body = await request.json() as {restoreId?:unknown;key?:unknown;uploadId?:unknown;parts?:unknown}
      if (!isRestoreId(body.restoreId) || !isObjectKey(body.key) || typeof body.uploadId !== 'string' || !body.uploadId ||
          !Array.isArray(body.parts) || body.parts.length < 1 || body.parts.length > 10000) {
        return json({error:'Multipart 完成參數不正確。'},400)
      }
      if (!await isStagingGenerationWritable(env,body.restoreId)) {
        return json({error:'這個暫存版本已是正式／回滾版本，或正在清理，不能完成分塊上傳。'},409)
      }
      const parts = body.parts.map((part:any)=>({partNumber:Number(part?.partNumber),etag:String(part?.etag || '')}))
      if (parts.some(part=>!Number.isInteger(part.partNumber) || part.partNumber < 1 || part.partNumber > 10000 || !part.etag)) {
        return json({error:'Multipart Part ETag 不正確。'},400)
      }
      const upload = env.DATA.resumeMultipartUpload(stagingStoragePrefix(body.restoreId)+body.key,body.uploadId)
      const object = await upload.complete(parts)
      await env.DB.prepare('DELETE FROM app_state WHERE state_key=?')
        .bind(RESTORE_MULTIPART_PREFIX+body.restoreId+':'+body.uploadId).run()
      return json({ok:true,key:body.key,size:object.size})
    }

    if (method === 'POST' && action === 'restore-stage-multipart-abort') {
      const body = await request.json() as {restoreId?:unknown;key?:unknown;uploadId?:unknown}
      if (!isRestoreId(body.restoreId) || !isObjectKey(body.key) || typeof body.uploadId !== 'string' || !body.uploadId) {
        return json({error:'Multipart 取消參數不正確。'},400)
      }
      if (!await isStagingGenerationWritable(env,body.restoreId)) {
        return json({error:'這個暫存版本已是正式／回滾版本，或正在清理，不能終止分塊上傳。'},409)
      }
      await env.DATA.resumeMultipartUpload(stagingStoragePrefix(body.restoreId)+body.key,body.uploadId).abort()
      await env.DB.prepare('DELETE FROM app_state WHERE state_key=?')
        .bind(RESTORE_MULTIPART_PREFIX+body.restoreId+':'+body.uploadId).run()
      return json({ok:true})
    }

    if (method === 'GET' && action === 'restore-stage-status') {
      const restoreId = url.searchParams.get('restoreId')
      if (!isRestoreId(restoreId)) return json({error:'還原工作識別碼不正確。'},400)
      const schema = await getSchema(env)
      const tables = []
      for (const table of schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')) {
        const stageName = restoreStageTableName(restoreId,table.name)
        if (!await internalTableExists(env,stageName)) return json({error:'D1 暫存資料表缺失：'+table.name},409)
        const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM '+quoteIdentifier(stageName)).first<{count:number}>()
        tables.push({name:table.name,count:Number(count?.count)||0,columns:await getTableColumns(env,table.name)})
      }
      return json({tables})
    }

    if (method === 'POST' && action === 'restore-stage-commit') {
      const body = await request.json() as {
        restoreId?:unknown
        schemaSignature?:unknown
        tables?:Array<{name?:unknown;columns?:unknown;rowCount?:unknown}>
      }
      if (!isRestoreId(body.restoreId) || !Array.isArray(body.tables)) return json({error:'D1 暫存提交參數不正確。'},400)
      const schema = await getSchema(env)
      const signature = await schemaSignature(schema)
      if (body.schemaSignature !== signature) return json({error:'目前 D1 Schema 已變更，停止切換。'},409)
      const newPrefix = stagingStoragePrefix(body.restoreId)
      const initialControl = await getRestoreControl(env.DB)
      if (initialControl.activePrefix === newPrefix && initialControl.restoreId === body.restoreId) {
        return json({ok:true,alreadyCommitted:true,rollbackAvailable:true})
      }
      const tables = schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')
      const supplied = new Map<string,{columns:string[];rowCount:number}>()
      for (const raw of body.tables) {
        if (!isTableName(raw.name) || !Array.isArray(raw.columns) || !raw.columns.every(column=>typeof column==='string') ||
            !Number.isSafeInteger(raw.rowCount) || Number(raw.rowCount)<0 || supplied.has(raw.name)) {
          return json({error:'備份資料表摘要不正確。'},400)
        }
        supplied.set(raw.name,{columns:raw.columns as string[],rowCount:Number(raw.rowCount)})
      }
      if (supplied.size !== tables.length) return json({error:'備份資料表數量與目前 Schema 不符。'},409)

      const validatedTables:Array<{name:string;columns:string[];stageName:string;previousName:string}> = []
      for (const table of tables) {
        const expected = supplied.get(table.name)
        const columns = await getTableColumns(env,table.name)
        if (!expected || expected.columns.join('|') !== columns.join('|')) {
          return json({error:'備份資料表欄位與目前 Schema 不符：'+table.name},409)
        }
        const stageName = restoreStageTableName(body.restoreId,table.name)
        if (!await internalTableExists(env,stageName)) return json({error:'D1 暫存資料表缺失：'+table.name},409)
        const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM '+quoteIdentifier(stageName)).first<{count:number}>()
        if ((Number(count?.count)||0) !== expected.rowCount) return json({error:'D1 暫存資料列數不符：'+table.name},409)
        validatedTables.push({
          name:table.name,
          columns,
          stageName,
          previousName:restorePreviousTableName(table.name)
        })
      }

      // Close the application write gate atomically, then wait for every
      // previously admitted mutation to finish before the D1/R2 cutover.
      if (!await acquireRestoreWriteLock(env.DB,body.restoreId)) {
        return json({error:'另一項還原／回滾操作正在進行，請稍後重試。',code:'RESTORE_IN_PROGRESS'},423)
      }
      try {
        const activeWrites = await waitForApplicationWritesToDrain(env)
        if (activeWrites > 0) {
          return json({
            error:'仍有寫入請求尚未完成，為避免資料競態已取消這次切換。請稍後重新執行還原。',
            code:'WRITE_DRAIN_TIMEOUT',
            activeWrites
          },409)
        }

        const lockedSchema = await getSchema(env)
        if (await schemaSignature(lockedSchema) !== signature) {
          return json({error:'等待寫入排空期間 D1 Schema 已變更，停止切換。'},409)
        }
        const control = await getRestoreControl(env.DB)
        if (control.activePrefix === newPrefix && control.restoreId === body.restoreId) {
          return json({ok:true,alreadyCommitted:true,rollbackAvailable:true})
        }
        if (control.rollbackPrefix === newPrefix) {
          return json({error:'這個版本仍被保留作為回滾版本，不能重新覆蓋。'},409)
        }
        const pendingMultipartPrefix = RESTORE_MULTIPART_PREFIX+body.restoreId+':'
        const pendingMultipart = await env.DB.prepare(
          'SELECT COUNT(*) AS count FROM app_state WHERE substr(state_key,1,?)=?'
        ).bind(pendingMultipartPrefix.length,pendingMultipartPrefix).first<{count:number}>()
        if (Number(pendingMultipart?.count)||0) {
          return json({error:'此還原版本仍有未完成的 R2 Multipart 上傳，請先完成或取消分塊上傳。',code:'MULTIPART_UPLOAD_PENDING'},409)
        }
        const cleanupMarker = await env.DB.prepare('SELECT value_json FROM app_state WHERE state_key=?')
          .bind(RESTORE_CLEANUP_PREFIX+body.restoreId).first<{value_json:string}>()
        if (cleanupMarker) {
          return json({error:'此還原版本已進入清理流程，不能再切換為正式版本。'},409)
        }

        const statements:D1PreparedStatement[] = []
        for (const table of validatedTables) {
          statements.push(env.DB.prepare('DROP TABLE IF EXISTS '+quoteIdentifier(table.previousName)))
          if (table.name === 'app_state') {
            statements.push(env.DB.prepare(
              'CREATE TABLE '+quoteIdentifier(table.previousName)+' AS SELECT * FROM app_state WHERE '+appStateExportFilter()
            ).bind(RESTORE_CONTROL_KEY,RESTORE_WRITE_GATE_KEY,RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX,RESTORE_MULTIPART_PREFIX.length,RESTORE_MULTIPART_PREFIX))
            statements.push(env.DB.prepare(
              'DELETE FROM app_state WHERE '+appStateExportFilter()
            ).bind(RESTORE_CONTROL_KEY,RESTORE_WRITE_GATE_KEY,RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX,RESTORE_MULTIPART_PREFIX.length,RESTORE_MULTIPART_PREFIX))
          } else {
            statements.push(env.DB.prepare('CREATE TABLE '+quoteIdentifier(table.previousName)+' AS SELECT * FROM '+quoteIdentifier(table.name)))
            statements.push(env.DB.prepare('DELETE FROM '+quoteIdentifier(table.name)))
          }
          statements.push(env.DB.prepare(
            'INSERT INTO '+quoteIdentifier(table.name)+' ('+table.columns.map(quoteIdentifier).join(',')+') SELECT '+table.columns.map(quoteIdentifier).join(',')+' FROM '+quoteIdentifier(table.stageName)
          ))
        }
        const nextControl = {
          activePrefix:newPrefix,
          // A null active prefix means the current R2 data lives at the bucket root.
          // Persist an explicit empty prefix so restore-finalize can safely clean that
          // legacy root after the replacement generation passes all integrity checks.
          rollbackPrefix:control.activePrefix ?? '',
          restoreId:body.restoreId,
          committedAt:new Date().toISOString()
        }
        statements.push(env.DB.prepare(
          'INSERT INTO app_state(state_key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(state_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at'
        ).bind(RESTORE_CONTROL_KEY,JSON.stringify(nextControl),Date.now()))
        await env.DB.batch(statements)
        return json({ok:true,alreadyCommitted:false,rollbackAvailable:true,activeGeneration:true})
      } finally {
        try { await releaseRestoreWriteLock(env.DB,body.restoreId) }
        catch (error) { console.error('[慢半拍完整備份] Failed to release restore write lock:',error) }
      }
    }

    if (method === 'POST' && action === 'restore-rollback') {
      const rollbackOwner = 'rollback:'+crypto.randomUUID().replace(/-/g,'')
      if (!await acquireRestoreWriteLock(env.DB,rollbackOwner)) {
        return json({error:'另一項還原／回滾操作正在進行，請稍後重試。',code:'RESTORE_IN_PROGRESS'},423)
      }
      try {
        const activeWrites = await waitForApplicationWritesToDrain(env)
        if (activeWrites > 0) {
          return json({
            error:'仍有寫入請求尚未完成，為避免資料競態已取消回滾。請稍後重試。',
            code:'WRITE_DRAIN_TIMEOUT',
            activeWrites
          },409)
        }
        const control = await getRestoreControl(env.DB)
        if (control.rollbackPrefix === null) return json({error:'目前沒有可用的上一版本回滾資料。'},409)
        const schema = await getSchema(env)
        const tables = schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')
        const statements:D1PreparedStatement[] = []
        for (const table of tables) {
          const previousName = restorePreviousTableName(table.name)
          if (!await internalTableExists(env,previousName)) return json({error:'上一版本 D1 快照缺失：'+table.name},409)
          const columns = await getTableColumns(env,table.name)
          if (table.name === 'app_state') {
            statements.push(env.DB.prepare(
              'DELETE FROM app_state WHERE '+appStateExportFilter()
            ).bind(RESTORE_CONTROL_KEY,RESTORE_WRITE_GATE_KEY,RESTORE_WRITE_LEASE_PREFIX.length,RESTORE_WRITE_LEASE_PREFIX,RESTORE_CLEANUP_PREFIX.length,RESTORE_CLEANUP_PREFIX,RESTORE_MULTIPART_PREFIX.length,RESTORE_MULTIPART_PREFIX))
          } else {
            statements.push(env.DB.prepare('DELETE FROM '+quoteIdentifier(table.name)))
          }
          statements.push(env.DB.prepare(
            'INSERT INTO '+quoteIdentifier(table.name)+' ('+columns.map(quoteIdentifier).join(',')+') SELECT '+columns.map(quoteIdentifier).join(',')+' FROM '+quoteIdentifier(previousName)
          ))
          statements.push(env.DB.prepare('DROP TABLE IF EXISTS '+quoteIdentifier(previousName)))
        }
        const nextControl = {
          activePrefix:control.rollbackPrefix,
          rollbackPrefix:null,
          restoreId:null,
          rolledBackAt:new Date().toISOString()
        }
        statements.push(env.DB.prepare(
          'INSERT INTO app_state(state_key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(state_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at'
        ).bind(RESTORE_CONTROL_KEY,JSON.stringify(nextControl),Date.now()))
        await env.DB.batch(statements)
        return json({ok:true,rolledBack:true})
      } finally {
        try { await releaseRestoreWriteLock(env.DB,rollbackOwner) }
        catch (error) { console.error('[慢半拍完整備份] Failed to release rollback write lock:',error) }
      }
    }

    if (method === 'POST' && action === 'restore-finalize') {
      const body = await request.json() as {
        restoreId?:unknown
        schemaSignature?:unknown
        tables?:Array<{name?:unknown;columns?:unknown;rowCount?:unknown}>
        objects?:Array<{key?:unknown;size?:unknown}>
      }
      if (!isRestoreId(body.restoreId)) return json({error:'還原工作識別碼不正確。'},400)
      const restoreId = body.restoreId
      const markerKey = RESTORE_CLEANUP_PREFIX+restoreId
      const owner = 'finalize:'+restoreId
      if (!await acquireRestoreWriteLock(env.DB,owner)) {
        return json({error:'另一項還原／清理操作正在進行，請稍後重試。',code:'RESTORE_IN_PROGRESS'},423)
      }
      try {
        const activeWrites = await waitForApplicationWritesToDrain(env)
        if (activeWrites > 0) {
          return json({error:'仍有寫入請求尚未完成，為避免資料競態已取消舊資料清理。',code:'WRITE_DRAIN_TIMEOUT',activeWrites},409)
        }
        const markerRow = await env.DB.prepare('SELECT value_json FROM app_state WHERE state_key=?')
          .bind(markerKey).first<{value_json:string}>()
        let targetPrefix:string | null = null
        if (!markerRow) {
          if (!Array.isArray(body.tables) || !Array.isArray(body.objects) || typeof body.schemaSignature !== 'string') {
            return json({error:'首次完成還原時必須提供 D1 與 R2 完整性摘要。'},400)
          }
          const control = await getRestoreControl(env.DB)
          const newPrefix = stagingStoragePrefix(restoreId)
          if (control.activePrefix !== newPrefix || control.restoreId !== restoreId || control.rollbackPrefix === null) {
            return json({error:'目前正式版本與這次還原不符，拒絕清理舊資料。'},409)
          }
          const schema = await getSchema(env)
          if (body.schemaSignature !== await schemaSignature(schema)) {
            return json({error:'正式 D1 Schema 與還原前驗證結果不同，拒絕清理舊資料。'},409)
          }
          const tables = schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')
          const suppliedTables = new Map<string,{columns:string[];rowCount:number}>()
          for (const raw of body.tables) {
            if (!isTableName(raw.name) || !Array.isArray(raw.columns) ||
                !raw.columns.every(column=>typeof column==='string') ||
                !Number.isSafeInteger(raw.rowCount) || Number(raw.rowCount)<0 ||
                suppliedTables.has(raw.name)) return json({error:'D1 完整性摘要格式不正確。'},400)
            suppliedTables.set(raw.name,{columns:raw.columns as string[],rowCount:Number(raw.rowCount)})
          }
          if (suppliedTables.size !== tables.length) return json({error:'D1 完整性摘要資料表數量不符。'},409)
          for (const table of tables) {
            const expected = suppliedTables.get(table.name)
            const columns = await getTableColumns(env,table.name)
            if (!expected || expected.columns.join('|') !== columns.join('|')) {
              return json({error:'正式 D1 欄位驗證失敗：'+table.name+'。'},409)
            }
            let statement = env.DB.prepare('SELECT COUNT(*) AS count FROM '+quoteIdentifier(table.name))
            if (table.name === 'app_state') {
              statement = bindAppStateExportFilter(env.DB.prepare(
                'SELECT COUNT(*) AS count FROM app_state WHERE '+appStateExportFilter()
              ))
            }
            const count = await statement.first<{count:number}>()
            if ((Number(count?.count)||0) !== expected.rowCount) {
              return json({error:'正式 D1 資料列數驗證失敗：'+table.name+'。'},409)
            }
          }
          if (body.objects.length > 100000) return json({error:'備份 R2 物件數量超過單次完整性驗證上限。'},413)
          const expectedObjects = new Map<string,number>()
          for (const raw of body.objects) {
            if (!isObjectKey(raw.key) || !Number.isSafeInteger(raw.size) || Number(raw.size)<0 || expectedObjects.has(raw.key)) {
              return json({error:'R2 完整性摘要格式不正確。'},400)
            }
            expectedObjects.set(raw.key,Number(raw.size))
          }
          const actualObjects = new Map<string,number>()
          let cursor:string | undefined
          let pageCount = 0
          do {
            const page = await env.DATA.list({prefix:newPrefix,limit:1000,...(cursor ? {cursor}:{})})
            for (const object of page.objects || []) {
              const key = object.key.slice(newPrefix.length)
              if (actualObjects.has(key)) return json({error:'正式 R2 出現重複物件索引：'+key+'。'},409)
              actualObjects.set(key,object.size)
            }
            if (!page.truncated) break
            if (!page.cursor || page.cursor === cursor || ++pageCount > 1000) {
              return json({error:'正式 R2 完整性盤點分頁失敗，拒絕清理舊資料。'},409)
            }
            cursor = page.cursor
          } while (true)
          if (actualObjects.size !== expectedObjects.size) {
            return json({error:'正式 R2 物件數量與備份不符，拒絕清理舊資料。'},409)
          }
          for (const [key,size] of expectedObjects) {
            if (actualObjects.get(key) !== size) return json({error:'正式 R2 物件缺失或大小不符：'+key+'。'},409)
          }
          targetPrefix = control.rollbackPrefix
          if (targetPrefix !== '' && !/^__mb_generation\/[a-f0-9]{32}\/$/.test(targetPrefix)) {
            return json({error:'上一版本儲存前綴格式不正確，拒絕清理。'},409)
          }
          if (targetPrefix === control.activePrefix) return json({error:'舊版本指標與正式版本相同，拒絕清理。'},409)

          const statements:D1PreparedStatement[] = []
          for (const table of tables) {
            statements.push(env.DB.prepare('DROP TABLE IF EXISTS '+quoteIdentifier(restorePreviousTableName(table.name))))
            statements.push(env.DB.prepare('DROP TABLE IF EXISTS '+quoteIdentifier(restoreStageTableName(restoreId,table.name))))
          }
          const nextControl = {activePrefix:newPrefix,rollbackPrefix:null,restoreId,committedAt:control.committedAt || new Date().toISOString()}
          statements.push(env.DB.prepare(
            'INSERT INTO app_state(state_key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(state_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at'
          ).bind(RESTORE_CONTROL_KEY,JSON.stringify(nextControl),Date.now()))
          statements.push(env.DB.prepare(
            'INSERT INTO app_state(state_key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(state_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at'
          ).bind(markerKey,JSON.stringify({status:'finalizing',targetPrefix,startedAt:new Date().toISOString()}),Date.now()))
          await env.DB.batch(statements)
        } else {
          try {
            const marker = JSON.parse(markerRow.value_json) as {status?:unknown;targetPrefix?:unknown}
            if (marker.status === 'complete') return json({ok:true,deleted:0,truncated:false,alreadyFinalized:true})
            if (marker.status !== 'finalizing' ||
                !(marker.targetPrefix === null || marker.targetPrefix === '' ||
                  (typeof marker.targetPrefix === 'string' && /^__mb_generation\/[a-f0-9]{32}\/$/.test(marker.targetPrefix)))) {
              return json({error:'舊資料清理標記格式不正確，已拒絕執行。'},500)
            }
            targetPrefix = marker.targetPrefix as string | null
          } catch {
            return json({error:'舊資料清理標記格式不正確，已拒絕執行。'},500)
          }
        }
        if (targetPrefix !== null) {
          const control = await getRestoreControl(env.DB)
          if (control.activePrefix === targetPrefix || control.rollbackPrefix === targetPrefix) {
            return json({error:'待清理的舊版本目前仍被正式或回滾指標引用，拒絕刪除。'},409)
          }
        }
        const cursor = url.searchParams.get('cursor') || undefined
        const result = targetPrefix === null
          ? {objects:[],truncated:false,cursor:undefined}
          : targetPrefix
            ? await env.DATA.list({prefix:targetPrefix,limit:500,...(cursor ? {cursor}:{})})
            : await env.DATA.list({limit:500,...(cursor ? {cursor}:{})})
        const keys = (result.objects || [])
          .filter(object=>targetPrefix !== '' || !isInternalObjectKey(object.key))
          .map(object=>object.key)
        if (keys.length) await env.DATA.delete(keys)
        if (!result.truncated) {
          await env.DB.prepare('UPDATE app_state SET value_json=?,updated_at=? WHERE state_key=?')
            .bind(JSON.stringify({status:'complete',targetPrefix,completedAt:new Date().toISOString()}),Date.now(),markerKey).run()
        }
        return json({ok:true,deleted:keys.length,truncated:result.truncated,cursor:result.truncated ? result.cursor : null})
      } finally {
        try { await releaseRestoreWriteLock(env.DB,owner) }
        catch (error) { console.error('[慢半拍完整備份] Failed to release finalization lock:',error) }
      }
    }

    if (method === 'DELETE' && action === 'restore-stage-cleanup') {
      const restoreId = url.searchParams.get('restoreId')
      if (!isRestoreId(restoreId)) return json({error:'還原工作識別碼不正確。'},400)
      const prefix = stagingStoragePrefix(restoreId)
      const cleanupOwner = 'cleanup:'+restoreId
      if (!await acquireRestoreWriteLock(env.DB,cleanupOwner)) {
        return json({error:'另一項還原／回滾／清理操作正在進行，請稍後重試。',code:'RESTORE_IN_PROGRESS'},423)
      }
      try {
        const activeWrites = await waitForApplicationWritesToDrain(env)
        if (activeWrites > 0) {
          return json({error:'仍有寫入請求尚未完成，為避免資料競態已取消清理。請稍後重試。',code:'WRITE_DRAIN_TIMEOUT',activeWrites},409)
        }

        const control = await getRestoreControl(env.DB)
        if (control.activePrefix === prefix || control.rollbackPrefix === prefix) {
          return json({error:'這個儲存版本仍是正式使用版本或保留中的回滾版本，不能清理。'},409)
        }
        const markerKey = RESTORE_CLEANUP_PREFIX+restoreId
        const existingMarker = await env.DB.prepare('SELECT value_json FROM app_state WHERE state_key=?')
          .bind(markerKey).first<{value_json:string}>()
        if (existingMarker) {
          try {
            const marker = JSON.parse(existingMarker.value_json) as {status?:string}
            if (marker.status === 'complete') return json({ok:true,deleted:0,truncated:false,alreadyCleaned:true})
          } catch {
            return json({error:'暫存清理標記格式不正確，已拒絕執行。'},500)
          }
        } else {
          await env.DB.prepare('INSERT INTO app_state(state_key,value_json,updated_at) VALUES(?,?,?)')
            .bind(markerKey,JSON.stringify({status:'cleaning',startedAt:new Date().toISOString()}),Date.now()).run()
        }

        // Abort unfinished multipart uploads recorded for this generation. The
        // cleanup marker prevents a concurrent commit from activating this prefix.
        const pendingMultipartPrefix = RESTORE_MULTIPART_PREFIX+restoreId+':'
        const pendingUploads = await env.DB.prepare(
          'SELECT state_key,value_json FROM app_state WHERE substr(state_key,1,?)=?'
        ).bind(pendingMultipartPrefix.length,pendingMultipartPrefix).all<{state_key:string;value_json:string}>()
        for (const uploadRow of pendingUploads.results || []) {
          try {
            const uploadMeta = JSON.parse(uploadRow.value_json) as {key?:unknown;uploadId?:unknown}
            if (isObjectKey(uploadMeta.key) && typeof uploadMeta.uploadId === 'string' && uploadMeta.uploadId) {
              await env.DATA.resumeMultipartUpload(prefix+uploadMeta.key,uploadMeta.uploadId).abort()
            }
          } catch (error) {
            console.warn('[慢半拍完整備份] Could not abort a pending multipart upload during cleanup:',error)
          }
          await env.DB.prepare('DELETE FROM app_state WHERE state_key=?').bind(uploadRow.state_key).run()
        }

        const cursor = url.searchParams.get('cursor') || undefined
        const result = await env.DATA.list({prefix,limit:500,...(cursor?{cursor}:{})})
        const keys = (result.objects||[]).map(item=>item.key)
        if (keys.length) await env.DATA.delete(keys)
        if (!result.truncated) {
          const schema = await getSchema(env)
          const statements:D1PreparedStatement[] = []
          for (const table of schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')) {
            statements.push(env.DB.prepare('DROP TABLE IF EXISTS '+quoteIdentifier(restoreStageTableName(restoreId,table.name))))
          }
          if (statements.length) await env.DB.batch(statements)
          await env.DB.prepare('UPDATE app_state SET value_json=?,updated_at=? WHERE state_key=?')
            .bind(JSON.stringify({status:'complete',completedAt:new Date().toISOString()}),Date.now(),markerKey).run()
        }
        return json({ok:true,deleted:keys.length,truncated:result.truncated,cursor:result.truncated?result.cursor:null})
      } finally {
        try { await releaseRestoreWriteLock(env.DB,cleanupOwner) }
        catch (error) { console.error('[慢半拍完整備份] Failed to release cleanup write lock:',error) }
      }
    }

    return json({error:'找不到完整備份 API 路由。'},404)
  } catch (error) {
    console.error('[慢半拍完整備份]',action,error)
    return json({error:error instanceof Error ? error.message : '完整備份服務發生錯誤。'},500)
  }
}
