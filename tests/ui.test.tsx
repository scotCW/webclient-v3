// The remote view and share links in a simulated page, with a fake session.
// @vitest-environment happy-dom
// @ts-nocheck: test doubles
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const sessions = vi.hoisted(() => [] as any[])
vi.mock('../src/core/session', async () => {
  const { Emitter } = await import('../src/core/util')
  class Session extends Emitter<any> {
    log: any[] = []
    secure = true
    currentDisplay = 0
    constructor(...args: any[]) {
      super()
      this.prefs = args[4]
      sessions.push(this)
      return new Proxy(this, {
        get: (t, k) => (k in t ? t[k] : typeof k === 'string' && k !== 'then' ? (...a: any[]) => (t.log.push([k, ...a]), undefined) : undefined),
      })
    }
  }
  return { Session }
})
const share = vi.hoisted(() => ({ settle: null as any }))
vi.mock('../src/api/client', async (orig) => ({ ...(await orig()), resolveShareToken: () => new Promise((resolve, reject) => (share.settle = { resolve, reject })) }))

import { App } from '../src/ui/App'
import { RemoteView } from '../src/ui/RemoteView'
import { AppContext } from '../src/ui/state'

const peer = { hostname: 'h', username: '', platform: 'Windows', displays: [], currentDisplay: 0, features: { privacyMode: true }, windowsSessions: [] }
const tab = { key: 'k', kind: 'remote', peerId: '123456789', title: 't' }
let root: HTMLElement
let copied: string[]
const show = (active = true) => act(() => render(<AppContext.Provider value={{ rename() {}, close() {} } as any}><RemoteView tab={tab as any} active={active} /></AppContext.Provider>, root))
const button = (text: string) => [...root.querySelectorAll('button')].find((b) => (b.title || b.textContent).includes(text))!
const click = (text: string) => act(() => button(text).click())
const keys = (s: any) => s.log.filter((l) => l[0] === 'sendKey').map((l) => l[1].down)
const ready = (s: any) => act(() => s.emit('ready', peer))
const ctrlDown = () => act(() => void root.querySelector('.screen')!.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlLeft', key: 'Control', ctrlKey: true, bubbles: true })))

beforeEach(() => {
  sessions.length = 0
  copied = []
  localStorage.clear()
  root = document.body.appendChild(document.createElement('div'))
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void copied.push(t) } })
})
afterEach(() => {
  act(() => render(null, root))
  root.remove()
})

it.each([
  ['the window loses focus', () => act(() => void window.dispatchEvent(new Event('blur')))],
  ['another tab is chosen', () => show(false)],
  ['view only is turned on', async () => (await click('More'), await click('View only'))],
  ['the tab is closed', () => act(() => render(null, root))],
])('releases held keys when %s', async (_, leave) => {
  await show()
  const s = sessions[0]
  await ready(s)
  await ctrlDown()
  expect(keys(s)).toEqual([true])
  await leave()
  expect(keys(s)).toEqual([true, false])
  const names = s.log.map((l) => l[0])
  for (const later of ['close', 'setOption']) if (names.includes(later)) expect(names.lastIndexOf('sendKey')).toBeLessThan(names.indexOf(later))
})

it('lets only the visible, focused session change the clipboard', async () => {
  await show()
  const s = sessions[0]
  await ready(s)
  await act(() => s.emit('clipboard', 'one'))
  await show(false)
  await act(() => s.emit('clipboard', 'two'))
  await show(true)
  document.hasFocus.mockReturnValue(false)
  await act(() => s.emit('clipboard', 'three'))
  expect(copied).toEqual(['one'])
})

it('marks privacy mode only once it is confirmed', async () => {
  await show()
  const s = sessions[0]
  await ready(s)
  await click('More')
  await click('Privacy mode')
  expect(s.log).toContainEqual(['togglePrivacyMode', true])
  await act(() => s.emit('privacy', false, true))
  expect(button('Privacy mode').textContent).toBe('Privacy mode (turning on…)')
  expect(button('Privacy mode').disabled).toBe(true)
  await act(() => s.emit('privacy', true, false))
  expect(button('Privacy mode').textContent).toBe('✓ Privacy mode')
})

it('reconnects with the options shown in the toolbar', async () => {
  await show()
  await ready(sessions[0])
  sessions[0].prefs.viewOnly = true // what the real session records
  await act(() => sessions[0].emit('privacy', true, false))
  await act(() => sessions[0].emit('closed', ''))
  localStorage.setItem('v3:prefs', JSON.stringify({ myName: 'Changed', viewOnly: false }))
  await click('Reconnect')
  expect(sessions).toHaveLength(2)
  expect(sessions[1].prefs).toMatchObject({ viewOnly: true, myName: 'Changed' })
  await ready(sessions[1])
  await click('More')
  expect(button('Privacy mode').textContent).toBe('Privacy mode')
})

it('shows a share link as loading, then failed, never as ended', async () => {
  location.hash = '#/?share_token=abc'
  await act(() => render(<App />, root))
  expect(root.querySelector('[role=status]')).toBeTruthy()
  expect(root.textContent).not.toContain('ended')
  await act(async () => {
    share.settle.reject(new Error('x'))
    await new Promise((r) => setTimeout(r, 0))
  })
  expect(root.textContent).toContain('Could not open the share link')
  expect(root.textContent).not.toContain('ended')
})
