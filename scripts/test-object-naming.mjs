import assert from 'node:assert/strict'
import {
  buildCoverObjectKey,
  buildMusicXmlObjectKey,
  buildScoreAssetObjectKey,
  buildScoreObjectPrefix,
  isScoreStorageContext,
  safeObjectSegment,
} from '../functions/_lib/object-naming.ts'

const context = {
  scoreId:'5d1f08ac-8f56-4d1e-a0e1-12345678ABCD',
  title:'夢中的婚禮 / Live? *',
  artist:'理查德·克萊德曼',
  type:'piano',
}

assert.equal(isScoreStorageContext(context),true)
assert.equal(isScoreStorageContext({...context,type:'unknown'}),false)
assert.equal(isScoreStorageContext({...context,scoreId:'../bad'}),false)
assert.equal(safeObjectSegment('../../../../secret', 'fallback').includes('/'),false)
assert.equal(safeObjectSegment('  ', 'fallback'),'fallback')

const prefix=buildScoreObjectPrefix(context)
assert.match(prefix,/^Scores\/Piano\//)
assert.match(prefix,/--12345678$/)
assert.equal(buildMusicXmlObjectKey(context),prefix+'/MusicXML.musicxml')
assert.equal(buildScoreAssetObjectKey(context,'pdf'),prefix+'/PDF.pdf')
assert.equal(buildScoreAssetObjectKey(context,'mp3'),prefix+'/Audio.mp3')
assert.equal(buildScoreAssetObjectKey(context,'midi'),prefix+'/MIDI.mid')

const guitar={...context,scoreId:'score_ABCDEFGH',type:'guitar-fingerstyle'}
assert.match(buildScoreObjectPrefix(guitar),/^Scores\/Guitar-Fingerstyle\//)
assert.notEqual(buildScoreObjectPrefix(guitar),prefix)

const cover=buildCoverObjectKey('cover-0123456789','/Users/Kim/專輯封面 Final.WEBP')
assert.match(cover,/^Covers\/專輯封面 Final--23456789\.webp$/)
assert.equal(buildCoverObjectKey('c12345678','bad\\path\\cover.png'),'Covers/cover--12345678.png')

console.log('PASS: storage context validation, sanitization, stable readable score and cover keys')
