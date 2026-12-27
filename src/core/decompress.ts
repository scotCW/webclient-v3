// Bounded zstd decompression. Compressed data comes from the remote device, and
// a few kilobytes can expand to gigabytes, so check the frame before unpacking it.
import { decompress as unzstd } from 'fzstd'

const MAX_WINDOW = 32 << 20
const MAX_BLOCK = 128 << 10

/** Decompress `data`, or throw if it could expand to more than `maxOutput` bytes. */
export function decompress(data: Uint8Array, maxOutput: number): Uint8Array {
  checkFrames(data, maxOutput)
  const out = unzstd(data)
  if (out.length > maxOutput) throw tooLarge()
  return out
}

const tooLarge = () => new Error('Compressed data from the remote side is too large')
const invalid = () => new Error('Invalid compressed data from the remote side')

/** Walk the frame and block headers (RFC 8878) to bound the output size without unpacking. */
function checkFrames(d: Uint8Array, maxOutput: number) {
  let pos = 0
  let total = 0
  let blocks = 0
  const maxBlocks = 64 + Math.ceil(maxOutput / 1024)
  const uint = (at: number, n: number) => {
    if (at + n > d.length) throw invalid()
    let v = 0
    for (let i = n - 1; i >= 0; i--) v = v * 256 + d[at + i]
    return v
  }
  while (pos < d.length) {
    if (uint(pos, 4) !== 0xfd2fb528) throw invalid()
    const flags = uint(pos + 4, 1)
    const singleSegment = (flags >> 5) & 1
    const checksum = (flags >> 2) & 1
    const dictBytes = [0, 1, 2, 4][flags & 3]
    const sizeFlag = flags >> 6
    const sizeBytes = sizeFlag ? 1 << sizeFlag : singleSegment
    pos += 5
    let window = 0
    if (!singleSegment) {
      const w = uint(pos++, 1)
      const base = 2 ** (10 + (w >> 3))
      window = base + (base / 8) * (w & 7)
    }
    pos += dictBytes
    const contentSize = uint(pos, sizeBytes) + (sizeFlag === 1 ? 256 : 0)
    pos += sizeBytes
    if (contentSize > maxOutput || window > MAX_WINDOW) throw tooLarge()
    for (let last = 0; !last; ) {
      const header = uint(pos, 3)
      pos += 3
      last = header & 1
      const type = (header >> 1) & 3
      const size = header >> 3
      if (type === 3) throw invalid()
      // Raw and repeated blocks state their size; a compressed one is at most 128 KiB.
      total += type === 2 ? MAX_BLOCK : size
      pos += type === 1 ? 1 : size
      blocks += 1
      if (pos > d.length) throw invalid()
      // Allow one block of slack: the last compressed block is usually not full.
      if (total > maxOutput + MAX_BLOCK || blocks > maxBlocks) throw tooLarge()
    }
    pos += checksum * 4
  }
}
