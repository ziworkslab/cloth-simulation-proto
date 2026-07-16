/**
 * Wind — 布にかかる風力を計算する。
 *
 * 物理モデル: 布の各面が受ける空気抵抗は、風と布の相対速度のうち
 * 「面法線方向の成分」に比例する。平行に流れる風はほとんど布を押さない、
 * という布らしい挙動を再現する。
 *
 *   F = strength * (n · w_rel) * n
 *
 * さらに、正弦波を重ね合わせた擬似乱流 (gust) と空間的なばらつきを加えることで、
 * 一定風でも自然にはためく。
 */
export class Wind {
  constructor() {
    this.enabled = false;
    this.strength = 8.0; // 風の強さ
    this.direction = [1, 0, 0.3]; // 風向き (正規化して使用)
    this.turbulence = 0.5; // 乱流の強さ (0..1)
    this.gustSpeed = 1.2; // 突風の変化速度
    this.time = 0;
    this.waveTime = 0;

    // 面積ベースの空気抵抗。ON にすると質点ごとの単純抗力の代わりに、
    // 三角形の実面積 × 相対風速の法線成分で抗力を計算する (より布らしい)。
    this.areaDrag = false;
    this.dragCoeff = 1.2; // 面積ベース時の抗力の強さ

    // 進行波: 布を横切る滑らかな大きなうねり (シルクのリボン表現用)
    this.wave = {
      enabled: false,
      amplitude: 7.0, // 波の強さ
      length: 1.6, // 波長 (小さいほど細かい波)
      speed: 2.6, // 進行速度
    };

    // 内部作業ベクトル
    this._w = new Float32Array(3);
  }

  update(dt) {
    this.time += dt * this.gustSpeed;
    this.waveTime += dt * this.wave.speed;
  }

  /** 正規化した風向きを取得 */
  _normalizedDir(out) {
    const [x, y, z] = this.direction;
    const l = Math.sqrt(x * x + y * y + z * z) || 1;
    out[0] = x / l;
    out[1] = y / l;
    out[2] = z / l;
    return out;
  }

  /**
   * 位置 (px, py) における突風の倍率を返す (乱流を含む)。
   * applyTo と風向き矢印の脈動表示で共有する。
   */
  gustAt(px, py) {
    if (this.turbulence <= 0) return 1.0;
    const t = this.time;
    const g =
      Math.sin(t * 1.3 + px * 2.1 + py * 1.7) * 0.5 +
      Math.sin(t * 2.7 - px * 1.1 + py * 3.3) * 0.3 +
      Math.sin(t * 0.7 + px * 0.5) * 0.2;
    return 1.0 + this.turbulence * g;
  }

  /** 現在の実効的な風の強さ (突風込み)。矢印やゲージの表示に使う。 */
  currentStrength(px = 0, py = 0) {
    return this.strength * this.gustAt(px, py);
  }

  /**
   * 質点 id に風力を加える (velocity を直接更新)。
   * ClothPhysics._preSolve から呼ばれる。
   */
  applyTo(cloth, id, dt) {
    if (!this.enabled) return;

    const px = cloth.pos[id * 3];
    const py = cloth.pos[id * 3 + 1];

    // --- 通常の風 (法線方向の抗力 + 乱流) ---
    // 面積ベース抗力が有効なときは、質点ごとの単純抗力は使わない (二重適用を避ける)。
    if (this.strength !== 0 && !this.areaDrag) {
      const w = this._normalizedDir(this._w);
      const strength = this.strength * this.gustAt(px, py);
      const rvx = w[0] * strength - cloth.vel[id * 3];
      const rvy = w[1] * strength - cloth.vel[id * 3 + 1];
      const rvz = w[2] * strength - cloth.vel[id * 3 + 2];

      const nx = cloth.normals[id * 3];
      const ny = cloth.normals[id * 3 + 1];
      const nz = cloth.normals[id * 3 + 2];
      const f = (rvx * nx + rvy * ny + rvz * nz) * dt; // 法線成分のみ有効

      cloth.vel[id * 3] += nx * f;
      cloth.vel[id * 3 + 1] += ny * f;
      cloth.vel[id * 3 + 2] += nz * f;
    }

    // --- 進行波: 布を横切る滑らかな大きなうねり (奥行き方向へ billow) ---
    if (this.wave.enabled && this.wave.amplitude !== 0) {
      const k = (2 * Math.PI) / this.wave.length;
      // 波面をわずかに斜めにして単調さを避ける (py を混ぜる)
      const phase = k * (px + 0.3 * py) - this.waveTime;
      const a = this.wave.amplitude * Math.sin(phase);
      cloth.vel[id * 3 + 2] += a * dt;
    }
  }

  /**
   * 面積ベースの空気抵抗を三角形ごとに適用する (ClothPhysics._preSolve から呼ばれる)。
   *
   * 各三角形について、面の実面積 A と面法線 n を求め、相対風速 (風速 - 面の速度) の
   * 法線成分 vn に比例した抗力を面法線方向へ与える。力は面積に比例するので、
   * 引き伸ばされて面積が増えた面ほど強く風を受ける。3頂点に等分する。
   *
   * 力の大きさを間隔基準の面積 (spacing²) で正規化し、質点ごとモデルと近い強さにする。
   */
  applyAero(cloth, dt) {
    if (!this.enabled || this.strength === 0) return;

    const w = this._normalizedDir(this._w);
    const idx = cloth.indices;
    const pos = cloth.pos;
    const vel = cloth.vel;
    const invRef = 1.0 / (cloth.spacing * cloth.spacing); // 基準面積で正規化

    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3;
      const b = idx[t + 1] * 3;
      const c = idx[t + 2] * 3;

      // 面の中心 (突風サンプル用)
      const cx = (pos[a] + pos[b] + pos[c]) / 3;
      const cy = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3;
      const s = this.strength * this.gustAt(cx, cy);

      // 相対風速 = 風速 - 面の平均速度
      const rvx = w[0] * s - (vel[a] + vel[b] + vel[c]) / 3;
      const rvy = w[1] * s - (vel[a + 1] + vel[b + 1] + vel[c + 1]) / 3;
      const rvz = w[2] * s - (vel[a + 2] + vel[b + 2] + vel[c + 2]) / 3;

      // 面法線 (未正規化) と面積
      const e1x = pos[b] - pos[a];
      const e1y = pos[b + 1] - pos[a + 1];
      const e1z = pos[b + 2] - pos[a + 2];
      const e2x = pos[c] - pos[a];
      const e2y = pos[c + 1] - pos[a + 1];
      const e2z = pos[c + 2] - pos[a + 2];
      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const nlen = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nlen < 1e-12) continue;
      const area = 0.5 * nlen;
      nx /= nlen;
      ny /= nlen;
      nz /= nlen;

      // 法線成分に比例した抗力を、面積で重み付けして3頂点に等分
      const vn = rvx * nx + rvy * ny + rvz * nz;
      const scale = (this.dragCoeff * vn * area * invRef * dt) / 3;

      vel[a] += nx * scale;
      vel[a + 1] += ny * scale;
      vel[a + 2] += nz * scale;
      vel[b] += nx * scale;
      vel[b + 1] += ny * scale;
      vel[b + 2] += nz * scale;
      vel[c] += nx * scale;
      vel[c + 1] += ny * scale;
      vel[c + 2] += nz * scale;
    }
  }
}
