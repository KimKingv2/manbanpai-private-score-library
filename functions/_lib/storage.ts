export type ScoreStorageType = 'piano' | 'guitar-vocal' | 'guitar-fingerstyle'

export type ScoreStorageContext = {
  scoreId: string
  title: string
  artist?: string
  type: ScoreStorageType
}

const TYPE_DIRECTORY: Record<ScoreStorageType, string> = {
  piano: 'Piano',
  'guitar-vocal': 'Guitar-Vocal',
  'guitar-fingerstyle': 'Guitar-Fingerstyle',
}

const ASSET_FILE_NAME: Record<'pdf' | 'mp3' | 'midi', string> = {
  pdf: 'PDF.pdf',
  mp3: 'Audio.mp3',
  midi: 'MIDI.mid',
}

/** Keep human-readable Unicode names while removing path/control characters. */
export function safeObjectSegment(value: unknown, fallback: string, maxCharacters = 72): string {
  const normalized = String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f/\\?%*:|"<>#]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .trim()

  return Array.from(normalized).slice(0, maxCharacters).join('').trim() || fallback
}

function shortId(value: string): string {
  const compact = String(value).replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
  return compact.length >= 8 ? compact.slice(-8) : compact.padStart(8, '0')
}

export function isScoreStorageContext(value: unknown): value is ScoreStorageContext {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.scoreId === 'string'
    && /^[A-Za-z0-9_-]{1,128}$/.test(candidate.scoreId)
    && typeof candidate.title === 'string'
    && candidate.title.trim().length > 0
    && candidate.title.length <= 200
    && (candidate.artist === undefined || (typeof candidate.artist === 'string' && candidate.artist.length <= 200))
    && (candidate.type === 'piano' || candidate.type === 'guitar-vocal' || candidate.type === 'guitar-fingerstyle')
}

export function buildScoreObjectPrefix(context: ScoreStorageContext): string {
  const typeDirectory = TYPE_DIRECTORY[context.type]
  const title = safeObjectSegment(context.title, 'Untitled Score')
  const artist = safeObjectSegment(context.artist, '', 56)
  const displayName = [title, artist].filter(Boolean).join(' - ')
  return `Scores/${typeDirectory}/${displayName}--${shortId(context.scoreId)}`
}

export function buildMusicXmlObjectKey(fileId: string, context: ScoreStorageContext): string {
  return `${buildScoreObjectPrefix(context)}/MusicXML.musicxml`
}

export function buildScoreAssetObjectKey(
  context: ScoreStorageContext,
  kind: 'pdf' | 'mp3' | 'midi',
): string {
  return `${buildScoreObjectPrefix(context)}/${ASSET_FILE_NAME[kind]}`
}

export function buildCoverObjectKey(id: string, fileName: string): string {
  const name = String(fileName).split(/[\\/]/).pop() || 'Cover'
  const extension = name.match(/\.([A-Za-z0-9]{1,8})$/)?.[1]?.toLowerCase() || 'img'
  const baseName = name.replace(/\.[^.]+$/, '')
  return `Covers/${safeObjectSegment(baseName, 'Cover', 88)}--${shortId(id)}.${extension}`
}
