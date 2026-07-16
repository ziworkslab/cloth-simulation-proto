import * as THREE from "three";

/**
 * FabricTexture — canvas 上に平織り(plain weave)の生地を手続き的に生成し、
 * 法線マップ・ラフネスマップ・微細なカラーマップを作る。外部画像に依存しない。
 *
 * 織り: 縦糸(warp)と横糸(weft)が市松状に上下して交差する。糸の断面を
 * サイン状の隆起として高さ場を作り、その勾配から法線を求める。
 */

/** 平織りの高さ場を計算する。size×size, threads = タイル内の糸本数。 */
function weaveHeight(px, py, size, threads) {
  const u = (px / size) * threads;
  const v = (py / size) * threads;
  const cu = u - Math.floor(u); // 糸セル内の横位置 0..1
  const cv = v - Math.floor(v); // 糸セル内の縦位置 0..1
  const iu = Math.floor(u);
  const iv = Math.floor(v);
  const warpOnTop = ((iu + iv) & 1) === 0; // 市松で縦糸/横糸のどちらが上か

  // 糸断面の隆起 (端で0, 中央で1)
  const warpBump = Math.sin(Math.PI * cu); // 縦糸: 横方向に膨らみ、縦に連続
  const weftBump = Math.sin(Math.PI * cv); // 横糸: 縦方向に膨らみ、横に連続

  // 上に来る糸を高く、下をくぐる糸は低く
  return warpOnTop
    ? warpBump * 1.0 + weftBump * 0.35
    : weftBump * 1.0 + warpBump * 0.35;
}

/**
 * 生地テクスチャ一式を生成する。
 * @returns {{ normalMap: THREE.CanvasTexture, roughnessMap: THREE.CanvasTexture, colorMap: THREE.CanvasTexture }}
 */
export function createFabricTextures({ size = 256, threads = 8, bumpStrength = 2.2 } = {}) {
  // --- 高さ場を先に計算 (ラップ境界のため周期的に参照する) ---
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      h[y * size + x] = weaveHeight(x, y, size, threads);
    }
  }
  const at = (x, y) => h[((y + size) % size) * size + ((x + size) % size)];

  // --- 法線マップ ---
  const nCanvas = document.createElement("canvas");
  nCanvas.width = nCanvas.height = size;
  const nCtx = nCanvas.getContext("2d");
  const nImg = nCtx.createImageData(size, size);

  // --- ラフネスマップ ---
  const rCanvas = document.createElement("canvas");
  rCanvas.width = rCanvas.height = size;
  const rCtx = rCanvas.getContext("2d");
  const rImg = rCtx.createImageData(size, size);

  // --- カラーマップ (微細な明暗) ---
  const cCanvas = document.createElement("canvas");
  cCanvas.width = cCanvas.height = size;
  const cCtx = cCanvas.getContext("2d");
  const cImg = cCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;

      // 高さ勾配から接空間法線を求める
      const dhdx = (at(x + 1, y) - at(x - 1, y)) * bumpStrength;
      const dhdy = (at(x, y + 1) - at(x, y - 1)) * bumpStrength;
      let nx = -dhdx;
      let ny = -dhdy;
      let nz = 1.0;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      nx /= len;
      ny /= len;
      nz /= len;
      nImg.data[idx] = (nx * 0.5 + 0.5) * 255;
      nImg.data[idx + 1] = (ny * 0.5 + 0.5) * 255;
      nImg.data[idx + 2] = (nz * 0.5 + 0.5) * 255;
      nImg.data[idx + 3] = 255;

      // ラフネス: 糸の頂点はやや滑らか(光る)、溝はざらつく
      const height = at(x, y);
      const rough = Math.max(0, Math.min(1, 0.85 - height * 0.35));
      const r255 = rough * 255;
      rImg.data[idx] = rImg.data[idx + 1] = rImg.data[idx + 2] = r255;
      rImg.data[idx + 3] = 255;

      // カラー: 溝をわずかに暗くして生地感を出す (ほぼ白)
      const shade = (0.82 + height * 0.18) * 255;
      cImg.data[idx] = cImg.data[idx + 1] = cImg.data[idx + 2] = shade;
      cImg.data[idx + 3] = 255;
    }
  }

  nCtx.putImageData(nImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);
  cCtx.putImageData(cImg, 0, 0);

  const normalMap = new THREE.CanvasTexture(nCanvas);
  const roughnessMap = new THREE.CanvasTexture(rCanvas);
  const colorMap = new THREE.CanvasTexture(cCanvas);

  for (const t of [normalMap, roughnessMap, colorMap]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
  }
  // 法線・ラフネスはデータテクスチャなので線形、カラーのみ sRGB
  normalMap.colorSpace = THREE.NoColorSpace;
  roughnessMap.colorSpace = THREE.NoColorSpace;
  colorMap.colorSpace = THREE.SRGBColorSpace;

  return { normalMap, roughnessMap, colorMap };
}
