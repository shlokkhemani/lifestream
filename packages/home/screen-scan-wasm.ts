export const DIM = 512;
export const ROW_BYTES = DIM + 4;

const PAGE = 65536;

export interface ScanLayout {
  readonly ask: number;
  readonly out: number;
  readonly rows: number;
  readonly pages: number;
}

export function checkDim(dim: number): void {
  if (!Number.isInteger(dim) || dim <= 0 || dim % 16 !== 0) {
    throw new Error(`vector dimensions must be a positive multiple of 16, not ${dim}`);
  }
}

export function rowBytesOf(dim: number): number {
  checkDim(dim);
  return dim + 4;
}

export function sketchBytesOf(dim: number): number {
  checkDim(dim);
  return dim / 8;
}

export function sketchRowBytesOf(dim: number): number {
  return 4 + sketchBytesOf(dim);
}

export function scanLayout(rows: number, dim = DIM): ScanLayout {
  const rowBytes = rowBytesOf(dim);
  const ask = 0;
  const out = dim * 4;
  const start = out + rows * 4;
  return { ask, out, rows: start, pages: Math.ceil((start + rows * rowBytes) / PAGE) };
}

export function sketchScanLayout(rows: number, dim = DIM): ScanLayout {
  const sketchBytes = sketchBytesOf(dim);
  const rowBytes = sketchRowBytesOf(dim);
  const ask = 0;
  const out = Math.ceil(sketchBytes / 16) * 16;
  const start = out + rows * 4;
  return { ask, out, rows: start, pages: Math.ceil((start + rows * rowBytes) / PAGE) };
}

export function scanModuleBytes(pages: number, dim = DIM): Uint8Array {
  const rowBytes = rowBytesOf(dim);
  const $rows = 0, $n = 1, $ask = 2, $out = 3, $end = 4, $q = 5, $qend = 6, $a = 7, $b = 8, $c = 9, $d = 10, $x = 11, $w = 12;
  const get = (local: number) => [0x20, local];
  const set = (local: number) => [0x21, local];
  const tee = (local: number) => [0x22, local];
  const i32 = (value: number) => [0x41, ...sleb(value)];
  const simd = (op: number, ...rest: number[]) => [0xfd, ...uleb(op), ...rest];
  const load = (offset: number) => simd(0x00, 0, ...uleb(offset));
  const zero = simd(0x0c, ...new Array<number>(16).fill(0));
  const [I8_LOW, I8_HIGH, I16_LOW, I16_HIGH, F_ADD, F_MUL, CONVERT, EXTRACT] = [0x87, 0x88, 0xa7, 0xa8, 0xe4, 0xe6, 0xfa, 0x1f];
  const sum = (acc: number, half: number, offset: number) => [
    ...get(acc), ...get($w), ...simd(half), ...simd(CONVERT), ...get($q), ...load(offset), ...simd(F_MUL), ...simd(F_ADD), ...set(acc),
  ];
  const body = [
    ...get($n), 0x45, 0x04, 0x40, 0x0f, 0x0b,
    ...get($rows), ...get($n), ...i32(rowBytes), 0x6c, 0x6a, ...set($end),
    ...get($ask), ...i32(dim * 4), 0x6a, ...set($qend),
    0x03, 0x40,
    ...zero, ...set($a), ...zero, ...set($b), ...zero, ...set($c), ...zero, ...set($d),
    ...get($ask), ...set($q),
    0x03, 0x40,
    ...get($rows), ...load(0), ...set($x),
    ...get($x), ...simd(I8_LOW), ...set($w),
    ...sum($a, I16_LOW, 0), ...sum($b, I16_HIGH, 16),
    ...get($x), ...simd(I8_HIGH), ...set($w),
    ...sum($c, I16_LOW, 32), ...sum($d, I16_HIGH, 48),
    ...get($rows), ...i32(16), 0x6a, ...set($rows),
    ...get($q), ...i32(64), 0x6a, ...tee($q), ...get($qend), 0x49, 0x0d, 0,
    0x0b,
    ...get($a), ...get($b), ...simd(F_ADD), ...get($c), ...get($d), ...simd(F_ADD), ...simd(F_ADD), ...set($a),
    ...get($out),
    ...get($a), ...simd(EXTRACT, 0), ...get($a), ...simd(EXTRACT, 1), 0x92, ...get($a), ...simd(EXTRACT, 2), ...get($a), ...simd(EXTRACT, 3), 0x92, 0x92,
    ...get($rows), 0x2a, 2, 0,
    0x94, 0x38, 2, 0,
    ...get($out), ...i32(4), 0x6a, ...set($out),
    ...get($rows), ...i32(4), 0x6a, ...tee($rows), ...get($end), 0x49, 0x0d, 0,
    0x0b,
    0x0b,
  ];
  return moduleOf(pages, [2, 3, 0x7f, 6, 0x7b], body);
}

