// Regression tests for the December 2026 security review. Everything is mocked in-process.
// @ts-nocheck: test doubles for browser APIs, and Node built-ins without type packages
import { constants, zstdCompressSync } from 'node:zlib'
import nacl from 'tweetnacl'
import protobuf from 'protobufjs'
import { beforeEach, describe, expect, it } from 'vitest'
import sessionSchema from '../src/proto/session.proto?raw'
import { connectToPeer } from '../src/core/connect'
import { chooseRelay } from '../src/core/config'
import { decompress } from '../src/core/decompress'
import { sessionKeys } from '../src/core/kx'
import { FileBrowser, Transfer, safeParts } from '../src/core/files'
import { decodeMessage, decodeRendezvous, encodeMessage, encodeRendezvous } from '../src/core/proto'
import { nonceFor } from '../src/core/transport'
import { Emitter, toBase64 } from '../src/core/util'

const root = new protobuf.Root()
protobuf.parse(sessionSchema, root, { keepCase: true })
const IdPk = root.lookupType('wire.IdPk')
const idpk = (id: string, pk: Uint8Array, kx_version = 0) => IdPk.encode(IdPk.fromObject({ id, pk, kx_version })).finish()

type Handler = (sock: FakeWs, data: Uint8Array) => void
let route: (url: string) => Handler = () => () => undefined
const opened: string[] = []
class FakeWs {
  binaryType = ''
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null
  onopen: (() => void) | null = null
  onclose: unknown = null
  onerror: unknown = null
  private h: Handler
  constructor(public url: string) {
    opened.push(url)
    this.h = route(url)
    setTimeout(() => this.onopen?.(), 0)
  }
  send(d: Uint8Array) {
    const copy = new Uint8Array(d)
    setTimeout(() => this.h(this, copy), 0)
  }
  reply(b: Uint8Array) {
    const copy = new Uint8Array(b)
    this.onmessage?.({ data: copy.buffer })
  }
  close() {}
}
beforeEach(() => {
  opened.length = 0
  ;(globalThis as any).WebSocket = FakeWs
  ;(globalThis as any).location = { protocol: 'https:', origin: 'https://api.example' }
})

const serverSign = nacl.sign.keyPair()
const peerSign = nacl.sign.keyPair()
const key = toBase64(serverSign.publicKey)
const relayReply = (relay_server: string) =>
  encodeRendezvous({ relay_response: { uuid: 'u-1', relay_server, pk: nacl.sign(idpk('123456789', peerSign.publicKey), serverSign.secretKey) } })

class FakeSession extends Emitter<any> {
  sent: any[] = []
  fileAction(a: any) { this.sent.push(a) }
  send(a: any) { this.sent.push(a) }
  onFileAction(fn: any) { return this.on('fileAction', fn) }
}
// Minimal File System Access API double: same create/truncate-on-close semantics, with async delays.
const fakeDir = (files: Record<string, string>, prefix = ''): any => ({
  getDirectoryHandle: async (n: string) => {
    if (n === '.' || n === '..') throw new TypeError('Name is not allowed.')
    return fakeDir(files, `${prefix}${n}/`)
  },
  getFileHandle: async (n: string, o?: { create?: boolean }) => {
    if (!o?.create && !(prefix + n in files)) throw new DOMException('missing', 'NotFoundError')
    await new Promise((r) => setTimeout(r, 3))
    return {
      createWritable: async () => {
        const chunks: string[] = []
        return {
          write: async (d: Uint8Array) => void chunks.push(new TextDecoder().decode(d)),
          close: async () => void (files[prefix + n] = chunks.join('')),
          abort: async () => void (chunks.length = 0),
        }
      },
    }
  },
})
const block = (id: number, file_num: number, s: string) => ({ union: 'block', block: { id, file_num, data: new TextEncoder().encode(s), compressed: false } })
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))


/** A tiny zstd frame of repeated-byte blocks, 128 KiB of output each. */
const bomb = (blocks: number) => {
  const f = new Uint8Array(6 + blocks * 4)
  f.set([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x38])
  for (let i = 0; i < blocks; i++) {
    const h = (i === blocks - 1 ? 1 : 0) | (1 << 1) | (131072 << 3)
    f.set([h & 255, (h >> 8) & 255, (h >> 16) & 255, 0x41], 6 + i * 4)
  }
  return f
}

