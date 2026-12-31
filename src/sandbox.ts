/** In-process, pure-computation JavaScript sandbox for my-dsh. */
import vm from 'node:vm'
import { JS_EXEC_MAX_CODE_CHARS, JS_EXEC_MAX_OUTPUT_CHARS, JS_EXEC_TIMEOUT_MS } from './config.ts'

export interface JsExecOptions {
  timeoutMs?: number
  maxOutputChars?: number
}

export interface JsExecResult {
  ok: boolean
  value?: unknown
  logs?: string[]
  truncated?: boolean
  error?: { code: string; message: string }
}

const PRELUDE = [
  "(function () {",
  "  'use strict';",
  "  var __logs = [];",
  "  function __fmt(v) {",
  "    if (typeof v === 'string') return v;",
  "    try { var s = JSON.stringify(v); return s === undefined ? String(v) : s; } catch (e) { return String(v); }",
  "  }",
  "  function __log() { __logs.push(Array.prototype.map.call(arguments, __fmt).join(' ')); }",
  "  var console = { log: __log, info: __log, warn: __log, error: __log, debug: __log };",
  "  function toBytes(value) {",
  "    if (value instanceof Uint8Array) return value;",
  "    if (Array.isArray(value)) return Uint8Array.from(value);",
  "    if (typeof value === 'string') return utf8Encode(value);",
  "    if (value && typeof value.length === 'number') return Uint8Array.from(value);",
  "    throw new Error('expected bytes (Uint8Array or array)');",
  "  }",
  "  function utf8Encode(str) {",
  "    str = String(str);",
  "    var out = [];",
  "    for (var i = 0; i < str.length; i++) {",
  "      var code = str.charCodeAt(i);",
  "      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < str.length) {",
  "        var next = str.charCodeAt(i + 1);",
  "        if (next >= 0xDC00 && next <= 0xDFFF) { code = 0x10000 + ((code - 0xD800) << 10) + (next - 0xDC00); i++; }",
  "      }",
  "      if (code < 0x80) out.push(code);",
  "      else if (code < 0x800) { out.push(0xC0 | (code >> 6), 0x80 | (code & 63)); }",
  "      else if (code < 0x10000) { out.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)); }",
  "      else { out.push(0xF0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)); }",
  "    }",
  "    return new Uint8Array(out);",
  "  }",
  "  function utf8Decode(bytes) {",
  "    bytes = toBytes(bytes);",
  "    var out = '';",
  "    var i = 0;",
  "    while (i < bytes.length) {",
  "      var b = bytes[i++];",
  "      var cp;",
  "      if (b < 0x80) cp = b;",
  "      else if ((b & 0xE0) === 0xC0 && i < bytes.length) cp = ((b & 31) << 6) | (bytes[i++] & 63);",
  "      else if ((b & 0xF0) === 0xE0 && i + 1 < bytes.length) cp = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);",
  "      else if ((b & 0xF8) === 0xF0 && i + 2 < bytes.length) cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);",
  "      else cp = 0xFFFD;",
  "      if (cp >= 0x10000) { cp -= 0x10000; out += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 1023)); }",
  "      else out += String.fromCharCode(cp);",
  "    }",
  "    return out;",
  "  }",
  "  var HEX = '0123456789abcdef';",
  "  function hexEncode(bytes) {",
  "    bytes = toBytes(bytes);",
  "    var out = '';",
  "    for (var i = 0; i < bytes.length; i++) out += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];",
  "    return out;",
  "  }",
  "  function hexDecode(str) {",
  "    var s = String(str).replace(/^0x/i, '').replace(/[\\s:-]+/g, '');",
  "    if (s.length % 2 !== 0) throw new Error('invalid hex');",
  "    var out = new Uint8Array(s.length / 2);",
  "    for (var i = 0; i < out.length; i++) {",
  "      var value = parseInt(s.substr(i * 2, 2), 16);",
  "      if (isNaN(value)) throw new Error('invalid hex');",
  "      out[i] = value;",
  "    }",
  "    return out;",
  "  }",
  "  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';",
  "  function b64encode(bytes) {",
  "    bytes = toBytes(bytes);",
  "    var out = '';",
  "    for (var i = 0; i < bytes.length; i += 3) {",
  "      var b0 = bytes[i], b1 = i + 1 < bytes.length ? bytes[i + 1] : 0, b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;",
  "      var n = (b0 << 16) | (b1 << 8) | b2;",
  "      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? B64[n & 63] : '=');",
  "    }",
  "    return out;",
  "  }",
  "  function b64decode(str) {",
  "    var s = String(str).replace(/\\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');",
  "    while (s.length % 4 !== 0) s += '=';",
  "    var out = [];",
  "    for (var i = 0; i < s.length; i += 4) {",
  "      var c0 = B64.indexOf(s[i]), c1 = B64.indexOf(s[i + 1]);",
  "      var c2 = s[i + 2] === '=' ? -1 : B64.indexOf(s[i + 2]);",
  "      var c3 = s[i + 3] === '=' ? -1 : B64.indexOf(s[i + 3]);",
  "      if (c0 < 0 || c1 < 0 || (s[i + 2] !== '=' && c2 < 0) || (s[i + 3] !== '=' && c3 < 0)) throw new Error('invalid base64');",
  "      out.push((c0 << 2) | (c1 >> 4));",
  "      if (c2 >= 0) { out.push(((c1 & 15) << 4) | (c2 >> 2)); if (c3 >= 0) out.push(((c2 & 3) << 6) | c3); }",
  "    }",
  "    return new Uint8Array(out);",
  "  }",
  "  function bytesToBinary(bytes) { var s = ''; for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); return s; }",
  "  function binaryToBytes(str) { var out = new Uint8Array(str.length); for (var i = 0; i < str.length; i++) { var c = str.charCodeAt(i); if (c > 255) throw new Error('invalid binary character'); out[i] = c; } return out; }",
  "  function atob(s) { return bytesToBinary(b64decode(String(s))); }",
  "  function btoa(s) { return b64encode(binaryToBytes(String(s))); }",
  "  var B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';",
  "  function base32Encode(bytes) {",
  "    bytes = toBytes(bytes);",
  "    var bits = 0, value = 0, out = '';",
  "    for (var i = 0; i < bytes.length; i++) {",
  "      value = (value << 8) | bytes[i];",
  "      bits += 8;",
  "      while (bits >= 5) { out += B32[(value >> (bits - 5)) & 31]; bits -= 5; }",
  "      if (bits > 0) value &= (1 << bits) - 1; else value = 0;",
  "    }",
  "    if (bits > 0) out += B32[(value << (5 - bits)) & 31];",
  "    while (out.length % 8 !== 0) out += '=';",
  "    return out;",
  "  }",
  "  function base32Decode(str) {",
  "    var s = String(str).toUpperCase().replace(/\\s+/g, '').replace(/=+$/, '');",
  "    var bits = 0, value = 0, out = [];",
  "    for (var i = 0; i < s.length; i++) {",
  "      var idx = B32.indexOf(s[i]);",
  "      if (idx < 0) throw new Error('invalid base32');",
  "      value = (value << 5) | idx;",
  "      bits += 5;",
  "      if (bits >= 8) { out.push((value >> (bits - 8)) & 255); bits -= 8; }",
  "      if (bits > 0) value &= (1 << bits) - 1; else value = 0;",
  "    }",
  "    return new Uint8Array(out);",
  "  }",
  "  var B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';",
  "  function base58Encode(bytes) {",
  "    bytes = toBytes(bytes);",
  "    var zeros = 0;",
  "    while (zeros < bytes.length && bytes[zeros] === 0) zeros++;",
  "    var digits = [];",
  "    for (var i = zeros; i < bytes.length; i++) {",
  "      var carry = bytes[i];",
  "      for (var j = 0; j < digits.length; j++) { carry += digits[j] * 256; digits[j] = carry % 58; carry = Math.floor(carry / 58); }",
  "      while (carry > 0) { digits.push(carry % 58); carry = Math.floor(carry / 58); }",
  "    }",
  "    var out = '';",
  "    for (var z = 0; z < zeros; z++) out += '1';",
  "    for (var d = digits.length - 1; d >= 0; d--) out += B58[digits[d]];",
  "    return out;",
  "  }",
  "  function base58Decode(str) {",
  "    var s = String(str).replace(/\\s+/g, '');",
  "    if (s === '') return new Uint8Array(0);",
  "    var bytes = [];",
  "    for (var i = 0; i < s.length; i++) {",
  "      var idx = B58.indexOf(s[i]);",
  "      if (idx < 0) throw new Error('invalid base58');",
  "      var carry = idx;",
  "      for (var j = 0; j < bytes.length; j++) { carry += bytes[j] * 58; bytes[j] = carry & 255; carry = carry >> 8; }",
  "      while (carry > 0) { bytes.push(carry & 255); carry >>= 8; }",
  "    }",
  "    var zeros = 0;",
  "    while (zeros < s.length && s[zeros] === '1') zeros++;",
  "    var out = new Uint8Array(zeros + bytes.length);",
  "    for (var k = 0; k < bytes.length; k++) out[zeros + bytes.length - 1 - k] = bytes[k];",
  "    return out;",
  "  }",
  "  var MORSE = { A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-', Y: '-.--', Z: '--..', '0': '-----', '1': '.----', '2': '..---', '3': '...--', '4': '....-', '5': '.....', '6': '-....', '7': '--...', '8': '---..', '9': '----.' };",
  "  var MORSE_REV = {};",
  "  for (var morseKey in MORSE) MORSE_REV[MORSE[morseKey]] = morseKey;",
  "  function morseEncode(text) {",
  "    return String(text).toUpperCase().split(/\\s+/).map(function (word) {",
  "      return word.split('').map(function (ch) { return MORSE[ch] || ''; }).filter(Boolean).join(' ');",
  "    }).filter(Boolean).join(' / ');",
  "  }",
  "  function morseDecode(code) {",
  "    return String(code).trim().split(/\\s*\\/\\s*/).map(function (word) {",
  "      return word.trim().split(/\\s+/).map(function (token) { return MORSE_REV[token] || '?'; }).join('');",
  "    }).join(' ');",
  "  }",
  "  function inflateRaw(input, maxOutput) {",
  "    var data = toBytes(input);",
  "    var limit = maxOutput || 4 * 1024 * 1024;",
  "    var pos = 0, bitBuf = 0, bitCnt = 0;",
  "    function readBit() {",
  "      if (bitCnt === 0) { if (pos >= data.length) throw new Error('unexpected end of compressed data'); bitBuf = data[pos++]; bitCnt = 8; }",
  "      var bit = bitBuf & 1; bitBuf >>= 1; bitCnt--; return bit;",
  "    }",
  "    function readBits(n) { var value = 0; for (var i = 0; i < n; i++) value |= readBit() << i; return value; }",
  "    function buildTree(lengths) {",
  "      var maxBits = 0;",
  "      for (var i = 0; i < lengths.length; i++) if (lengths[i] > maxBits) maxBits = lengths[i];",
  "      var blCount = new Array(maxBits + 1).fill(0);",
  "      for (var j = 0; j < lengths.length; j++) if (lengths[j] > 0) blCount[lengths[j]]++;",
  "      var nextCode = new Array(maxBits + 1).fill(0);",
  "      var code = 0;",
  "      for (var bits = 1; bits <= maxBits; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }",
  "      var table = {};",
  "      for (var sym = 0; sym < lengths.length; sym++) {",
  "        var len = lengths[sym];",
  "        if (len === 0) continue;",
  "        table[len + ':' + nextCode[len]] = sym;",
  "        nextCode[len]++;",
  "      }",
  "      return { table: table, maxBits: maxBits };",
  "    }",
  "    function decodeSymbol(tree) {",
  "      var code = 0;",
  "      for (var len = 1; len <= tree.maxBits; len++) {",
  "        code = (code << 1) | readBit();",
  "        var sym = tree.table[len + ':' + code];",
  "        if (sym !== undefined) return sym;",
  "      }",
  "      throw new Error('invalid huffman code');",
  "    }",
  "    function fixedTrees() {",
  "      var lit = new Array(288);",
  "      for (var a = 0; a <= 143; a++) lit[a] = 8;",
  "      for (var b = 144; b <= 255; b++) lit[b] = 9;",
  "      for (var c = 256; c <= 279; c++) lit[c] = 7;",
  "      for (var d = 280; d <= 287; d++) lit[d] = 8;",
  "      return { lit: buildTree(lit), dist: buildTree(new Array(32).fill(5)) };",
  "    }",
  "    function dynamicTrees() {",
  "      var hlit = readBits(5) + 257;",
  "      var hdist = readBits(5) + 1;",
  "      var hclen = readBits(4) + 4;",
  "      var order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];",
  "      var codeLengths = new Array(19).fill(0);",
  "      for (var i = 0; i < hclen; i++) codeLengths[order[i]] = readBits(3);",
  "      var codeTree = buildTree(codeLengths);",
  "      var lengths = [];",
  "      while (lengths.length < hlit + hdist) {",
  "        var sym = decodeSymbol(codeTree);",
  "        if (sym < 16) lengths.push(sym);",
  "        else if (sym === 16) { var prev = lengths[lengths.length - 1]; var rep = 3 + readBits(2); for (var r = 0; r < rep; r++) lengths.push(prev); }",
  "        else if (sym === 17) { var rep17 = 3 + readBits(3); for (var r17 = 0; r17 < rep17; r17++) lengths.push(0); }",
  "        else if (sym === 18) { var rep18 = 11 + readBits(7); for (var r18 = 0; r18 < rep18; r18++) lengths.push(0); }",
  "        else throw new Error('invalid code length symbol');",
  "      }",
  "      return { lit: buildTree(lengths.slice(0, hlit)), dist: buildTree(lengths.slice(hlit, hlit + hdist)) };",
  "    }",
  "    var lengthBase = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];",
  "    var lengthExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];",
  "    var distBase = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];",
  "    var distExtra = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];",
  "    var out = [];",
  "    var final = 0;",
  "    while (!final) {",
  "      final = readBit();",
  "      var type = readBits(2);",
  "      if (type === 0) {",
  "        bitCnt = 0; bitBuf = 0;",
  "        if (pos + 4 > data.length) throw new Error('truncated stored block');",
  "        var len = data[pos] | (data[pos + 1] << 8);",
  "        var nlen = data[pos + 2] | (data[pos + 3] << 8);",
  "        pos += 4;",
  "        if ((len ^ 0xFFFF) !== nlen) throw new Error('invalid stored block length');",
  "        if (pos + len > data.length) throw new Error('truncated stored block data');",
  "        for (var s = 0; s < len; s++) out.push(data[pos++]);",
  "      } else if (type === 1 || type === 2) {",
  "        var trees = type === 1 ? fixedTrees() : dynamicTrees();",
  "        while (true) {",
  "          var sym = decodeSymbol(trees.lit);",
  "          if (sym < 256) out.push(sym);",
  "          else if (sym === 256) break;",
  "          else {",
  "            var idx = sym - 257;",
  "            if (idx < 0 || idx >= lengthBase.length) throw new Error('invalid length symbol');",
  "            var length = lengthBase[idx] + readBits(lengthExtra[idx]);",
  "            var dsym = decodeSymbol(trees.dist);",
  "            if (dsym < 0 || dsym >= distBase.length) throw new Error('invalid distance symbol');",
  "            var dist = distBase[dsym] + readBits(distExtra[dsym]);",
  "            if (dist > out.length) throw new Error('invalid distance');",
  "            for (var copy = 0; copy < length; copy++) out.push(out[out.length - dist]);",
  "          }",
  "          if (out.length > limit) throw new Error('inflated output exceeds limit');",
  "        }",
  "      } else throw new Error('invalid block type');",
  "    }",
  "    return new Uint8Array(out);",
  "  }",
  "  function gunzip(input) {",
  "    var b = toBytes(input);",
  "    if (b.length < 18 || b[0] !== 0x1f || b[1] !== 0x8b) throw new Error('invalid gzip header');",
  "    if (b[2] !== 8) throw new Error('unsupported gzip compression method');",
  "    var flags = b[3];",
  "    var p = 10;",
  "    if (flags & 4) { var xlen = b[p] | (b[p + 1] << 8); p += 2 + xlen; }",
  "    if (flags & 8) { while (p < b.length && b[p] !== 0) p++; p++; }",
  "    if (flags & 16) { while (p < b.length && b[p] !== 0) p++; p++; }",
  "    if (flags & 2) p += 2;",
  "    return inflateRaw(b.subarray(p, b.length - 8));",
  "  }",
  "  function unzlib(input) {",
  "    var b = toBytes(input);",
  "    if (b.length < 6) throw new Error('invalid zlib data');",
  "    if ((b[0] & 15) !== 8) throw new Error('unsupported zlib compression method');",
  "    var p = 2;",
  "    if (b[1] & 32) p += 4;",
  "    return inflateRaw(b.subarray(p, b.length - 4));",
  "  }",
  "  function TextEncoder() {}",
  "  TextEncoder.prototype.encode = function (str) { return utf8Encode(str); };",
  "  TextEncoder.prototype.encodeInto = function (str, dest) {",
  "    var bytes = utf8Encode(str);",
  "    var count = Math.min(bytes.length, dest.length);",
  "    for (var i = 0; i < count; i++) dest[i] = bytes[i];",
  "    return { read: str.length, written: count };",
  "  };",
  "  function TextDecoder(label, options) {",
  "    if (!(this instanceof TextDecoder)) return new TextDecoder(label, options);",
  "    this.encoding = 'utf-8'; this.fatal = false; this.ignoreBOM = false;",
  "  }",
  "  TextDecoder.prototype.decode = function (input) {",
  "    if (input === undefined || input === null) return '';",
  "    if (input instanceof ArrayBuffer) return utf8Decode(new Uint8Array(input));",
  "    if (ArrayBuffer.isView(input)) return utf8Decode(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));",
  "    return utf8Decode(input);",
  "  };",
  "  globalThis.__logs = __logs;",
  "  globalThis.__fmt = __fmt;",
  "  globalThis.console = console;",
  "  globalThis.atob = atob; globalThis.btoa = btoa;",
  "  globalThis.TextEncoder = TextEncoder; globalThis.TextDecoder = TextDecoder;",
  "  globalThis.utf8Encode = utf8Encode; globalThis.utf8Decode = utf8Decode;",
  "  globalThis.hexEncode = hexEncode; globalThis.hexDecode = hexDecode;",
  "  globalThis.b64encode = b64encode; globalThis.b64decode = b64decode;",
  "  globalThis.base32Encode = base32Encode; globalThis.base32Decode = base32Decode;",
  "  globalThis.base58Encode = base58Encode; globalThis.base58Decode = base58Decode;",
  "  globalThis.morseEncode = morseEncode; globalThis.morseDecode = morseDecode;",
  "  globalThis.inflateRaw = inflateRaw; globalThis.gunzip = gunzip; globalThis.unzlib = unzlib;",
  "})();",
].join('\n')

