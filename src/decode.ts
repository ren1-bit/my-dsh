/** Pure-local encoding and simple cipher helpers. All inputs/outputs are length-limited. */

export class DecodeError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const MAX_INPUT_CHARS = 16_384
const MAX_OUTPUT_CHARS = 32_768
const MAX_KEY_BYTES = 256

/**
 * Compact classical-cipher feature checklist returned by decode/decrypt.
 * The model uses these signatures to choose a family and brute-force it in js_exec.
 */
export const CLASSICAL_CIPHER_GUIDE: readonly { family: string; signals: string; brute_force: string }[] = [
  { family: 'Base64/Base32/Base58/Base85/Hex/URL', signals: 'A-Za-z0-9+/=, = padding, 2-7, 0-9A-F, %XX, ASCII85 punctuation', brute_force: 'Try each encoding; unwrap nested layers by re-running detection on decoded text.' },
  { family: 'ROT13 / Caesar', signals: 'Only letters, spaces preserved, single alphabet shift', brute_force: 'Enumerate all 25 shifts; score English/Chinese pinyin/flag patterns.' },
  { family: 'Vigenere', signals: 'Letters only, non-uniform letter frequencies, repeating key length', brute_force: 'Try known keys, dictionary keys, or Kasiski/IOC key lengths; score each plaintext.' },
  { family: 'Morse', signals: 'Dots, dashes, spaces, slashes or separators', brute_force: 'Normalize separators; decode A-Z/0-9; try reversing or swapping dot/dash.' },
  { family: 'Bacon', signals: 'Only A/B or two-symbol groups, length multiple of 5', brute_force: 'Split into groups of 5; map A=0/B=1; try both symbol mappings.' },
  { family: 'Rail fence / Columnar transposition', signals: 'Same letter multiset as plaintext, scrambled order, no substitution', brute_force: 'Enumerate rail counts or column key lengths/permutations; score readability.' },
  { family: 'Affine / Atbash', signals: 'Letters only, monoalphabetic substitution', brute_force: 'Try Atbash plus all 312 affine (a,b) pairs with gcd(a,26)=1.' },
  { family: 'Single-byte / repeating-key XOR', signals: 'Hex/base64/raw bytes, high non-printable ratio, key-length patterns', brute_force: 'Try all 256 single bytes; for repeating keys try key lengths 1-16 and score printable/flag candidates.' },
]

export const CIPHER_CHECKLIST = CLASSICAL_CIPHER_GUIDE.map(item => `${item.family}: ${item.signals} => ${item.brute_force}`)

function limit(value: string): string {
  if (value.length > MAX_OUTPUT_CHARS) throw new DecodeError('OUTPUT_TOO_LARGE', `result exceeds ${MAX_OUTPUT_CHARS} characters`)
  return value
}

function checkedInput(input: unknown): string {
  if (typeof input !== 'string') throw new DecodeError('INVALID_INPUT', 'input must be a string')
  if (input.length === 0) throw new DecodeError('INVALID_INPUT', 'input must not be empty')
  if (input.length > MAX_INPUT_CHARS) throw new DecodeError('INPUT_TOO_LARGE', `input exceeds ${MAX_INPUT_CHARS} characters`)
  return input
}

function rot(text: string, shift: number): string {
  const normalized = ((shift % 26) + 26) % 26
  return Array.from(text, char => {
    const code = char.codePointAt(0) ?? 0
    if (code >= 65 && code <= 90) return String.fromCharCode(65 + ((code - 65 + normalized) % 26))
    if (code >= 97 && code <= 122) return String.fromCharCode(97 + ((code - 97 + normalized) % 26))
    return char
  }).join('')
}

