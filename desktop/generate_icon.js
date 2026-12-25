'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// 纯 Node.js 内置模块生成 64x64 现代深色圆角 X-Auto-Echo 图标（PNG-in-ICO 格式）
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createPng64() {
  const size = 64;
  const raw = Buffer.alloc(size * (1 + size * 4));

  function setPixel(x, y, r, g, b, a = 255) {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const rowStart = y * (1 + size * 4);
    const idx = rowStart + 1 + x * 4;
    raw[idx] = r;
    raw[idx + 1] = g;
    raw[idx + 2] = b;
    raw[idx + 3] = a;
  }

  for (let y = 0; y < size; y += 1) {
    raw[y * (1 + size * 4)] = 0; // filter type 0
    for (let x = 0; x < size; x += 1) {
      // 圆角矩形蒙版 (r=14)
      const rad = 14;
      const cx = x < rad ? rad : x >= size - rad ? size - 1 - rad : x;
      const cy = y < rad ? rad : y >= size - rad ? size - 1 - rad : y;
      const dist = Math.hypot(x - cx, y - cy);
      if (dist > rad) {
        setPixel(x, y, 0, 0, 0, 0);
        continue;
      }

      // 深空蓝底色 + 霓虹青边框
      let r = 15, g = 23, b = 34;
      if (dist > rad - 2.2 || x <= 2 || x >= size - 3 || y <= 2 || y >= size - 3) {
        r = 29; g = 155; b = 240;
      }

      // 左侧电台圆环（翡翠绿）
      const ringD = Math.hypot(x - 23, y - 32);
      if (ringD >= 7.5 && ringD <= 11.2) {
        r = 0; g = 186; b = 124;
      } else if (ringD <= 3.2) {
        r = 29; g = 155; b = 240;
      }

      // 右侧 X 交叉笔画（纯白）
      if (x >= 35 && x <= 53 && y >= 21 && y <= 43) {
        const nx = (x - 44) / 8;
        const ny = (y - 32) / 10;
        if (Math.abs(nx - ny) < 0.28 || Math.abs(nx + ny) < 0.28) {
          r = 235; g = 240; b = 245;
        }
      }

      setPixel(x, y, r, g, b, 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildIcoFromPng(pngBuf, size = 64) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(1, 4); // count = 1

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12); // offset = 6 + 16

  return Buffer.concat([header, entry, pngBuf]);
}

function main() {
  const outPath = process.argv[2] || path.resolve(__dirname, 'app.ico');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const png = createPng64();
  const ico = buildIcoFromPng(png, 64);
  fs.writeFileSync(outPath, ico);
  console.log(`Generated icon: ${outPath} (${ico.length} bytes)`);
}

if (require.main === module) {
  main();
}