export function sketchScanModuleBytes(pages: number, dim = DIM): Uint8Array {
  const sketchBytes = sketchBytesOf(dim);
  const rowBytes = sketchRowBytesOf(dim);
  const fullBytes = Math.floor(sketchBytes / 16) * 16;
  const remBytes = sketchBytes - fullBytes;
  const $rows = 0, $n = 1, $ask = 2, $out = 3, $end = 4, $p = 5, $q = 6, $qend = 7, $diff = 8, $acc = 9;
  const get = (local: number) => [0x20, local];
  const set = (local: number) => [0x21, local];
  const tee = (local: number) => [0x22, local];
  const i32 = (value: number) => [0x41, ...sleb(value)];
  const simd = (op: number, ...rest: number[]) => [0xfd, ...uleb(op), ...rest];
  const load = (offset: number) => simd(0x00, 0, ...uleb(offset));
  const zero = simd(0x0c, ...new Array<number>(16).fill(0));
  const [V_XOR, I8_POPCNT, I16_EXTADD_U, I32_EXTADD_U, I32_ADD, I32_EXTRACT] = [0x51, 0x62, 0x7d, 0x7f, 0xae, 0x1b];
  const simdLoop = fullBytes === 0
    ? [...i32(0), ...set($diff)]
    : [
      ...zero, ...set($acc),
      0x03, 0x40,
      ...get($acc),
      ...get($p), ...load(0),
      ...get($q), ...load(0),
      ...simd(V_XOR),
      ...simd(I8_POPCNT),
      ...simd(I16_EXTADD_U),
      ...simd(I32_EXTADD_U),
      ...simd(I32_ADD),
      ...set($acc),
      ...get($p), ...i32(16), 0x6a, ...set($p),
      ...get($q), ...i32(16), 0x6a, ...tee($q), ...get($qend), 0x49, 0x0d, 0,
      0x0b,
      ...get($acc), ...simd(I32_EXTRACT, 0),
      ...get($acc), ...simd(I32_EXTRACT, 1), 0x6a,
      ...get($acc), ...simd(I32_EXTRACT, 2),
      ...get($acc), ...simd(I32_EXTRACT, 3), 0x6a,
      0x6a, ...set($diff),
    ];
  const tail: number[] = [];
  for (let offset = 0; offset < remBytes; offset += 2) {
    tail.push(
      ...get($diff),
      ...get($p), 0x2f, 0, ...uleb(offset),
      ...get($q), 0x2f, 0, ...uleb(offset),
      0x73, 0x69, 0x6a,
      ...set($diff),
    );
  }
  const body = [
    ...get($n), 0x45, 0x04, 0x40, 0x0f, 0x0b,
    ...get($rows), ...get($n), ...i32(rowBytes), 0x6c, 0x6a, ...set($end),
    ...get($ask), ...i32(fullBytes), 0x6a, ...set($qend),
    0x03, 0x40,
    ...get($rows), ...i32(4), 0x6a, ...set($p),
    ...get($ask), ...set($q),
    ...simdLoop,
    ...tail,
    ...get($out),
    ...i32(dim),
    ...get($diff), ...i32(1), 0x74,
    0x6b,
    0xb2,
    ...f32(1 / dim),
    0x94,
    0x38, 2, 0,
    ...get($out), ...i32(4), 0x6a, ...set($out),
    ...get($rows), ...i32(rowBytes), 0x6a, ...tee($rows), ...get($end), 0x49, 0x0d, 0,
    0x0b,
    0x0b,
  ];
  return moduleOf(pages, [2, 5, 0x7f, 1, 0x7b], body);
}

function moduleOf(pages: number, locals: number[], body: number[]): Uint8Array {
  const fn = [...locals, ...body];
  const name = (text: string) => [...uleb(text.length), ...Buffer.from(text, "ascii")];
  const section = (id: number, content: number[]) => [id, ...uleb(content.length), ...content];
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [1, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 0]),
    ...section(3, [1, 0]),
    ...section(5, [1, 0x00, ...uleb(pages)]),
    ...section(7, [2, ...name("memory"), 0x02, 0, ...name("scan"), 0x00, 0]),
    ...section(10, [1, ...uleb(fn.length), ...fn]),
  ]);
}

function f32(value: number): number[] {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, value, true);
  return [0x43, ...new Uint8Array(buf)];
}

function uleb(value: number): number[] {
  const out: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value !== 0) byte |= 0x80;
    out.push(byte);
  } while (value !== 0);
  return out;
}

function sleb(value: number): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = value & 0x7f;
    value >>= 7;
    if ((value === 0 && (byte & 0x40) === 0) || (value === -1 && (byte & 0x40) !== 0)) return [...out, byte];
    out.push(byte | 0x80);
  }
}
