// Transfers, held inputs, privacy mode and video recovery, with everything mocked in-process.
// @ts-nocheck: test doubles for browser APIs
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileBrowser } from '../src/core/files'
import { PressedInputs } from '../src/core/input'
import { ControlKey, encodeMessage } from '../src/core/proto'
import { Session } from '../src/core/session'
import { Emitter } from '../src/core/util'

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

class FakeSession extends Emitter<any> {
  sent: any[] = []
  sendBacklog = 0
  fileAction(a: any) { this.sent.push(a) }
  send(a: any) { this.sent.push(a) }
  onFileAction(fn: any) { return this.on('fileAction', fn) }
}

/** Like the File System Access API: opening creates an empty file, closing replaces its content. */
const fakeDir = (files: Record<string, string>, prefix = '', writeDelay = 0): any => ({
  getDirectoryHandle: async (n: string) => fakeDir(files, `${prefix}${n}/`, writeDelay),
  removeEntry: async (n: string) => void delete files[prefix + n],
  getFileHandle: async (n: string, o?: any) => {
    if (!(prefix + n in files)) {
      if (!o?.create) throw new DOMException('missing', 'NotFoundError')
      files[prefix + n] = ''
    }
    const chunks: string[] = []
    return {
      createWritable: async () => ({
        write: async (d: Uint8Array) => (await tick(writeDelay), void chunks.push(new TextDecoder().decode(d))),
        close: async () => void (files[prefix + n] = chunks.join('')),
        abort: async () => undefined,
      }),
    }
  },
})

describe('downloads', () => {
  const start = async (disk: Record<string, string>, name: string, isDir = false, writeDelay = 0, firstId = 1) => {
    vi.stubGlobal('window', { showDirectoryPicker: async () => fakeDir(disk, '', writeDelay) })
    const s = new FakeSession()
    const fb = new FileBrowser(s as any, () => true, firstId)
    const seen: any[] = []
    fb.on('transfer', (t) => seen.push({ ...t }))
    await fb.download(`/x/${name}`, name, isDir)
    const file = (kind: string, body: any) => s.emit('file', { union: kind, [kind]: { id: firstId, ...body } })
    const block = (file_num: number, text: string) => file('block', { file_num, data: new TextEncoder().encode(text) })
    const list = (...sizes: [string, number][]) => file('dir', { entries: sizes.map(([n, size]) => ({ name: n, entry_type: 4, size })) })
    return { s, fb, file, block, list, last: () => seen.at(-1) }
  }

  it.each([['with', true], ['without', false]])('keeps the existing file when data is missing, %s an end marker', async (_, marker) => {
    const disk = { 'a.bin': 'OLD' }
    const d = await start(disk, 'a.bin')
    d.list(['', 4])
    d.block(0, 'NE')
    if (marker) d.block(0, '')
    d.file('done', {})
    await tick()
    expect(d.last()).toMatchObject({ state: 'error', doneBytes: 2, totalBytes: 4 })
    expect(d.last().error).toMatch(/incomplete: received 2 of 4/)
    expect(disk).toEqual({ 'a.bin': 'OLD' })
  })

  it('leaves no empty file behind for an abandoned new file', async () => {
    const disk = {}
    const d = await start(disk, 'a.bin')
    d.list(['', 4])
    d.block(0, 'NE')
    d.file('done', {})
    await tick()
    expect(disk).toEqual({})
  })

  it('reports files that never arrived', async () => {
    const d = await start({}, 'f', true)
    d.list(['one', 1], ['two', 1])
    d.block(0, 'A')
    d.block(0, '')
    d.file('done', {})
    await tick()
    expect(d.last()).toMatchObject({ state: 'error', error: 'The remote side stopped after 1 of 2 files' })
  })

  it('accepts empty files and files whose size changed after the listing', async () => {
    const disk = {}
    const d = await start(disk, 'f', true)
    d.list(['empty', 0], ['shrunk', 9], ['grew', 1])
    d.block(0, '')
    d.file('digest', { file_num: 1, file_size: 2 })
    d.block(1, 'AB')
    d.block(1, '')
    d.block(2, 'ABC')
    d.block(2, '')
    d.file('done', {})
    await tick()
    expect(disk).toEqual({ 'f/empty': '', 'f/shrunk': 'AB', 'f/grew': 'ABC' })
    expect(d.last()).toMatchObject({ state: 'done', doneBytes: 5, totalBytes: 5 })
  })

  it('ends and cleans up on disconnect', async () => {
    const disk = { 'a.bin': 'OLD' }
    const d = await start(disk, 'a.bin')
    d.list(['', 4])
    d.block(0, 'NE')
    await tick()
    const pending = d.fb.mkdir('/y').catch((e) => e.message)
    d.s.emit('closed', '')
    await tick()
    expect(d.last()).toMatchObject({ state: 'error', error: expect.stringMatching(/Disconnected/) })
    expect(await pending).toBe('Disconnected')
    expect(disk).toEqual({ 'a.bin': 'OLD' })
    expect(d.fb.lastId).toBe(2)
    expect((await start({}, 'b', false, 0, d.fb.lastId + 1)).last().id).toBe(3)
  })

  it('asks for the next file only after the previous one is written', async () => {
    const d = await start({}, 'f', true, 30)
    const confirms = () => d.s.sent.filter((m) => m.send_confirm).length
    d.list(['one', 1], ['two', 1])
    d.block(0, 'A')
    d.block(0, '')
    d.file('digest', { file_num: 1, file_size: 1 })
    await tick(5)
    expect(confirms()).toBe(0)
    await tick(60)
    expect(confirms()).toBe(1)
  })

  it('tells the peer to stop after it reported an error', async () => {
    const d = await start({}, 'a.bin')
    d.file('error', { error: 'Permission denied' })
    expect(d.last()).toMatchObject({ state: 'error', error: 'Permission denied' })
    expect(d.s.sent.at(-1)).toEqual({ cancel: { id: 1 } })
  })
})

