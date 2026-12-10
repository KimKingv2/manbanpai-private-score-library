import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { parseFullBackupTar, sha256Blob, writeFullBackupTar } from '../src/fullBackup.ts'

const vectors = [
  ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
  ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  ['The quick brown fox jumps over the lazy dog', 'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592']
]
for (const [input,expected] of vectors) {
  assert.equal(await sha256Blob(new Blob([input])),expected,'SHA-256 known-answer test')
}

const objectBytes = new Uint8Array([0,1,2,3,127,128,200,255,42,99,17,33])
const table = {name:'scores',columns:['id','title'],rowCount:1,pageCount:1}
const manifest = {
  format:'ManbanpaiFullBackup',
  version:1,
  createdAt:'2026-12-10T00:00:00.000Z',
  schemaSignature:'test-schema',
  databaseTables:[table],
  databasePageSize:10,
  objects:[{
    key:'scores/test.bin',size:objectBytes.byteLength,etag:'test-etag',uploaded:null,
    archiveName:'objects/00000000.bin',
    httpMetadata:{contentType:'application/octet-stream'},
    customMetadata:{source:'fixture'}
  }],
  totals:{objectCount:1,bytes:objectBytes.byteLength}
}
const database = {schemaSignature:'test-schema',schema:[],tables:[table]}
const chunks = []
const writer = {
  async write(chunk) { chunks.push(Buffer.from(chunk)) },
  async close() {},
  async abort(error) { throw error }
}
await writeFullBackupTar(
  writer,manifest,database,
  async () => [{id:'score-1',title:'Fixture'}],
  async () => new Response(objectBytes,{headers:{'Content-Length':String(objectBytes.byteLength)}}),
  () => {}
)
assert.equal(manifest.version,2)
assert.equal(manifest.integrity.algorithm,'SHA-256')
assert.equal(manifest.integrity.entries.length,3)

const bytes = Buffer.concat(chunks)
const backupFile = new File([bytes],'fixture.tar',{type:'application/x-tar'})
const parsed = await parseFullBackupTar(backupFile)
assert.equal(parsed.manifest.version,2)
assert.equal(parsed.databasePages.size,1)
assert.equal(parsed.objects.size,1)
assert.equal(Buffer.from(await parsed.objects.get('objects/00000000.bin').arrayBuffer()).compare(Buffer.from(objectBytes)),0)

// Flip one byte inside the stored R2 payload without changing the TAR header.
// The parser must reject the archive by the manifest SHA-256 check.
const corrupted = Buffer.from(bytes)
const payloadOffset = corrupted.indexOf(Buffer.from(objectBytes))
assert.notEqual(payloadOffset,-1,'fixture object payload should be present')
corrupted[payloadOffset+4] ^= 0x01
const corruptedFile = new File([corrupted],'corrupted.tar',{type:'application/x-tar'})
await assert.rejects(
  () => parseFullBackupTar(corruptedFile),
  /SHA-256 驗證失敗/
)

console.log('PASS: SHA-256 vectors, v2 TAR round-trip, and corrupted-object rejection')