const server = { idServer: 'hbbs.example:21116', relayServer: '', key, apiServer: '' }
const connect = (over = {}, allow?: () => Promise<boolean>) =>
  connectToPeer({ ...server, ...over }, '123456789', 0, 'ACCOUNT-TOKEN', () => undefined, allow)

describe('relay choice', () => {
  it('refuses a relay named by the peer and never contacts it', async () => {
    route = () => (s) => s.reply(relayReply('evil.example'))
    await expect(connect()).rejects.toThrow(/not configured/)
    expect(opened).toEqual(['wss://hbbs.example/ws/id'])
  })

  it('never sends the account token to a relay', async () => {
    let request: any = null
    route = (url) =>
      url.includes('/ws/relay')
        ? (s, d) => {
            request ??= decodeRendezvous(d).request_relay
            s.reply(encodeMessage({}))
          }
        : (s) => s.reply(relayReply('evil.example'))
    await connect({ relayServer: 'relay.example' }, async () => true)
    expect(opened[1]).toBe('wss://relay.example/ws/relay')
    expect(request.uuid).toBe('u-1')
    expect(request.token ?? '').toBe('')
  })

  it('accepts only the ID server host when no relay is configured', () => {
    expect(chooseRelay(server, 'HBBS.example:21117')).toBe('HBBS.example:21117')
    expect(chooseRelay(server, '')).toBe('hbbs.example')
    for (const bad of ['wss://hbbs.example', 'hbbs.example/x', 'hbbs.example@evil.example', 'evil.example']) expect(chooseRelay(server, bad)).toBeNull()
  })
})

describe('encryption', () => {
  const strip = (seen: Uint8Array[]) => {
    route = (url) =>
      url.includes('/ws/relay')
        ? (s, d) => {
            if (seen.length === 0) s.reply(encodeMessage({ hash: { salt: 's', challenge: 'c' } }))
            seen.push(d)
          }
        : (s) => s.reply(relayReply(''))
  }

  it('stops instead of falling back to plaintext', async () => {
    const seen: Uint8Array[] = []
    strip(seen)
    await expect(connect()).rejects.toThrow(/could not be encrypted/)
    expect(seen).toHaveLength(1) // only the relay request
  })

  it('continues unencrypted only after the user agreed', async () => {
    strip([])
    let asked = 0
    const link = await connect({}, async () => ++asked > 0)
    expect([asked, link.secure]).toEqual([1, false])
  })

  /** A controlled peer advertising `advertised` that runs `run`, or what the client picked. */
  const handshake = async (advertised: number, run?: number) => {
    const box = nacl.box.keyPair()
    const seen: any = { fromClient: [] }
    let sock: any
    let keys: any
    route = (url) =>
      url.includes('/ws/relay')
        ? (s, d) => {
            if (!sock) {
              sock = s
              return s.reply(encodeMessage({ signed_id: { id: nacl.sign(idpk('123456789', box.publicKey, advertised), peerSign.secretKey) } }))
            }
            if (keys) return seen.fromClient.push({ raw: d, open: nacl.secretbox.open(d, nonceFor(1), keys.send) })
            const pk = decodeMessage(d).public_key
            seen.picked = pk.kx_version ?? 0
            const shared = nacl.box.open(pk.symmetric_value, new Uint8Array(24), pk.asymmetric_value, box.secretKey)
            // Named from the client's side: the peer opens with `send` and seals with `recv`.
            keys = sessionKeys(shared, { initiatorPk: pk.asymmetric_value, responderPk: box.publicKey, advertised, picked: run ?? seen.picked })
          }
        : (s) => s.reply(relayReply('hbbs.example'))
    const link = await connect()
    const hello = new TextEncoder().encode('hello')
    link.transport.send(hello)
    await tick(5)
    const sealed = nacl.secretbox(hello, nonceFor(1), keys.recv)
    const got = link.transport.recv(50).then((b) => new TextDecoder().decode(b), (e) => e.message)
    sock.reply(sealed)
    const [first] = seen.fromClient
    return { link, picked: seen.picked, opened: first.open && new TextDecoder().decode(first.open), got: await got, sameBytes: toBase64(first.raw) === toBase64(sealed) }
  }

  it('uses a separate key per direction with peers that support it', async () => {
    const r = await handshake(1)
    expect(r).toMatchObject({ link: { secure: true }, picked: 1, opened: 'hello', got: 'hello', sameBytes: false })
  })

  it('uses the original scheme with older peers', async () => {
    const r = await handshake(0)
    expect(r).toMatchObject({ link: { secure: true }, picked: 0, opened: 'hello', got: 'hello', sameBytes: true })
  })

  it('picks the newest version it knows from a newer peer', async () => {
    expect(await handshake(7)).toMatchObject({ picked: 1, opened: 'hello', got: 'hello' })
  })

  it('decrypts nothing when the picked version was lowered on the way', async () => {
    expect(await handshake(1, 0)).toMatchObject({ picked: 1, opened: null, got: 'Decryption failed' })
  })

  it('derives the keys RustDesk peers derive', () => {
    // Fixed values published in hbb_common's own wire tests.
    const fill = (b: number) => new Uint8Array(32).fill(b)
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
    const derive = (advertised: number) => {
      const k = sessionKeys(fill(0x11), { initiatorPk: fill(0x22), responderPk: fill(0x33), advertised, picked: 1 })
      return [hex(k.send), hex(k.recv)]
    }
    expect(derive(1)).toEqual(['c189ec6e1935c0751cfc85a0f075405cae507d7925bb19687caf56cbb54e0ecf', '8a62648e9195cb10ea900c0a24d2a166c1e982347a2dc6833c3e756bf5715d36'])
    expect(derive(3)).toEqual(['25b0778ae600f9731c7fa457d1cc5d40071b0aa3d34c90b53e1d5344b0e7123a', '5bbde0ac6a708d4cd1ff807125d79cb6030bde62f7a66b6cc1a79e31bd657756'])
  })
})

