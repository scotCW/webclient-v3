// Turning the exchanged key into the keys a session runs on.
//
// Version 0 is the original scheme: one key, and the same nonces, for both
// directions. Version 1 derives one key per direction with keyed BLAKE2b and
// mixes in what both sides saw of the handshake, so a version changed on the
// way leaves the two sides with different keys.
import { blake2b } from '@noble/hashes/blake2.js'

export const KX_VERSION = 1

export interface SessionKeys {
  send: Uint8Array
  recv: Uint8Array
}

export interface Handshake {
  /** ephemeral public key of the side that sent the sealed key (this client) */
  initiatorPk: Uint8Array
  /** ephemeral public key the sealed key was sealed to (the peer) */
  responderPk: Uint8Array
  /** newest version the peer advertised in its signed identity */
  advertised: number
  /** version this client picked */
  picked: number
}

const CONTEXT = new TextEncoder().encode('rdkx-spl')
const INITIATOR = 1
const RESPONDER = 2

/** The highest version both sides speak. */
export function pickVersion(advertised: number): number {
  return Math.min(advertised, KX_VERSION)
}

/** The keys for the initiator, the role this client always has. */
export function sessionKeys(key: Uint8Array, h: Handshake): SessionKeys {
  if (h.picked === 0) return { send: key, recv: key }
  if (h.picked !== 1) throw new Error(`Unsupported key exchange version ${h.picked}`)
  return { send: directionKey(key, INITIATOR, h), recv: directionKey(key, RESPONDER, h) }
}

function directionKey(key: Uint8Array, direction: number, h: Handshake): Uint8Array {
  if (key.length !== 32 || h.initiatorPk.length !== 32 || h.responderPk.length !== 32) {
    throw new Error('Key exchange with a key of the wrong length')
  }
  return blake2b
    .create({ key, dkLen: 32 })
    .update(CONTEXT)
    .update(Uint8Array.of(direction))
    .update(u32le(h.advertised))
    .update(u32le(h.picked))
    .update(h.initiatorPk)
    .update(h.responderPk)
    .digest()
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n, true)
  return b
}