const preludeScript = new vm.Script(PRELUDE, { filename: 'my-dsh-sandbox-prelude.js' })

function clipText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Reject dynamic import syntax before vm execution; vm import callbacks crash without experimental flags. */
function containsImportKeyword(code: string): boolean {
  let index = 0
  const isIdent = (char: string | undefined): boolean => char !== undefined && /[A-Za-z0-9_$]/u.test(char)
  while (index < code.length) {
    const char = code[index]!
    if (char === '/' && code[index + 1] === '/') {
      index += 2
      while (index < code.length && code[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && code[index + 1] === '*') {
      index += 2
      while (index < code.length && !(code[index] === '*' && code[index + 1] === '/')) index += 1
      index += 2
      continue
    }
    if (char === '\'' || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < code.length) {
        if (code[index] === '\\') { index += 2; continue }
        if (quote === '`' && code[index] === '$' && code[index + 1] === '{') {
          index += 2
          let depth = 1
          const start = index
          while (index < code.length && depth > 0) {
            if (code[index] === '{') depth += 1
            else if (code[index] === '}') depth -= 1
            index += 1
          }
          if (containsImportKeyword(code.slice(start, index - 1))) return true
          continue
        }
        if (code[index] === quote) { index += 1; break }
        index += 1
      }
      continue
    }
    if (isIdent(char) && !isIdent(code[index - 1])) {
      let end = index + 1
      while (end < code.length && isIdent(code[end])) end += 1
      const token = code.slice(index, end)
      if (token === 'import') return true
      index = end
      continue
    }
    index += 1
  }
  return false
}

/** Execute pure JavaScript in a fresh isolated vm context; no host objects cross the boundary. */
export function runJs(code: string, options: JsExecOptions = {}): JsExecResult {
  if (typeof code !== 'string' || code.trim() === '') return { ok: false, error: { code: 'INVALID_INPUT', message: 'code must be a non-empty string' } }
  if (code.length > JS_EXEC_MAX_CODE_CHARS) return { ok: false, error: { code: 'INPUT_TOO_LARGE', message: `code exceeds ${JS_EXEC_MAX_CODE_CHARS} characters` } }
  if (containsImportKeyword(code)) return { ok: false, error: { code: 'JS_EXEC_DISALLOWED', message: 'import is not allowed in the sandbox' } }
  const timeout = Math.max(50, Math.min(options.timeoutMs ?? JS_EXEC_TIMEOUT_MS, 5_000))
  const maxOut = Math.max(256, Math.min(options.maxOutputChars ?? JS_EXEC_MAX_OUTPUT_CHARS, 64_000))
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
  try {
    preludeScript.runInContext(context, { timeout: 1_000 })
  } catch (error) {
    return { ok: false, error: { code: 'JS_EXEC_ERROR', message: `sandbox prelude failed: ${clipText(errorMessage(error), 500)}` } }
  }
  const wrapped = [
    "(function () {",
    "  'use strict';",
    "  var __stringify = JSON.stringify;",
    "  var __value;",
    "  var __threw = false;",
    "  try {",
    "    __value = (function () {",
    "      'use strict';",
    code,
    "    }).call(undefined);",
    "  } catch (__e) {",
    "    __threw = true;",
    "    __value = (__e && __e.stack) ? String(__e.stack) : String(__e);",
    "  }",
    "  var __serialized;",
    "  try { __serialized = __stringify(__value === undefined ? null : __value); } catch (__e2) { __serialized = __stringify(String(__value)); }",
    "  return __stringify({ ok: !__threw, value: __serialized, logs: globalThis.__logs, error: __threw ? String(__value) : null });",
    "})()",
  ].join('\n')
  let raw: unknown
  try {
    const script = new vm.Script(wrapped, { filename: 'my-dsh-js-exec.js' })
    raw = script.runInContext(context, { timeout })
  } catch (error) {
    const codeValue = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : ''
    if (codeValue === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /timed out/iu.test(errorMessage(error))) {
      return { ok: false, error: { code: 'JS_EXEC_TIMEOUT', message: `code exceeded ${timeout} ms and was terminated` } }
    }
    return { ok: false, error: { code: 'JS_EXEC_ERROR', message: clipText(errorMessage(error), 2_000) } }
  }
  if (typeof raw !== 'string') return { ok: false, error: { code: 'JS_EXEC_ERROR', message: 'sandbox returned a non-string result' } }
  let parsed: { ok?: unknown; value?: unknown; logs?: unknown; error?: unknown }
  try { parsed = JSON.parse(raw) as { ok?: unknown; value?: unknown; logs?: unknown; error?: unknown } } catch {
    return { ok: false, error: { code: 'JS_EXEC_ERROR', message: 'sandbox result was not valid JSON' } }
  }
  if (parsed.ok !== true) return { ok: false, error: { code: 'JS_EXEC_ERROR', message: clipText(String(parsed.error ?? 'code threw an error'), 2_000) } }
  const rawValue = typeof parsed.value === 'string' ? parsed.value : 'null'
  let value: unknown
  let truncated = false
  if (rawValue.length > maxOut) {
    value = `${rawValue.slice(0, maxOut)}…[truncated]`
    truncated = true
  } else {
    try { value = JSON.parse(rawValue) } catch { value = rawValue }
  }
  const logs = Array.isArray(parsed.logs) ? parsed.logs.map(item => clipText(String(item), maxOut)).slice(-50) : []
  if (logs.join('\n').length > maxOut) truncated = true
  return { ok: true, value, logs, truncated }
}

export { clipText }