it('uploads wait for the socket and stop when cancelled', async () => {
  const s = new FakeSession()
  const fb = new FileBrowser(s as any, () => true)
  fb.upload('/r', [{ name: 'a', file: new File([new Uint8Array(400 * 1024)], 'a') }], 'a')
  const blocks = () => s.sent.filter((m) => m.file_response?.block).length
  s.sendBacklog = 5 << 20
  s.emit('fileAction', { union: 'send_confirm', send_confirm: { id: 1, file_num: 0 } })
  await tick(60)
  expect(blocks()).toBe(1)
  s.sendBacklog = 0
  await tick(60)
  expect(blocks()).toBe(4)
})

describe('held inputs', () => {
  const setup = () => {
    const log: string[] = []
    const name = (k: any) => (k.chr ? String.fromCodePoint(k.chr) : k.seq ?? Object.keys(ControlKey).find((n) => ControlKey[n] === k.control_key))
    const inputs = new PressedInputs(() => ({
      sendKey: (k: any) => log.push(`${k.press ? 'press' : k.down ? 'down' : 'up'} ${name(k)}`),
      sendMouse: (type, b, x, y) => log.push(`${['move', 'mdown', 'mup'][type]} ${b} ${x},${y}`),
    }))
    const key = (code: string, k: string, down: boolean, mods = {}) => inputs.key({ code, key: k, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods } as any, down)
    return { log, inputs, key }
  }

  it('releases a shortcut key even when the modifier went up first', () => {
    const { log, key } = setup()
    key('ControlLeft', 'Control', true, { ctrlKey: true })
    key('KeyC', 'c', true, { ctrlKey: true })
    key('ControlLeft', 'Control', false)
    key('KeyC', 'c', false)
    expect(log).toEqual(['down Control', 'down c', 'up Control', 'up c'])
  })

  it('releases keys held with Command, whose keyup macOS never reports', () => {
    const { log, key } = setup()
    key('MetaLeft', 'Meta', true, { metaKey: true })
    key('KeyC', 'c', true, { metaKey: true })
    key('MetaLeft', 'Meta', false)
    expect(log).toEqual(['down Meta', 'down c', 'up c', 'up Meta'])
  })

  it('sends typed text once and ignores releases of keys it did not press', () => {
    const { log, key } = setup()
    key('KeyA', 'a', true)
    key('KeyA', 'a', false)
    key('ShiftLeft', 'Shift', false)
    expect(log).toEqual(['press a'])
  })

  it('follows several mouse buttons and releases everything once', () => {
    const { log, inputs, key } = setup()
    inputs.setButtons(1, { x: 5, y: 6 })
    inputs.setButtons(3, { x: 7, y: 8 })
    inputs.setButtons(2, null)
    key('ControlLeft', 'Control', true, { ctrlKey: true })
    key('F5', 'F5', true, { ctrlKey: true })
    inputs.releaseAll()
    inputs.releaseAll()
    expect(log).toEqual(['mdown 1 5,6', 'mdown 2 7,8', 'mup 1 7,8', 'down Control', 'down F5', 'mup 2 7,8', 'up F5', 'up Control'])
  })
})

