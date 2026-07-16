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
    if (this.strength !== 0) {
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
}
