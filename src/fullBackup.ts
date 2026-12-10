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
  version:1 | 2
  createdAt:string
  schemaSignature:string
  databaseTables:FullBackupTable[]
  databasePageSize:number
  objects:FullBackupObject[]
  totals:{objectCount:number;bytes:number}
  integrity?:{algorithm:'SHA-256';entries:Array<{archiveName:string;sha256:string}>}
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
async function writeTarEntry(
  writer:BackupWriter,
  name:string,
  body:Uint8Array | ReadableStream<Uint8Array>,
  size:number,
  hasher?:Sha256Accumulator
):Promise<string | null> {
  await writer.write(makeTarHeader(name,size))
  const writeBodyChunk = async (chunk:Uint8Array) => {
    if (!chunk.byteLength) return
    hasher?.update(chunk)
    await writer.write(chunk)
  }
  if (body instanceof Uint8Array) {
    if (body.byteLength !== size) throw new Error('備份項目 '+name+' 的長度不符。')
    await writeBodyChunk(body)
  } else {
    const reader = body.getReader()
    let written = 0
    try {
      while (true) {
        const {done,value} = await reader.read()
        if (done) break
        written += value.byteLength
        if (written > size) throw new Error('備份項目 '+name+' 超過預期大小。')
        await writeBodyChunk(value)
      }
    } finally {
      reader.releaseLock()
    }
    if (written !== size) throw new Error('備份項目 '+name+' 長度不完整（'+written+'/'+size+'）。')
  }
  const padding = (512 - (size % 512)) % 512
  if (padding) await writer.write(new Uint8Array(padding))
  return hasher ? hasher.digestHex() : null
}
export function databasePageArchiveName(tableIndex:number,pageIndex:number) {
  return 'database/'+String(tableIndex).padStart(4,'0')+'/'+String(pageIndex).padStart(8,'0')+'.json'
}

const SHA256_K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
])
const rotateRight = (value:number,bits:number) => (value >>> bits) | (value << (32-bits))

class Sha256Accumulator {
  private state = new Uint32Array([
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
    0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19
  ])
  private buffer = new Uint8Array(64)
  private bufferLength = 0
  private bytesHashed = 0

  update(data:Uint8Array):void {
    this.bytesHashed += data.byteLength
    let offset = 0
    if (this.bufferLength > 0) {
      const take = Math.min(64-this.bufferLength,data.byteLength)
      this.buffer.set(data.subarray(0,take),this.bufferLength)
      this.bufferLength += take
      offset += take
      if (this.bufferLength === 64) {
        this.compress(this.buffer)
        this.bufferLength = 0
      }
    }
    while (offset + 64 <= data.byteLength) {
      this.compress(data.subarray(offset,offset+64))
      offset += 64
    }
    if (offset < data.byteLength) {
      this.buffer.set(data.subarray(offset),0)
      this.bufferLength = data.byteLength-offset
    }
  }

  private compress(block:Uint8Array):void {
    const words = new Uint32Array(64)
    for (let index=0;index<16;index++) {
      const offset=index*4
      words[index]=((block[offset]<<24)|(block[offset+1]<<16)|(block[offset+2]<<8)|block[offset+3])>>>0
    }
    for (let index=16;index<64;index++) {
      const left=words[index-15]
      const right=words[index-2]
      const sigma0=rotateRight(left,7)^rotateRight(left,18)^(left>>>3)
      const sigma1=rotateRight(right,17)^rotateRight(right,19)^(right>>>10)
      words[index]=(words[index-16]+sigma0+words[index-7]+sigma1)>>>0
    }
    let a=this.state[0],b=this.state[1],c=this.state[2],d=this.state[3]
    let e=this.state[4],f=this.state[5],g=this.state[6],h=this.state[7]
    for (let index=0;index<64;index++) {
      const sum1=rotateRight(e,6)^rotateRight(e,11)^rotateRight(e,25)
      const choose=(e&f)^(~e&g)
      const temp1=(h+sum1+choose+SHA256_K[index]+words[index])>>>0
      const sum0=rotateRight(a,2)^rotateRight(a,13)^rotateRight(a,22)
      const majority=(a&b)^(a&c)^(b&c)
      const temp2=(sum0+majority)>>>0
      h=g;g=f;f=e;e=(d+temp1)>>>0
      d=c;c=b;b=a;a=(temp1+temp2)>>>0
    }
    this.state[0]=(this.state[0]+a)>>>0
    this.state[1]=(this.state[1]+b)>>>0
    this.state[2]=(this.state[2]+c)>>>0
    this.state[3]=(this.state[3]+d)>>>0
    this.state[4]=(this.state[4]+e)>>>0
    this.state[5]=(this.state[5]+f)>>>0
    this.state[6]=(this.state[6]+g)>>>0
    this.state[7]=(this.state[7]+h)>>>0
  }