describe('downloads', () => {
  const start = async (disk: Record<string, string>, name: string, isDir = false, answer = true) => {
    ;(globalThis as any).window = { showDirectoryPicker: async () => fakeDir(disk) }
    const s = new FakeSession()
    const asked: string[] = []
    const fb = new FileBrowser(s as any, (q) => {
      asked.push(q)
      return answer
    })
    let last: Transfer | undefined
    fb.on('transfer', (t) => (last = { ...t }))
    await fb.download(`/x/${name}`, name, isDir)
    return { s, fb, asked, last: () => last }
  }
  const dir = (...names: string[]) => ({ union: 'dir', dir: { id: 1, entries: names.map((name) => ({ name, entry_type: 4, size: 4 })) } })
  const done = { union: 'done', done: { id: 1, file_num: 0 } }

  it('ignores peer-chosen names and extra files for a single file', async () => {
    const disk: Record<string, string> = { 'package.json': 'ORIGINAL' }
    const a = await start(disk, 'report.pdf')
    a.s.emit('file', dir('.git/hooks/pre-commit', 'package.json'))
    a.s.emit('file', block(1, 0, 'EVIL'))
    await tick()
    expect(a.last()?.state).toBe('error')
    const b = await start(disk, 'report.pdf')
    b.s.emit('file', dir('package.json'))
    b.s.emit('file', block(1, 0, 'DATA'))
    b.s.emit('file', done)
    await tick()
    expect(disk).toEqual({ 'package.json': 'ORIGINAL', 'report.pdf': 'DATA' })
  })

  it('refuses unsafe names in folders and out-of-range files', async () => {
    for (const bad of ['', '/etc/x', '../x', 'a/../b', 'a//b', 'C:\\x', 'a\0b', '.']) expect(() => safeParts(bad)).toThrow(/unsafe/)
    expect(safeParts('a/b\\c.txt')).toEqual(['a', 'b', 'c.txt'])
    const disk: Record<string, string> = {}
    const a = await start(disk, 'folder', true)
    a.s.emit('file', dir('ok.txt', '../evil'))
    expect(a.last()?.state).toBe('error')
    const b = await start(disk, 'folder', true)
    b.s.emit('file', dir('sub/ok.txt'))
    b.s.emit('file', block(1, 7, 'EVIL'))
    await tick()
    expect(b.last()?.state).toBe('error')
    expect(disk).toEqual({})
  })

  it('asks before replacing a local file', async () => {
    const no = await start({ 'a.bin': 'OLD' }, 'a.bin', false, false)
    expect(no.asked).toHaveLength(1)
    expect(no.s.sent).toHaveLength(0)
    const yes = await start({ 'a.bin': 'OLD' }, 'a.bin')
    expect(yes.s.sent).toHaveLength(1)
    expect((await start({}, 'a.bin')).asked).toHaveLength(0)
  })

  it('keeps every block when they arrive faster than they are written', async () => {
    const disk: Record<string, string> = {}
    const a = await start(disk, 'folder', true)
    a.s.emit('file', dir('one', 'two'))
    for (const [n, t] of [[0, 'AAA'], [0, 'BBB'], [0, ''], [1, 'CCC'], [1, 'DDD'], [1, '']] as const) a.s.emit('file', block(1, n, t))
    a.s.emit('file', done)
    await tick(40)
    expect(disk).toEqual({ 'folder/one': 'AAABBB', 'folder/two': 'CCCDDD' })
    expect(a.last()?.state).toBe('done')
  })

  it('drops the partial file and reports an error for a bad block or a cancel', async () => {
    const disk: Record<string, string> = { 'a.bin': 'OLD' }
    const a = await start(disk, 'a.bin')
    a.s.emit('file', dir(''))
    a.s.emit('file', block(1, 0, 'NEW'))
    a.s.emit('file', { union: 'block', block: { id: 1, file_num: 0, data: bomb(2000), compressed: true } })
    a.s.emit('file', done)
    await tick()
    expect(a.last()?.state).toBe('error')
    const b = await start(disk, 'a.bin')
    b.s.emit('file', dir(''))
    b.s.emit('file', block(1, 0, 'NEW'))
    await tick()
    b.fb.cancel(1)
    await tick()
    expect(b.last()?.state).toBe('cancelled')
    expect(disk).toEqual({ 'a.bin': 'OLD' })
  })
})

