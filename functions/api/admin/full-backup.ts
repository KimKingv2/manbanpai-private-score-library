import { getSession, type CloudEnv } from '../../_lib/auth'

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
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\u0000')

async function getSchema(env:Env):Promise<SchemaRow[]> {
  const result = await env.DB.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND name NOT LIKE 'sqlite_%' AND name <> '_cf_KV' ORDER BY type,name"
  ).all<SchemaRow>()
  return (result.results || []).map(row => ({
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
function r2ObjectMetadata(object:R2Object):Record<string,unknown> {
  const http = object.httpMetadata || {}
  return {
    key:object.key,size:object.size,etag:object.etag,uploaded:object.uploaded?.toISOString?.() || null,
    httpMetadata:{
      contentType:http.contentType,contentLanguage:http.contentLanguage,contentDisposition:http.contentDisposition,
      contentEncoding:http.contentEncoding,cacheControl:http.cacheControl,
      cacheExpiry:http.cacheExpiry?.toISOString?.() || undefined
    },
    customMetadata:object.customMetadata || {}
  }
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
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table.name)) throw new Error('資料表名稱包含不支援的字元。')
        const quoted = quoteIdentifier(table.name)
        const columnResult = await env.DB.prepare('PRAGMA table_info('+quoted+')').all<{name:string}>()
        const columns = (columnResult.results || []).map(column=>String(column.name))
        const countResult = await env.DB.prepare('SELECT COUNT(*) AS count FROM '+quoted).first<{count:number}>()
        const rowCount = Number(countResult?.count) || 0
        tables.push({name:table.name,columns,rowCount,pageCount:Math.ceil(rowCount/10)})
      }
      return json({schemaSignature:await schemaSignature(schema),schema,tables,pageSize:10})
    }

    if (method === 'GET' && action === 'database-table') {
      const tableName = url.searchParams.get('table') || ''
      const offset = Number(url.searchParams.get('offset') || 0)
      const limit = Number(url.searchParams.get('limit') || 10)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName) ||
          !Number.isSafeInteger(offset) || offset < 0 || limit !== 10) {
        return json({error:'D1 分頁讀取參數不正確。'},400)
      }
      if (tableName === 'd1_migrations') return json({error:'不匯出 Wrangler 管理的 Migration 歷史。'},403)
      const schema = await getSchema(env)
      if (!schema.some(item=>item.type === 'table' && item.name === tableName)) return json({error:'找不到備份資料表。'},404)
      const quoted = quoteIdentifier(tableName)
      const result = await env.DB.prepare('SELECT * FROM '+quoted+' ORDER BY rowid LIMIT ? OFFSET ?')
        .bind(limit,offset).all<Record<string,unknown>>()
      return json({rows:result.results || []})
    }

    if (method === 'GET' && action === 'database-counts') {
      const schema = await getSchema(env)
      const tables = []
      for (const table of schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')) {
        const result = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(table.name)}`).first<{count:number}>()
        tables.push({name:table.name,count:Number(result?.count) || 0})
      }
      return json({tables})
    }

    if (method === 'GET' && action === 'objects') {
      const cursor = url.searchParams.get('cursor') || undefined
      const result = await env.DATA.list({
        limit:500,
        ...(cursor ? {cursor}:{}),
        include:['httpMetadata','customMetadata']
      })
      return json({
        objects:(result.objects || []).map(r2ObjectMetadata),
        truncated:result.truncated,
        cursor:result.truncated ? result.cursor : null
      })
    }

    if ((method === 'GET' || method === 'HEAD') && action === 'object') {
      const key = url.searchParams.get('key')
      if (!isObjectKey(key)) return json({error:'R2 Object Key 不正確。'},400)
      const object = await env.DATA.get(key)
      if (!object) return json({error:'備份所需的 R2 物件不存在：'+key},404)
      const headers = new Headers()
      // Do not forward Content-Encoding here: Fetch could transparently decode it.
      // The archive must contain the exact R2 object bytes; HTTP metadata travels in the manifest.
      headers.set('ETag',object.httpEtag)
      headers.set('Content-Length',String(object.size))
      headers.set('Cache-Control','no-store')
      headers.set('X-Content-Type-Options','nosniff')
      return new Response(method === 'HEAD' ? null : object.body,{status:200,headers})
    }

    if (method === 'PUT' && action === 'restore-object') {
      const key = url.searchParams.get('key')
      if (!isObjectKey(key)) return json({error:'R2 Object Key 不正確。'},400)
      const declaredSize = Number(request.headers.get('Content-Length') || 0)
      if (declaredSize > 32*1024*1024) return json({error:'此物件請改用分塊還原。'},413)
      const {httpMetadata,customMetadata} = parseMetadata(request.headers.get('X-Backup-Metadata'))
      const bytes = await request.arrayBuffer()
      if (bytes.byteLength > 32*1024*1024) return json({error:'單次還原物件超過 32 MB。'},413)
      const saved = await env.DATA.put(key,bytes,{
        httpMetadata: httpMetadata as R2HTTPMetadata,
        customMetadata
      })
      return json({ok:true,key:saved.key,size:saved.size})
    }

    if (method === 'POST' && action === 'restore-multipart-start') {
      const body = await request.json() as {key?:unknown;metadata?:string}
      if (!isObjectKey(body.key)) return json({error:'R2 Object Key 不正確。'},400)
      const {httpMetadata,customMetadata} = parseMetadata(typeof body.metadata === 'string' ? body.metadata : null)
      const upload = await env.DATA.createMultipartUpload(body.key,{
        httpMetadata: httpMetadata as R2HTTPMetadata,
        customMetadata
      })
      return json({ok:true,key:upload.key,uploadId:upload.uploadId})
    }

    if (method === 'PUT' && action === 'restore-multipart-part') {
      const key = url.searchParams.get('key')
      const uploadId = url.searchParams.get('uploadId') || ''
      const partNumber = Number(url.searchParams.get('partNumber') || 0)
      if (!isObjectKey(key) || !uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
        return json({error:'Multipart 分塊參數不正確。'},400)
      }
      const declaredSize = Number(request.headers.get('Content-Length') || 0)
      if (declaredSize > 9*1024*1024) return json({error:'單一分塊不能超過 9 MB。'},413)
      const bytes = await request.arrayBuffer()
      if (!bytes.byteLength || bytes.byteLength > 9*1024*1024) return json({error:'分塊內容為空或超過 9 MB。'},400)
      const upload = env.DATA.resumeMultipartUpload(key,uploadId)
      const part = await upload.uploadPart(partNumber,bytes)
      return json({ok:true,part:{partNumber:part.partNumber,etag:part.etag}})
    }

    if (method === 'POST' && action === 'restore-multipart-complete') {
      const body = await request.json() as {key?:unknown;uploadId?:unknown;parts?:unknown}
      if (!isObjectKey(body.key) || typeof body.uploadId !== 'string' || !body.uploadId ||
          !Array.isArray(body.parts) || body.parts.length < 1 || body.parts.length > 10000) {
        return json({error:'Multipart 完成參數不正確。'},400)
      }
      const parts = body.parts.map((part:any)=>({
        partNumber:Number(part?.partNumber),etag:String(part?.etag || '')
      }))
      if (parts.some(part=>!Number.isInteger(part.partNumber) || part.partNumber < 1 || part.partNumber > 10000 || !part.etag)) {
        return json({error:'Multipart Part ETag 不正確。'},400)
      }
      const upload = env.DATA.resumeMultipartUpload(body.key,body.uploadId)
      const object = await upload.complete(parts)
      return json({ok:true,key:object.key,size:object.size})
    }

    if (method === 'POST' && action === 'restore-multipart-abort') {
      const body = await request.json() as {key?:unknown;uploadId?:unknown}
      if (!isObjectKey(body.key) || typeof body.uploadId !== 'string' || !body.uploadId) {
        return json({error:'Multipart 取消參數不正確。'},400)
      }
      await env.DATA.resumeMultipartUpload(body.key,body.uploadId).abort()
      return json({ok:true})
    }

    if (method === 'POST' && action === 'restore-database-reset') {
      const body = await request.json() as {schemaSignature?:unknown}
      const schema = await getSchema(env)
      const currentSignature = await schemaSignature(schema)
      if (body.schemaSignature !== currentSignature) {
        return json({error:'備份與目前網站的 D1 Schema 版本不相容，已停止還原。'},409)
      }
      const tables = schema.filter(item=>item.type === 'table' && item.name !== 'd1_migrations')
      const statements = tables.map(table=>env.DB.prepare(`DELETE FROM ${quoteIdentifier(table.name)}`))
      if (statements.length) await env.DB.batch(statements)
      return json({ok:true,tables:tables.map(table=>table.name)})
    }

    if (method === 'PUT' && action === 'restore-database-table') {
      const tableName = url.searchParams.get('table') || ''
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) return json({error:'資料表名稱不正確。'},400)
      const body = await request.json() as {rows?:unknown}
      if (!Array.isArray(body.rows) || body.rows.length > 50) return json({error:'每次最多還原 50 筆資料列。'},400)
      const schema = await getSchema(env)
      if (tableName === 'd1_migrations' || !schema.some(item=>item.type === 'table' && item.name === tableName)) return json({error:'備份中的資料表不存在於目前可還原的應用 Schema。'},409)
      const columnResult = await env.DB.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all<{name:string}>()
      const columns = (columnResult.results || []).map(column=>String(column.name))
      if (!columns.length) return json({error:'無法讀取資料表欄位。'},500)
      const quotedColumns = columns.map(quoteIdentifier).join(',')
      const placeholders = columns.map(()=>'?').join(',')
      const insertSql = `INSERT INTO ${quoteIdentifier(tableName)} (${quotedColumns}) VALUES (${placeholders})`
      const statements = (body.rows as Array<Record<string,unknown>>).map(row=>{
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('備份資料列格式不正確。')
        const keys = Object.keys(row).sort()
        const expected = [...columns].sort()
        if (keys.length !== expected.length || keys.some((key,index)=>key !== expected[index])) {
          throw new Error(`資料表 ${tableName} 的欄位與目前 Schema 不符。`)
        }
        return env.DB.prepare(insertSql).bind(...columns.map(column=>(row as Record<string,unknown>)[column] ?? null))
      })
      if (statements.length) await env.DB.batch(statements)
      return json({ok:true,inserted:statements.length})
    }

    if (method === 'DELETE' && action === 'delete-objects') {
      const body = await request.json() as {keys?:unknown}
      if (!Array.isArray(body.keys) || body.keys.length > 1000 || body.keys.some(key=>!isObjectKey(key))) {
        return json({error:'R2 刪除清單不正確；每次最多 1000 個 Object。'},400)
      }
      const keys = body.keys as string[]
      if (keys.length) await env.DATA.delete(keys)
      return json({ok:true,deleted:keys.length})
    }

    return json({error:'找不到完整備份 API 路由。'},404)
  } catch (error) {
    console.error('[慢半拍完整備份]',action,error)
    return json({error:error instanceof Error ? error.message : '完整備份服務發生錯誤。'},500)
  }
}
