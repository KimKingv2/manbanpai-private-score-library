export type BackupHttpMetadata = {
  contentType?:string
  contentLanguage?:string
  contentDisposition?:string
  contentEncoding?:string
  cacheControl?:string
  cacheExpiry?:string
}
export type FullBackupObject = {
  key:string
  size:number
  etag:string
  uploaded:string | null
  httpMetadata?:BackupHttpMetadata
  customMetadata?:Record<string,string>
  archiveName:string
}
export type FullBackupTable = {
  name:string
  columns:string[]
  rowCount:number
  pageCount:number
}
export type FullBackupManifest = {
  format:'ManbanpaiFullBackup'
  version:1
  createdAt:string
  schemaSignature:string
  databaseTables:FullBackupTable[]
  databasePageSize:number
  objects:FullBackupObject[]
  totals:{objectCount:number;bytes:number}
}
export type FullBackupDatabase = {
  schemaSignature:string
  schema:Array<{type:string;name:string;tbl_name:string;sql:string|null}>
  tables:FullBackupTable[]
}
type BackupWriter = {write:(chunk:Uint8Array)=>Promise<void>;close:()=>Promise<void>;abort?:(reason?:unknown)=>Promise<void>}

const encoder = new TextEncoder()
export const FULL_BACKUP_D1_PAGE_SIZE = 10

function writeString(target:Uint8Array,offset:number,length:number,value:string) {
  const encoded = encoder.encode(value)
  target.set(encoded.subarray(0,length),offset)
}
function writeOctal(target:Uint8Array,offset:number,length:number,value:number) {
  const text = Math.max(0,Math.floor(value)).toString(8).padStart(length-1,'0') + '\0'
  writeString(target,offset,length,text)
}
function makeTarHeader(name:string,size:number):Uint8Array {
  if (encoder.encode(name).byteLength > 100) throw new Error('備份 TAR 內部項目名稱過長。')
  const header = new Uint8Array(512)
  writeString(header,0,100,name)
  writeOctal(header,100,8,0o600)
  writeOctal(header,108,8,0)
  writeOctal(header,116,8,0)
  writeOctal(header,124,12,size)
  writeOctal(header,136,12,Math.floor(Date.now()/1000))
  header.fill(0x20,148,156)
  header[156] = 0x30
  writeString(header,257,6,'ustar\0')
  writeString(header,263,2,'00')
  const checksum = header.reduce((sum,value)=>sum+value,0)
  const checksumText = checksum.toString(8).padStart(6,'0') + '\0 '
  writeString(header,148,8,checksumText)
  return header
}
async function writeTarEntry(writer:BackupWriter,name:string,body:Uint8Array | ReadableStream<Uint8Array>,size:number) {
  await writer.write(makeTarHeader(name,size))
  if (body instanceof Uint8Array) {
    if (body.byteLength !== size) throw new Error('備份項目 '+name+' 的長度不符。')
    if (body.byteLength) await writer.write(body)
  } else {
    const reader = body.getReader()
    let written = 0
    try {
      while (true) {
        const {done,value} = await reader.read()
        if (done) break
        written += value.byteLength
        if (written > size) throw new Error('備份項目 '+name+' 超過預期大小。')
        await writer.write(value)
      }
    } finally {
      reader.releaseLock()
    }
    if (written !== size) throw new Error('備份項目 '+name+' 長度不完整（'+written+'/'+size+'）。')
  }
  const padding = (512 - (size % 512)) % 512
  if (padding) await writer.write(new Uint8Array(padding))
}
export function databasePageArchiveName(tableIndex:number,pageIndex:number) {
  return 'database/'+String(tableIndex).padStart(4,'0')+'/'+String(pageIndex).padStart(8,'0')+'.json'
}

