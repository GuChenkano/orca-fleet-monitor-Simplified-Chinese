// Codex stores complete streams, DSH appends independent frames (METRICS §5).
import { createReadStream } from 'node:fs'
import * as zlib from 'node:zlib'

// Node's zstd decoder stops at the end of the first frame. Resume at bytesWritten,
// including after skippable frames. Keep arbitrarily large rollouts streaming.
export async function* codexFrames(path: string, size: number, signal?: AbortSignal) {
  let offset = 0
  while (offset < size) {
    const input = createReadStream(path, { start: offset, end: size - 1, signal })
    const decoder = zlib.createZstdDecompress({ chunkSize: 128 * 1024 })
    try {
      input.on('error', err => decoder.destroy(err)).pipe(decoder)
      for await (const bytes of decoder) yield bytes as Buffer
      if (!decoder.bytesWritten) break
      offset += decoder.bytesWritten
    } finally {
      decoder.destroy()
      input.destroy()
    }
  }
}

// RFC 8878 frame header, followed by 3-byte block headers. An incomplete frame
// must not advance the DSH cursor: the native decoder can return partial output.
function frameSize(b: Buffer) {
  if (b.length < 8) return 0
  const magic = b.readUInt32LE()
  if ((magic & 0xfffffff0) === 0x184d2a50) return 8 + b.readUInt32LE(4)
  if (magic !== 0xfd2fb528) return -1
  const flags = b[4]
  const single = !!(flags & 32)
  let i = 5 + (single ? 0 : 1) + [0, 1, 2, 4][flags & 3] + [single ? 1 : 0, 2, 4, 8][flags >> 6]
  while (i + 3 <= b.length) {
    const block = b.readUIntLE(i, 3)
    const kind = (block >> 1) & 3
    if (kind === 3) return -1
    i += 3 + (kind === 1 ? 1 : block >> 3)
    if (block & 1) return i + (flags & 4 ? 4 : 0)
  }
  return 0
}

export async function* dshFrames(path: string, size: number, cursor: { offset: number }, warnings: Set<string>, signal?: AbortSignal) {
  let tail: Buffer = Buffer.alloc(0)
  const input = createReadStream(path, { start: cursor.offset, end: size - 1, signal })
  for await (const chunk of input) {
    let data: Buffer = tail.length ? Buffer.concat([tail, chunk]) : chunk
    while (data.length) {
      let length = frameSize(data)
      if (length < 0 || length > 64 * 1024 * 1024 || (!length && data.length > 64 * 1024 * 1024)) {
        warnings.add('speed.warning.compressedFrame')
        length = 1
      } else if (!length || data.length < length) break
      else if (data[0] === 0x28) {
        try {
          yield zlib.zstdDecompressSync(data.subarray(0, length), { maxOutputLength: 64 * 1024 * 1024 })
        } catch { warnings.add('speed.warning.compressedFrame') }
      }
      cursor.offset += length
      data = data.subarray(length)
    }
    tail = data
  }
}
