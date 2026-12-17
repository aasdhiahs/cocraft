/** 生成应用图标：build/icon.png + build/icon.ico（256×256，纯 Node 绘制，无外部依赖） */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT_DIR = path.join(__dirname, '..', 'build');
const SIZE = 256;
const SS = 3; // 3x3 超采样抗锯齿

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function mix(a, b, t) { return a.map((v, i) => v + (b[i] - v) * t); }
function blend(out, rgb, a) { const aa = clamp01(a); return out.map((v, i) => v * (1 - aa) + rgb[i] * aa); }

function insideRoundRect(x, y, r) {
  const dx = Math.max(Math.abs(x - 128) - (128 - r), 0);
  const dy = Math.max(Math.abs(y - 128) - (128 - r), 0);
  return dx * dx + dy * dy <= r * r;
}

/** 计算单个采样点的颜色；透明返回 null */
function sample(x, y) {
  if (!insideRoundRect(x, y, 54)) return null;

  // 背景：深青黑竖向渐变 + 灯附近暖光晕
  let c = mix([22, 37, 44], [10, 17, 20], clamp01(y / 256));
  const glow = Math.max(0, 1 - Math.hypot(x - 128, y - 84) / 120);
  c = blend(c, [201, 164, 92], 0.16 * glow * glow);

  // 内圈金色细环
  const rc = Math.hypot(x - 128, y - 128);
  if (Math.abs(rc - 108) <= 1.5) c = blend(c, [201, 164, 92], 0.5);

  // 光束（左右两束向下扩散的光）
  if (y >= 62 && y <= 108) {
    for (const dir of [-1, 1]) {
      const outer = 128 + dir * 104;
      const t = (x * dir - 128 * dir) / (104); // 0..1 由灯向边缘
      if (t >= 0 && t <= 1) {
        const y0 = 84 - 2 - t * 18;
        const y1 = 84 + 2 + t * 20;
        if (y >= y0 && y <= y1) {
          c = blend(c, [232, 196, 130], 0.34 * (1 - t) + 0.04);
        }
      }
    }
  }
  // 灯芯光晕
  {
    const d = Math.hypot(x - 128, y - 84);
    if (d < 34) c = blend(c, [255, 226, 150], 0.55 * Math.pow(1 - d / 34, 2));
  }

  // 海浪（两条波浪线）
  for (const [baseY, alpha] of [[210, 0.45], [220, 0.3]]) {
    const wy = baseY + Math.sin(x / 13 + baseY) * 2.2;
    if (x > 48 && x < 208 && Math.abs(y - wy) <= 1.25) c = blend(c, [110, 170, 165], alpha);
  }

  // 塔顶小尖顶 + 灯室
  if (y >= 62 && y <= 74 && Math.abs(x - 128) <= (y - 62) * 1.25) c = blend(c, [30, 50, 58], 1);
  if (y > 74 && y <= 94 && Math.abs(x - 128) <= 15) {
    c = blend(c, [32, 54, 61], 1);
    const d = Math.hypot(x - 128, y - 84);
    if (d <= 9.5) c = blend(c, [255, 236, 178], 1);
  }
  // 观景廊（金色横梁）
  if (y >= 94 && y <= 100 && Math.abs(x - 128) <= 24) c = blend(c, [214, 178, 104], 1);

  // 塔身（上窄下宽的梯形，米白 / 深青条纹，带一点横向明暗）
  if (y > 100 && y <= 198) {
    const hw = 15 + ((y - 100) / 98) * 15;
    const dx = Math.abs(x - 128);
    if (dx <= hw) {
      const idx = Math.floor((y - 100) / 20);
      const light = idx % 2 === 0;
      const shade = 1 - 0.3 * Math.pow((x - 128 + hw) / (2 * hw), 2.2);
      const base = light ? [232, 222, 200] : [29, 49, 57];
      c = blend(c, base.map((v) => v * shade), 1);
    }
  }
  // 基座
  if (y > 198 && y <= 207) {
    const hw = 36 + ((y - 198) / 9) * 6;
    if (Math.abs(x - 128) <= hw) c = blend(c, y < 201 ? [214, 178, 104] : [128, 102, 55], 1);
  }
  return c;
}

// 渲染
const px = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const c = sample(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS);
        if (c) { r += c[0]; g += c[1]; b += c[2]; a += 255; }
      }
    }
    const n = SS * SS;
    const i = (y * SIZE + x) * 4;
    px[i] = Math.round(r / n); px[i + 1] = Math.round(g / n); px[i + 2] = Math.round(b / n); px[i + 3] = Math.round(a / n);
  }
}

// ---- PNG 编码 ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

const png = encodePng(SIZE, SIZE, px);
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), png);

// ---- ICO 容器（PNG 内嵌，256×256） ----
const ico = Buffer.alloc(6 + 16);
ico.writeUInt16LE(0, 0); ico.writeUInt16LE(1, 2); ico.writeUInt16LE(1, 4);
ico[6] = 0; ico[7] = 0; ico[8] = 0; ico[9] = 0;
ico.writeUInt16LE(1, 10); ico.writeUInt16LE(32, 12);
ico.writeUInt32LE(png.length, 14); ico.writeUInt32LE(22, 18);
fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), Buffer.concat([ico, png]));
console.log('icon.png', png.length, 'bytes; icon.ico', ico.length + png.length, 'bytes');
