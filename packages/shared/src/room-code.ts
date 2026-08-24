import { ROOM_CODE_PATTERN } from "./protocol.ts";

const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";

function secureRandomInt(max: number): number {
  if (max <= 0 || max > 0x1_0000_0000) {
    throw new RangeError("max fora do intervalo");
  }
  const entropy = globalThis.crypto;
  if (!entropy?.getRandomValues) {
    throw new Error("crypto.getRandomValues indisponível");
  }
  const cap = 0x1_0000_0000;
  const limit = cap - (cap % max);
  const buf = new Uint32Array(1);
  let value = 0;
  do {
    entropy.getRandomValues(buf);
    value = buf[0]!;
  } while (value >= limit);
  return value % max;
}

function pick(alphabet: string, count: number, randomInt: (max: number) => number): string {
  let out = "";
  for (let i = 0; i < count; i += 1) {
    out += alphabet[randomInt(alphabet.length)]!;
  }
  return out;
}

export function generateRoomCode(randomInt: (max: number) => number = secureRandomInt): string {
  return `${pick(LETTERS, 4, randomInt)}-${pick(DIGITS, 4, randomInt)}`;
}

export function normalizeRoomCode(input: string): string | null {
  const chars = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (chars.length !== 8) return null;
  const code = `${chars.slice(0, 4)}-${chars.slice(4)}`;
  return ROOM_CODE_PATTERN.test(code) ? code : null;
}

export function roomPath(code: string): string {
  return `/room/${code}`;
}