describe('uploads', () => {
  const run = async (answer: boolean) => {
    const s = new FakeSession()
    let asked = 0
    const fb = new FileBrowser(s as any, () => (asked++, answer))
    const file = (name: string) => ({ name, file: new File(['data'], name) })
    fb.upload('/r', [file('a'), file('b')], 'x')
    s.emit('file', { union: 'digest', digest: { id: 1, file_num: 0 } })
    await tick(30)
    s.emit('file', { union: 'digest', digest: { id: 1, file_num: 1 } })
    await tick(30)
    return { asked, confirms: s.sent.filter((m) => m.send_confirm).map((m) => !!m.send_confirm.skip), blocks: s.sent.filter((m) => m.file_response?.block).length }
  }
  it('asks once before replacing remote files, and can skip them', async () => {
    expect(await run(true)).toEqual({ asked: 1, confirms: [false, false], blocks: 2 })
    expect(await run(false)).toEqual({ asked: 1, confirms: [true, true], blocks: 0 })
  })
})

describe('decompression', () => {
  it('refuses data that expands beyond the limit', () => {
    expect(bomb(2000).length).toBeLessThan(10_000)
    expect(() => decompress(bomb(2000), 16 << 20)).toThrow(/too large/)
    expect(decompress(bomb(8), 1 << 20)).toHaveLength(1 << 20)
    expect(() => decompress(new Uint8Array([1, 2, 3, 4, 5, 6]), 1000)).toThrow(/Invalid/)
  })

  it.each([0, 1, 200, 300, 70_000, 128 * 1024, 1_000_000])('accepts real zstd output of %i bytes', (n) => {
    const input = Uint8Array.from({ length: n }, (_, i) => (i * i) >> 7)
    for (const checksum of [0, 1]) {
      const packed = zstdCompressSync(input, { params: { [constants.ZSTD_c_checksumFlag]: checksum } })
      expect(Buffer.compare(decompress(new Uint8Array(packed), Math.max(n, 1)), input)).toBe(0)
    }
  })
})
