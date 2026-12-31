// Translating browser input into protocol input events.
import { ControlKey, KeyboardMode, Msg } from './proto'

export const MouseType = { Move: 0, Down: 1, Up: 2, Wheel: 3, Trackpad: 4 } as const
export const MouseButton = { Left: 0x01, Right: 0x02, Wheel: 0x04, Back: 0x08, Forward: 0x10 } as const

export function mouseMask(type: number, buttons = 0) {
  return type | (buttons << 3)
}

export function modifiersOf(e: { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }): number[] {
  const m: number[] = []
  if (e.ctrlKey) m.push(ControlKey.Control)
  if (e.shiftKey) m.push(ControlKey.Shift)
  if (e.altKey) m.push(ControlKey.Alt)
  if (e.metaKey) m.push(ControlKey.Meta)
  return m
}

// KeyboardEvent.code -> ControlKey name. Physical codes keep numpad and
// left/right keys distinct regardless of the local layout.
const CODE_TO_CONTROL: Record<string, string> = {
  AltLeft: 'Alt',
  AltRight: 'RAlt',
  Backspace: 'Backspace',
  CapsLock: 'CapsLock',
  ControlLeft: 'Control',
  ControlRight: 'RControl',
  Delete: 'Delete',
  ArrowDown: 'DownArrow',
  ArrowUp: 'UpArrow',
  ArrowLeft: 'LeftArrow',
  ArrowRight: 'RightArrow',
  End: 'End',
  Home: 'Home',
  Escape: 'Escape',
  MetaLeft: 'Meta',
  MetaRight: 'RWin',
  OSLeft: 'Meta',
  OSRight: 'RWin',
  PageDown: 'PageDown',
  PageUp: 'PageUp',
  Enter: 'Return',
  NumpadEnter: 'NumpadEnter',
  ShiftLeft: 'Shift',
  ShiftRight: 'RShift',
  Space: 'Space',
  Tab: 'Tab',
  Insert: 'Insert',
  Pause: 'Pause',
  PrintScreen: 'Snapshot',
  ScrollLock: 'Scroll',
  NumLock: 'NumLock',
  ContextMenu: 'Apps',
  NumpadMultiply: 'Multiply',
  NumpadAdd: 'Add',
  NumpadSubtract: 'Subtract',
  NumpadDecimal: 'Decimal',
  NumpadDivide: 'Divide',
  NumpadEqual: 'Equals',
  AudioVolumeMute: 'VolumeMute',
  AudioVolumeUp: 'VolumeUp',
  AudioVolumeDown: 'VolumeDown',
}
for (let i = 0; i <= 9; i++) CODE_TO_CONTROL[`Numpad${i}`] = `Numpad${i}`
for (let i = 1; i <= 12; i++) CODE_TO_CONTROL[`F${i}`] = `F${i}`

const MODIFIER_CODES = new Set(['AltLeft', 'AltRight', 'ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight'])

/**
 * Build the key event for a browser keydown/keyup, or null to ignore it.
 *
 * Special keys go as control keys. Printable keys typed without Ctrl/Alt/Meta
 * go as text (so the remote side produces exactly the character typed, in any
 * layout); with those modifiers held they go as the base character so remote
 * shortcuts such as Ctrl+C work.
 */
export function keyEventFor(e: KeyboardEvent, down: boolean): Msg | null {
  const control = CODE_TO_CONTROL[e.code]
  const modifiers = MODIFIER_CODES.has(e.code) ? [] : modifiersOf(e)
  if (control) {
    return { down, control_key: ControlKey[control], modifiers, mode: KeyboardMode.Legacy }
  }
  if (e.key.length !== 1 && !/^Key[A-Z]$|^Digit\d$/.test(e.code)) return null
  const shortcut = e.ctrlKey || e.altKey || e.metaKey
  if (!shortcut) {
    if (!down) return null
    return { press: true, seq: e.key, mode: KeyboardMode.Legacy }
  }
  let ch = e.key.length === 1 ? e.key.toLowerCase() : ''
  const m = /^Key([A-Z])$|^Digit(\d)$/.exec(e.code)
  if (m) ch = (m[1] ?? m[2]).toLowerCase()
  if (!ch) return null
  return { down, chr: ch.codePointAt(0), modifiers, mode: KeyboardMode.Legacy }
}