export async function writeFullBackupTar(
  writer:BackupWriter,
  manifest:FullBackupManifest,
  database:FullBackupDatabase,
  getDatabasePage:(tableName:string,offset:number,limit:number)=>Promise<Array<Record<string,unknown>>>,
  getObject:(key:string)=>Promise<Response>,
  onProgress:(kind:'database'|'objects',completed:number,total:number,label:string)=>void
):Promise<void> {
  try {
    const manifestBytes = encoder.encode(JSON.stringify(manifest))
    const databaseBytes = encoder.encode(JSON.stringify(database))
    await writeTarEntry(writer,'manifest.json',manifestBytes,manifestBytes.byteLength)
    await writeTarEntry(writer,'database-schema.json',databaseBytes,databaseBytes.byteLength)

    const totalPages = database.tables.reduce((sum,table)=>sum+table.pageCount,0)
    let completedPages = 0
    for (let tableIndex=0;tableIndex<database.tables.length;tableIndex++) {
      const table = database.tables[tableIndex]
      for (let pageIndex=0;pageIndex<table.pageCount;pageIndex++) {
        const offset = pageIndex * manifest.databasePageSize
        const rows = await getDatabasePage(table.name,offset,manifest.databasePageSize)
        const expectedRows = Math.min(manifest.databasePageSize,table.rowCount-offset)
        if (rows.length !== expectedRows) {
          throw new Error('D1 資料表 '+table.name+' 在備份期間發生變動，請重新備份。')
        }
        const bytes = encoder.encode(JSON.stringify(rows))
        await writeTarEntry(writer,databasePageArchiveName(tableIndex,pageIndex),bytes,bytes.byteLength)
        completedPages++
        onProgress('database',completedPages,totalPages,table.name)
      }
    }

    for (let index=0;index<manifest.objects.length;index++) {
      const object = manifest.objects[index]
      const response = await getObject(object.key)
      if (!response.ok || !response.body) throw new Error('下載 R2 物件失敗：'+object.key+'（HTTP '+response.status+'）。')
      const headerSize = Number(response.headers.get('Content-Length'))
      if (Number.isFinite(headerSize) && headerSize !== object.size) {
        throw new Error('R2 物件大小已變更：'+object.key+'。')
      }
      await writeTarEntry(writer,object.archiveName,response.body,object.size)
      onProgress('objects',index+1,manifest.objects.length,object.key)
    }
    await writer.write(new Uint8Array(1024))
    await writer.close()
  } catch (error) {
    await writer.abort?.(error).catch(()=>undefined)
    throw error
  }
}

function decodeText(bytes:Uint8Array):string {
  const end = bytes.indexOf(0)
  return new TextDecoder().decode(end >= 0 ? bytes.subarray(0,end) : bytes)
}
function readOctal(bytes:Uint8Array,offset:number,length:number):number {
  const text = decodeText(bytes.subarray(offset,offset+length)).trim()
  if (!text) return 0
  const value = Number.parseInt(text,8)
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('TAR 封存檔包含無效長度。')
  return value
}
function verifyTarChecksum(header:Uint8Array) {
  const expected = readOctal(header,148,8)
  let actual = 0
  for (let index=0;index<header.length;index++) actual += index >= 148 && index < 156 ? 0x20 : header[index]
  if (actual !== expected) throw new Error('TAR 封存檔標頭校驗失敗，可能已損毀。')
}
export async function parseFullBackupTar(file:File):Promise<{
  manifest:FullBackupManifest
  database:FullBackupDatabase
  objects:Map<string,Blob>
  databasePages:Map<string,Blob>
}> {
  let offset = 0
  let manifest:FullBackupManifest | null = null
  let database:FullBackupDatabase | null = null
  const objects = new Map<string,Blob>()
  const databasePages = new Map<string,Blob>()
  while (offset + 512 <= file.size) {
    const header = new Uint8Array(await file.slice(offset,offset+512).arrayBuffer())
    if (header.every(value=>value===0)) break
    verifyTarChecksum(header)
    const name = decodeText(header.subarray(0,100))
    const size = readOctal(header,124,12)
    const type = header[156]
    if (type !== 0 && type !== 0x30) throw new Error('備份 TAR 包含不支援的項目類型。')
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > file.size) throw new Error('備份項目 '+name+' 不完整。')
    const entry = file.slice(dataStart,dataEnd)
    if (name === 'manifest.json') {
      if (manifest) throw new Error('備份檔包含重複 manifest。')
      manifest = JSON.parse(await entry.text()) as FullBackupManifest
    } else if (name === 'database-schema.json') {
      if (database) throw new Error('備份檔包含重複 database schema。')
      database = JSON.parse(await entry.text()) as FullBackupDatabase
    } else if (/^objects\/\d{8}\.bin$/.test(name)) {
      if (objects.has(name)) throw new Error('備份檔包含重複 R2 Object。')
      objects.set(name,entry)
    } else if (/^database\/\d{4}\/\d{8}\.json$/.test(name)) {
      if (databasePages.has(name)) throw new Error('備份檔包含重複 D1 資料分頁。')
      databasePages.set(name,entry)
    } else {
      throw new Error('備份檔包含未知項目：'+name+'。')
    }
    offset = dataStart + Math.ceil(size/512)*512
  }
  if (!manifest || !database) throw new Error('這不是完整的「慢半拍譜間」備份檔，缺少 Manifest 或 D1 Schema。')
  return {manifest,database,objects,databasePages}
}