  digestHex():string {
    const bitLength=this.bytesHashed*8
    const high=Math.floor(bitLength/0x100000000)
    const low=bitLength>>>0
    this.buffer[this.bufferLength++]=0x80
    if (this.bufferLength>56) {
      this.buffer.fill(0,this.bufferLength,64)
      this.compress(this.buffer)
      this.bufferLength=0
    }
    this.buffer.fill(0,this.bufferLength,56)
    this.buffer[56]=(high>>>24)&0xff
    this.buffer[57]=(high>>>16)&0xff
    this.buffer[58]=(high>>>8)&0xff
    this.buffer[59]=high&0xff
    this.buffer[60]=(low>>>24)&0xff
    this.buffer[61]=(low>>>16)&0xff
    this.buffer[62]=(low>>>8)&0xff
    this.buffer[63]=low&0xff
    this.compress(this.buffer)
    return Array.from(this.state,value=>value.toString(16).padStart(8,'0')).join('')
  }
}

export async function sha256Stream(stream:ReadableStream<Uint8Array>):Promise<string> {
  const hasher=new Sha256Accumulator()
  const reader=stream.getReader()
  try {
    while (true) {
      const {done,value}=await reader.read()
      if (done) break
      hasher.update(value)
    }
  } finally {
    reader.releaseLock()
  }
  return hasher.digestHex()
}

export async function sha256Blob(blob:Blob):Promise<string> {
  return sha256Stream(blob.stream())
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
    const integrityEntries:Array<{archiveName:string;sha256:string}> = []
    const writeVerifiedEntry = async (name:string,body:Uint8Array | ReadableStream<Uint8Array>,size:number) => {
      const hasher=new Sha256Accumulator()
      const sha256=await writeTarEntry(writer,name,body,size,hasher)
      integrityEntries.push({archiveName:name,sha256:sha256!})
    }

    const databaseBytes = encoder.encode(JSON.stringify(database))
    await writeVerifiedEntry('database-schema.json',databaseBytes,databaseBytes.byteLength)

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
        await writeVerifiedEntry(databasePageArchiveName(tableIndex,pageIndex),bytes,bytes.byteLength)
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
      await writeVerifiedEntry(object.archiveName,response.body,object.size)
      onProgress('objects',index+1,manifest.objects.length,object.key)
    }

    manifest.version=2
    manifest.integrity={algorithm:'SHA-256',entries:integrityEntries}
    const manifestBytes=encoder.encode(JSON.stringify(manifest))
    await writeTarEntry(writer,'manifest.json',manifestBytes,manifestBytes.byteLength)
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
  const archiveEntries = new Map<string,Blob>()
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
      archiveEntries.set(name,entry)
    } else if (/^objects\/\d{8}\.bin$/.test(name)) {
      if (objects.has(name)) throw new Error('備份檔包含重複 R2 Object。')
      objects.set(name,entry)
      archiveEntries.set(name,entry)
    } else if (/^database\/\d{4}\/\d{8}\.json$/.test(name)) {
      if (databasePages.has(name)) throw new Error('備份檔包含重複 D1 資料分頁。')
      databasePages.set(name,entry)
      archiveEntries.set(name,entry)
    } else {
      throw new Error('備份檔包含未知項目：'+name+'。')
    }
    offset = dataStart + Math.ceil(size/512)*512
  }
  if (!manifest || !database) throw new Error('這不是完整的「慢半拍譜間」備份檔，缺少 Manifest 或 D1 Schema。')
  if (manifest.version === 2) {
    const integrity=manifest.integrity
    if (integrity?.algorithm !== 'SHA-256' || !Array.isArray(integrity.entries) ||
        integrity.entries.length !== archiveEntries.size) {
      throw new Error('備份完整性清單缺失或項目數量不一致。')
    }
    const verified = new Set<string>()
    for (const item of integrity.entries) {
      if (!item || typeof item.archiveName !== 'string' ||
          !/^[a-f0-9]{64}$/.test(item.sha256) || verified.has(item.archiveName)) {
        throw new Error('備份 SHA-256 完整性清單格式不正確。')
      }
      const entry=archiveEntries.get(item.archiveName)
      if (!entry) throw new Error('備份完整性清單指向不存在的 TAR 項目：'+item.archiveName)
      const actual=await sha256Blob(entry)
      if (actual !== item.sha256) throw new Error('備份 SHA-256 驗證失敗：'+item.archiveName+'。檔案可能已損毀或遭到修改。')
      verified.add(item.archiveName)
    }
    if (verified.size !== archiveEntries.size) throw new Error('備份有 TAR 項目未納入 SHA-256 完整性驗證。')
  } else if (manifest.version !== 1) {
    throw new Error('不支援這個完整備份格式或版本。')
  }
  return {manifest,database,objects,databasePages}
}