export function controlKeyEvent(name: string, modifiers: number[] = []): Msg {
  return { press: true, control_key: ControlKey[name], modifiers, mode: KeyboardMode.Legacy }
}

/** DOM MouseEvent.buttons uses the same bits as the protocol. */
const ALL_BUTTONS = 0x1f

interface InputSink {
  sendKey(keyEvent: Msg): void
  sendMouse(type: number, buttons: number, x: number, y: number, modifiers?: number[]): void
}

/**
 * Remembers what is held down on the remote side, so that everything pressed
 * there is also released, whatever happens to the local events in between.
 */
export class PressedInputs {
  /** KeyboardEvent.code -> the event that pressed it */
  private keys = new Map<string, Msg>()
  private buttons = 0
  private last = { x: 0, y: 0 }

  constructor(private sink: () => InputSink | null) {}

  get heldButtons() {
    return this.buttons
  }

  /** Send a key event and keep track of it. Returns false when there was nothing to send. */
  key(e: KeyboardEvent, down: boolean): boolean {
    if (down) {
      const ke = keyEventFor(e, true)
      if (!ke) return false
      // Printable text goes as a complete key press and never needs a release.
      if (ke.down) this.keys.set(e.code, ke)
      this.sink()?.sendKey(ke)
      return true
    }
    // macOS browsers report no keyup for keys released while Command is held.
    if (e.code.startsWith('Meta') || e.code.startsWith('OS')) this.releaseKeys((code) => !MODIFIER_CODES.has(code))
    // Release what was pressed: with Ctrl let go first, this keyup alone would look like plain text.
    const pressed = this.keys.get(e.code)
    if (!pressed) return false
    this.keys.delete(e.code)
    this.sink()?.sendKey({ ...pressed, down: false, modifiers: MODIFIER_CODES.has(e.code) ? [] : modifiersOf(e) })
    return true
  }

  /** Press and release at once, for a shortcut that is sent later than it was typed. */
  tap(ke: Msg) {
    this.sink()?.sendKey(ke)
    if (ke.down) this.sink()?.sendKey({ ...ke, down: false })
  }

  /**
   * Bring the remote buttons in line with MouseEvent.buttons. A second button
   * pressed or released while another is held only shows up there.
   */
  setButtons(buttons: number, at: { x: number; y: number } | null, modifiers: number[] = []) {
    if (at) this.last = at
    const next = buttons & ALL_BUTTONS
    const changed = next ^ this.buttons
    this.buttons = next
    for (let bit = 1; bit <= ALL_BUTTONS; bit <<= 1) {
      if (changed & bit) this.sink()?.sendMouse(next & bit ? MouseType.Down : MouseType.Up, bit, this.last.x, this.last.y, modifiers)
    }
  }

  move(at: { x: number; y: number }, modifiers: number[]) {
    this.last = at
    this.sink()?.sendMouse(MouseType.Move, this.buttons, at.x, at.y, modifiers)
  }

  /** Let go of everything, e.g. when the page loses focus and will not see the releases. */
  releaseAll() {
    this.setButtons(0, null)
    this.releaseKeys((code) => !MODIFIER_CODES.has(code))
    this.releaseKeys(() => true)
  }

  private releaseKeys(which: (code: string) => boolean) {
    for (const [code, ke] of [...this.keys]) {
      if (!which(code)) continue
      this.keys.delete(code)
      this.sink()?.sendKey({ ...ke, down: false, modifiers: [] })
    }
  }
}