/** Decode base64/hex/URL or apply ROT13/Caesar. */
export function decodeLocal(operation: unknown, inputValue: unknown, shiftValue?: unknown): string {
  const input = checkedInput(inputValue)
  switch (operation) {
    case 'base64_encode':
      return limit(Buffer.from(input, 'utf8').toString('base64'))
    case 'hex_encode':
      return limit(Buffer.from(input, 'utf8').toString('hex'))
    case 'url_encode':
      return limit(encodeURIComponent(input))
    case 'base64':
    case 'base64_decode': {
      const compact = input.replace(/\s+/gu, '').replace(/-/gu, '+').replace(/_/gu, '/')
      if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(compact) || compact.length % 4 === 1) throw new DecodeError('INVALID_BASE64', 'input is not valid base64')
      const padded = compact.padEnd(Math.ceil(compact.length / 4) * 4, '=')
      return limit(Buffer.from(padded, 'base64').toString('utf8'))
    }
    case 'hex':
    case 'hex_decode': {
      const compact = input.trim().replace(/^0x/iu, '').replace(/[\s:-]+/gu, '')
      if (compact.length === 0 || compact.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(compact)) throw new DecodeError('INVALID_HEX', 'input is not valid even-length hexadecimal')
      return limit(Buffer.from(compact, 'hex').toString('utf8'))
    }
    case 'url':
    case 'url_decode': {
      try { return limit(decodeURIComponent(input.replace(/\+/gu, ' '))) } catch { throw new DecodeError('INVALID_URL_ENCODING', 'input contains invalid percent encoding') }
    }
    case 'rot13':
      return limit(rot(input, 13))
    case 'caesar': {
      const shift = shiftValue === undefined ? 13 : shiftValue
      if (typeof shift !== 'number' || !Number.isFinite(shift)) throw new DecodeError('INVALID_SHIFT', 'shift must be a finite number')
      return limit(rot(input, Math.trunc(shift)))
    }
    default:
      throw new DecodeError('UNSUPPORTED_OPERATION', 'operation must be base64/base64_decode/base64_encode, hex/hex_decode/hex_encode, url/url_decode/url_encode, rot13, or caesar')
  }
}

/** Decrypt repeating-key XOR input carried as UTF-8 text, hex or base64. */
export function decryptXor(inputValue: unknown, keyValue: unknown, encodingValue?: unknown): { result: string; encoding: 'utf8' | 'hex' } {
  const input = checkedInput(inputValue)
  if (typeof keyValue !== 'string' || keyValue.length === 0) throw new DecodeError('INVALID_KEY', 'key must be a non-empty string')
  const key = Buffer.from(keyValue, 'utf8')
  if (key.byteLength > MAX_KEY_BYTES) throw new DecodeError('KEY_TOO_LARGE', `key exceeds ${MAX_KEY_BYTES} bytes`)
  const encoding = encodingValue ?? 'utf8'
  let bytes: Buffer
  if (encoding === 'utf8') bytes = Buffer.from(input, 'utf8')
  else if (encoding === 'hex') {
    const compact = input.trim().replace(/^0x/iu, '').replace(/\s+/gu, '')
    if (compact.length === 0 || compact.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(compact)) throw new DecodeError('INVALID_HEX', 'input is not valid hexadecimal ciphertext')
    bytes = Buffer.from(compact, 'hex')
  } else if (encoding === 'base64') {
    const compact = input.replace(/\s+/gu, '')
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(compact) || compact.length % 4 === 1) throw new DecodeError('INVALID_BASE64', 'input is not valid base64 ciphertext')
    bytes = Buffer.from(compact.padEnd(Math.ceil(compact.length / 4) * 4, '='), 'base64')
  } else {
    throw new DecodeError('UNSUPPORTED_ENCODING', 'encoding must be utf8, hex, or base64')
  }
  const output = Buffer.alloc(bytes.byteLength)
  for (let i = 0; i < bytes.byteLength; i += 1) output[i] = bytes[i]! ^ key[i % key.byteLength]!
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(output)
    if (!text.includes('\u0000')) return { result: limit(text), encoding: 'utf8' }
  } catch { /* not printable UTF-8; return hex below */ }
  const hex = output.toString('hex')
  if (hex.length > MAX_OUTPUT_CHARS) throw new DecodeError('OUTPUT_TOO_LARGE', `result exceeds ${MAX_OUTPUT_CHARS} characters`)
  return { result: hex, encoding: 'hex' }
}
