import { SpatialHash } from "./SpatialHash.js";

/**
 * ClothCollision — 複数の布にまたがる粒子衝突ソルバ。
 *
 * すべての布の粒子を1つの結合バッファに集めて空間ハッシュに登録し、
 * 厚み(thickness)より近い粒子ペアを押し離す。
 *   - 同じ布のペア   → 自己衝突 (selfCollision)
 *   - 異なる布のペア → 布同士の衝突 (clothCollision)
 *
 * 同じ布の隣接粒子は静止形状で既に近いので、その静止距離までしか離さない
 * (restPositions を参照)。
 */
export class ClothCollision {
  constructor() {
    this.hash = null;
    this.capacity = 0;
    this.hashSpacing = -1;
    // 結合バッファ (再利用)
    this.pos = null;
    this.prev = null;
    this.invM = null;
    this.clothId = null;
    this.localId = null;
  }

  _ensure(total, spacing) {
    if (this.capacity < total) {
      this.capacity = total;
      this.pos = new Float32Array(total * 3);
      this.prev = new Float32Array(total * 3);
      this.invM = new Float32Array(total);
      this.clothId = new Int32Array(total);
      this.localId = new Int32Array(total);
      this.hash = new SpatialHash(spacing, total);
      this.hashSpacing = spacing;
    } else if (this.hashSpacing !== spacing || !this.hash) {
      this.hash = new SpatialHash(spacing, this.capacity);
      this.hashSpacing = spacing;
    }
  }

  /**
   * @param {ClothPhysics[]} cloths
   * @param {object} opts
   * @param {number} opts.thickness   衝突の厚み (最小距離)
   * @param {number} opts.friction    摩擦 (0..1, 接触面の相対滑りを抑える)
   * @param {boolean} opts.self       自己衝突を解くか
   * @param {boolean} opts.between    布同士の衝突を解くか
   */
  resolve(cloths, { thickness, friction = 0, self = true, between = true }) {
    if (thickness <= 0) return;

    let total = 0;
    for (const c of cloths) total += c.numParticles;
    if (total === 0) return;

    this._ensure(total, thickness);
    const { pos, prev, invM, clothId, localId, hash } = this;

    // 結合バッファへ集約
    let g = 0;
    for (let ci = 0; ci < cloths.length; ci++) {
      const c = cloths[ci];
      for (let i = 0; i < c.numParticles; i++) {
        pos[g * 3] = c.pos[i * 3];
        pos[g * 3 + 1] = c.pos[i * 3 + 1];
        pos[g * 3 + 2] = c.pos[i * 3 + 2];
        prev[g * 3] = c.prev[i * 3];
        prev[g * 3 + 1] = c.prev[i * 3 + 1];
        prev[g * 3 + 2] = c.prev[i * 3 + 2];
        invM[g] = c.invMass[i];
        clothId[g] = ci;
        localId[g] = i;
        g++;
      }
    }

    hash.create(pos, total);
    const thickness2 = thickness * thickness;

    for (let gi = 0; gi < total; gi++) {
      if (invM[gi] === 0) continue;
      hash.query(pos, gi, thickness);

      for (let k = 0; k < hash.querySize; k++) {
        const gj = hash.queryIds[k];
        if (gj === gi || invM[gj] === 0) continue;

        const sameCloth = clothId[gi] === clothId[gj];
        if (sameCloth && !self) continue;
        if (!sameCloth && !between) continue;

        let dx = pos[gj * 3] - pos[gi * 3];
        let dy = pos[gj * 3 + 1] - pos[gi * 3 + 1];
        let dz = pos[gj * 3 + 2] - pos[gi * 3 + 2];
        const dist2 = dx * dx + dy * dy + dz * dz;
        if (dist2 > thickness2 || dist2 === 0) continue;

        let minDist = thickness;
        // 同じ布の隣接粒子は静止距離までしか離さない
        if (sameCloth) {
          const c = cloths[clothId[gi]];
          const a = localId[gi];
          const b = localId[gj];
          const rx = c.restPositions[a * 3] - c.restPositions[b * 3];
          const ry = c.restPositions[a * 3 + 1] - c.restPositions[b * 3 + 1];
          const rz = c.restPositions[a * 3 + 2] - c.restPositions[b * 3 + 2];
          const restDist2 = rx * rx + ry * ry + rz * rz;
          if (dist2 > restDist2) continue; // 静止時より離れていれば衝突ではない
          if (restDist2 < thickness2) minDist = Math.sqrt(restDist2);
        }

        const dist = Math.sqrt(dist2);
        const wi = invM[gi];
        const wj = invM[gj];
        const w = wi + wj;
        const f = (minDist - dist) / dist; // 押し離す量の比率
        const si = wi / w;
        const sj = wj / w;

        // 位置補正 (質量で配分)
        pos[gi * 3] -= dx * f * si;
        pos[gi * 3 + 1] -= dy * f * si;
        pos[gi * 3 + 2] -= dz * f * si;
        pos[gj * 3] += dx * f * sj;
        pos[gj * 3 + 1] += dy * f * sj;
        pos[gj * 3 + 2] += dz * f * sj;

        // 摩擦: 接触ペアの相対移動を抑えて滑りを減らす
        if (friction > 0) {
          const rvx = pos[gi * 3] - prev[gi * 3] - (pos[gj * 3] - prev[gj * 3]);
          const rvy = pos[gi * 3 + 1] - prev[gi * 3 + 1] - (pos[gj * 3 + 1] - prev[gj * 3 + 1]);
          const rvz = pos[gi * 3 + 2] - prev[gi * 3 + 2] - (pos[gj * 3 + 2] - prev[gj * 3 + 2]);
          pos[gi * 3] -= friction * rvx * si;
          pos[gi * 3 + 1] -= friction * rvy * si;
          pos[gi * 3 + 2] -= friction * rvz * si;
          pos[gj * 3] += friction * rvx * sj;
          pos[gj * 3 + 1] += friction * rvy * sj;
          pos[gj * 3 + 2] += friction * rvz * sj;
        }
      }
    }

    // 結合バッファを各布へ書き戻す
    g = 0;
    for (let ci = 0; ci < cloths.length; ci++) {
      const c = cloths[ci];
      for (let i = 0; i < c.numParticles; i++) {
        c.pos[i * 3] = pos[g * 3];
        c.pos[i * 3 + 1] = pos[g * 3 + 1];
        c.pos[i * 3 + 2] = pos[g * 3 + 2];
        g++;
      }
    }
  }
}