describe('session options', () => {
  const make = (prefs = {}) => {
    const s: any = new Session('1', 'remote', {} as any, '', prefs as any)
    const events: any[] = []
    s.on('privacy', (on, pending) => events.push([on, pending]))
    const reply = (state: number, details = '') => s.handle(encodeMessage({ misc: { back_notification: { privacy_mode_state: state, details } } }))
    return { s, events, reply, prefs }
  }
  afterEach(() => vi.useRealTimers())

  it('shows privacy mode only as the peer confirmed it', () => {
    const { s, events, reply } = make()
    s.togglePrivacyMode(true)
    reply(5) // denied
    s.togglePrivacyMode(true)
    reply(10, 'Not supported') // peers answer an unsupported "on" with "off failed"
    s.togglePrivacyMode(true)
    reply(4) // on
    s.togglePrivacyMode(false)
    reply(10) // could not be turned off: still on
    reply(9) // turned off by the remote side
    expect(events).toEqual([[false, true], [false, false], [false, true], [false, false], [false, true], [true, false], [true, true], [true, false], [false, false]])
    s.close()
  })

  it('gives up waiting for a privacy answer', () => {
    vi.useFakeTimers()
    const { s, events } = make()
    s.togglePrivacyMode(true)
    vi.advanceTimersByTime(21000)
    expect(events).toEqual([[false, true], [false, false]])
  })

  it('keeps toolbar choices for the next connection', async () => {
    const prefs: any = { imageQuality: 'balanced', codec: 'auto' }
    const { s } = make(prefs)
    s.setImageQuality('best')
    s.setOption('disable_audio', true)
    s.setOption('disable_keyboard', true)
    s.setCustomFps(15)
    expect(prefs).toMatchObject({ imageQuality: 'best', disableAudio: true, viewOnly: true, customFps: 15 })
    expect(await make(prefs).s.optionMessage()).toMatchObject({ image_quality: 4, disable_audio: 2, disable_keyboard: 2, custom_fps: 15 })
  })
})

describe('video', () => {
  it('skips to a key frame instead of decoding past dropped frames', async () => {
    const decoded: string[] = []
    let queue = 0
    vi.stubGlobal('EncodedVideoChunk', class { constructor(i) { Object.assign(this, i) } })
    vi.stubGlobal('VideoDecoder', class {
      static isConfigSupported = async () => ({ supported: true })
      state = 'configured'
      get decodeQueueSize() { return queue }
      configure() {}
      close() { this.state = 'closed' }
      decode(c) { decoded.push(c.type) }
    })
    // A fresh copy: the module remembers which codecs an earlier test found.
    vi.resetModules()
    const { VideoStream } = await import('../src/core/video')
    let asked = 0
    const v = new VideoStream(() => undefined, () => asked++)
    const push = (key: boolean) => v.push({ union: 'vp9s', vp9s: { frames: [{ key, data: new Uint8Array(1) }] } })
    await push(true)
    await push(false)
    queue = 50
    await push(false)
    expect(asked).toBe(1)
    queue = 0
    await push(false) // depends on the dropped one
    expect(decoded).toEqual(['key', 'delta'])
    await tick(1100) // still no key frame, and no more frames either: ask again
    expect(asked).toBe(2)
    await push(true)
    await push(false)
    expect(decoded).toEqual(['key', 'delta', 'key', 'delta'])
    v.close()
  })
})
