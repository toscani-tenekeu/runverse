// Just enough ustar to move a few files in and out of a container with Docker's archive API.

export interface TarEntry { name: string; type: 'file' | 'dir'; data: Buffer; mode?: number }

function header(name: string, size: number, type: 'file' | 'dir', mode: number, uid: number, gid: number) {
  const h = Buffer.alloc(512);
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 154);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  const put = (s: string, at: number, len: number) => h.write(s, at, len, 'utf8');
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8);
  put(oct(uid, 8), 108, 8);
  put(oct(gid, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(Date.now() / 1000), 12), 136, 12);
  h.fill(' ', 148, 156);
  put(type === 'dir' ? '5' : '0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

export function pack(entries: TarEntry[], uid = 0, gid = 0): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = e.type === 'dir' ? Buffer.alloc(0) : e.data;
    parts.push(header(e.name, data.length, e.type, e.mode ?? (e.type === 'dir' ? 0o755 : 0o644), uid, gid), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function unpack(tar: Buffer): TarEntry[] {
  const out: TarEntry[] = [];
  let longName: string | null = null;
  for (let i = 0; i + 512 <= tar.length;) {
    const h = tar.subarray(i, i + 512);
    if (h.every(b => b === 0)) break;
    const str = (at: number, len: number) => h.subarray(at, at + len).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 12).trim() || '0', 8);
    const flag = str(156, 1);
    const prefix = str(345, 155);
    let name = longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    longName = null;
    const data = tar.subarray(i + 512, i + 512 + size);
    i += 512 + Math.ceil(size / 512) * 512;
    if (flag === 'L') { longName = data.toString('utf8').replace(/\0.*$/s, ''); continue; } // GNU long name
    if (flag === 'x' || flag === 'g') continue; // pax headers
    name = name.replace(/^\.\//, '');
    if (flag === '5') out.push({ name: name.replace(/\/$/, ''), type: 'dir', data: Buffer.alloc(0) });
    else if (flag === '0' || flag === '' || flag === '7') out.push({ name, type: 'file', data: Buffer.from(data) });
  }
  return out;
}
