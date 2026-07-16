/**
 * ClothPhysics — XPBD (Extended Position Based Dynamics) を用いた布シミュレーション。
 *
 * Matthias Müller "Ten Minute Physics #14 Cloth" のアルゴリズムを参考に、
 * グリッド状の質点系として独自に再実装したもの。
 *
 * 座標はすべてフラットな Float32Array (x,y,z, x,y,z, ...) で保持し、
 * three.js の BufferGeometry と直接共有できるようにしている。
 */
export class ClothPhysics {
  /**
   * @param {object} opts
   * @param {number} opts.numX          横方向の分割数
   * @param {number} opts.numY          縦方向の分割数
   * @param {number} opts.spacing       質点間の間隔
   * @param {number} [opts.totalMass]   布全体の質量
   */
  constructor({
    numX = 30,
    numY = 30,
    spacing = 0.1,
    totalMass = 1.0,
    plane = "xy", // "xy"=垂直に吊るす / "xz"=水平なシート
    origin = [0, 0, 0], // 布の中心位置
  } = {}) {
    this.numX = numX;
    this.numY = numY;
    this.spacing = spacing;
    this.plane = plane;

    this.numParticles = (numX + 1) * (numY + 1);

    // 状態配列
    this.pos = new Float32Array(this.numParticles * 3); // 現在位置
    this.prev = new Float32Array(this.numParticles * 3); // 直前位置
    this.vel = new Float32Array(this.numParticles * 3); // 速度
    this.invMass = new Float32Array(this.numParticles); // 逆質量 (0 = 固定)
    this.normals = new Float32Array(this.numParticles * 3); // 法線 (風・描画用)
    this.uvs = new Float32Array(this.numParticles * 2); // テクスチャ座標

    const massPerParticle = totalMass / this.numParticles;
    const invM = massPerParticle > 0 ? 1.0 / massPerParticle : 0.0;
    this._defaultInvMass = invM; // ピン留め解除時に戻す基準の逆質量

    // 質点をXZ平面ではなくXY平面 → 実際にはワールドで縦に垂らすため
    // ここでは幅方向=x, 高さ方向=y として初期化し、布は縦に吊るされる。
    this.restPositions = new Float32Array(this.numParticles * 3);
    const [ox, oy, oz] = origin;
    for (let j = 0; j <= numY; j++) {
      for (let i = 0; i <= numX; i++) {
        const id = j * (numX + 1) + i;
        const a = (i - numX / 2) * spacing;
        const b = (numY / 2 - j) * spacing;
        // 完全に平坦・対称だと剛体の布が折れ曲がるきっかけを持てず、
        // ピンと張った板のまま静止してしまう。ごく小さな揺らぎを与えて
        // 対称性を崩し、重力で自然にドレープ（垂れ下がり）させる。
        const wobble = Math.sin(i * 0.7) * Math.cos(j * 0.9) * spacing * 0.25;

        let x, y, z;
        if (plane === "xz") {
          // 水平なシート: グリッドを XZ 平面に置き、高さ y はほぼ一定
          x = ox + a;
          y = oy + wobble;
          z = oz + b;
        } else {
          // 垂直に吊るす: 幅=x, 高さ=y
          x = ox + a;
          y = oy + b;
          z = oz + wobble;
        }
        this.pos[id * 3] = x;
        this.pos[id * 3 + 1] = y;
        this.pos[id * 3 + 2] = z;
        this.restPositions[id * 3] = x;
        this.restPositions[id * 3 + 1] = y;
        this.restPositions[id * 3 + 2] = z;
        this.invMass[id] = invM;
        // UV: グリッド位置を 0..1 に正規化 (v は上を 1 にする)
        this.uvs[id * 2] = i / numX;
        this.uvs[id * 2 + 1] = 1 - j / numY;
      }
    }

    this._buildConstraints();
    this._buildTriangles();
    this.computeNormals(); // 初回描画から正しく陰影が付くように法線を計算

    // 制約ごとのコンプライアンス (0 = 完全剛)
    this.stretchCompliance = 0.0;
    this.shearCompliance = 0.0001;
    this.bendCompliance = 0.02;

    this.gravity = new Float32Array([0, -9.81, 0]);
    this.velDamping = 0.003; // 速度減衰 (0..1)

    this.setPinMode("two-corners");
  }

  // --- 制約の構築 -----------------------------------------------------------

  _buildConstraints() {
    const { numX, numY } = this;
    const idx = (i, j) => j * (numX + 1) + i;

    const stretch = []; // 構造ばね (隣接)
    const shear = []; // せん断ばね (対角)
    const bend = []; // 曲げばね (1つ飛ばし)

    const addC = (arr, a, b) => {
      arr.push(a, b, this._dist(a, b));
    };

    for (let j = 0; j <= numY; j++) {
      for (let i = 0; i <= numX; i++) {
        const a = idx(i, j);
        // 構造: 右・下
        if (i < numX) addC(stretch, a, idx(i + 1, j));
        if (j < numY) addC(stretch, a, idx(i, j + 1));
        // せん断: 対角
        if (i < numX && j < numY) {
          addC(shear, a, idx(i + 1, j + 1));
          addC(shear, idx(i + 1, j), idx(i, j + 1));
        }
        // 曲げ: 2つ隣
        if (i < numX - 1) addC(bend, a, idx(i + 2, j));
        if (j < numY - 1) addC(bend, a, idx(i, j + 2));
      }
    }

    // [id0, id1, restLen] の順で詰まったフラット配列に変換
    this.stretchConstraints = new Float32Array(stretch);
    this.shearConstraints = new Float32Array(shear);
    this.bendConstraints = new Float32Array(bend);
  }

  _buildTriangles() {
    const { numX, numY } = this;
    const idx = (i, j) => j * (numX + 1) + i;
    const tris = [];
    for (let j = 0; j < numY; j++) {
      for (let i = 0; i < numX; i++) {
        const a = idx(i, j);
        const b = idx(i + 1, j);
        const c = idx(i, j + 1);
        const d = idx(i + 1, j + 1);
        tris.push(a, c, b);
        tris.push(b, c, d);
      }
    }
    this.indices = new Uint32Array(tris);
  }

  _dist(a, b) {
    const dx = this.pos[a * 3] - this.pos[b * 3];
    const dy = this.pos[a * 3 + 1] - this.pos[b * 3 + 1];
    const dz = this.pos[a * 3 + 2] - this.pos[b * 3 + 2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  // --- ピン留め -------------------------------------------------------------

  setPinMode(mode) {
    this.pinMode = mode;
    const { numX, numY } = this;
    const idx = (i, j) => j * (numX + 1) + i;

    // まず全質点を可動 (既定の逆質量) に戻す
    for (let id = 0; id < this.numParticles; id++) {
      this.invMass[id] = this._defaultInvMass;
    }

    const pin = (id) => (this.invMass[id] = 0);

    switch (mode) {
      case "top-row":
        for (let i = 0; i <= numX; i++) pin(idx(i, 0));
        break;
      case "two-corners":
        pin(idx(0, 0));
        pin(idx(numX, 0));
        break;
      case "four-corners":
        pin(idx(0, 0));
        pin(idx(numX, 0));
        pin(idx(0, numY));
        pin(idx(numX, numY));
        break;
      case "left-edge":
        for (let j = 0; j <= numY; j++) pin(idx(0, j));
        break;
      case "left-corners":
        pin(idx(0, 0));
        pin(idx(0, numY));
        break;
      case "none":
        break;
      default:
        break;
    }
  }

  // --- シミュレーション -----------------------------------------------------

  simulate(dt, numSubsteps, wind = null) {
    // dt が 0 / 負 / NaN のときにシミュレートすると、_postSolve の
    // 1/dt = Infinity と (pos - prev) = 0 の積で速度が NaN 化し、
    // 以降ずっと NaN が伝播して布が描画されなくなる。ここで弾く。
    if (!(dt > 0) || numSubsteps < 1) return;
    const sdt = dt / numSubsteps;
    for (let s = 0; s < numSubsteps; s++) {
      this._preSolve(sdt, wind);
      this._solve(sdt);
      this._postSolve(sdt);
    }
    this.computeNormals();
  }

  // 複数の布を歩調を合わせてステップし、その間に衝突解決を挟むための公開API。
  // (main 側で preSolve → solve → 衝突 → postSolve の順に全布を回す)
  preSolve(dt, wind = null) {
    this._preSolve(dt, wind);
  }
  solveConstraints(dt) {
    this._solve(dt);
  }
  postSolve(dt) {
    this._postSolve(dt);
  }

  _preSolve(dt, wind) {
    const { pos, prev, vel, invMass, gravity } = this;
    const gx = gravity[0] * dt;
    const gy = gravity[1] * dt;
    const gz = gravity[2] * dt;

    // Pass 1: 重力 + 質点ごとの風 (うねり波 + 単純抗力)
    for (let id = 0; id < this.numParticles; id++) {
      if (invMass[id] === 0) continue;
      vel[id * 3] += gx;
      vel[id * 3 + 1] += gy;
      vel[id * 3 + 2] += gz;
      if (wind) wind.applyTo(this, id, dt);
    }

    // Pass 2: 面積ベースの空気抵抗 (三角形ごと)。有効時のみ。
    if (wind && wind.areaDrag) {
      wind.applyAero(this, dt);
    }

    // Pass 3: 予測位置の更新 (前回位置を保存) と衝突
    for (let id = 0; id < this.numParticles; id++) {
      prev[id * 3] = pos[id * 3];
      prev[id * 3 + 1] = pos[id * 3 + 1];
      prev[id * 3 + 2] = pos[id * 3 + 2];
      if (invMass[id] === 0) continue;

      pos[id * 3] += vel[id * 3] * dt;
      pos[id * 3 + 1] += vel[id * 3 + 1] * dt;
      pos[id * 3 + 2] += vel[id * 3 + 2] * dt;

      // 床との衝突
      if (this.floorY !== undefined && pos[id * 3 + 1] < this.floorY) {
        pos[id * 3] = prev[id * 3];
        pos[id * 3 + 2] = prev[id * 3 + 2];
        pos[id * 3 + 1] = this.floorY;
      }

      // 球体との衝突
      if (this.sphere) {
        this._collideSphere(id);
      }
    }
  }

  _solve(dt) {
    this._solveConstraints(this.stretchConstraints, this.stretchCompliance, dt);
    this._solveConstraints(this.shearConstraints, this.shearCompliance, dt);
    this._solveConstraints(this.bendConstraints, this.bendCompliance, dt);
  }

  _postSolve(dt) {
    const { pos, prev, vel, invMass } = this;
    const damping = 1.0 - this.velDamping;
    const invDt = 1.0 / dt;
    for (let id = 0; id < this.numParticles; id++) {
      if (invMass[id] === 0) {
        vel[id * 3] = vel[id * 3 + 1] = vel[id * 3 + 2] = 0;
        continue;
      }
      vel[id * 3] = (pos[id * 3] - prev[id * 3]) * invDt * damping;
      vel[id * 3 + 1] = (pos[id * 3 + 1] - prev[id * 3 + 1]) * invDt * damping;
      vel[id * 3 + 2] = (pos[id * 3 + 2] - prev[id * 3 + 2]) * invDt * damping;
    }
  }

  /**
   * XPBD の距離制約ソルバ。
   * constraints は [id0, id1, restLen, ...] のフラット配列。
   */
  _solveConstraints(constraints, compliance, dt) {
    const { pos, invMass } = this;
    const alpha = compliance / (dt * dt);
    for (let c = 0; c < constraints.length; c += 3) {
      const id0 = constraints[c];
      const id1 = constraints[c + 1];
      const restLen = constraints[c + 2];
      const w0 = invMass[id0];
      const w1 = invMass[id1];
      const w = w0 + w1;
      if (w === 0) continue;

      let dx = pos[id0 * 3] - pos[id1 * 3];
      let dy = pos[id0 * 3 + 1] - pos[id1 * 3 + 1];
      let dz = pos[id0 * 3 + 2] - pos[id1 * 3 + 2];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len === 0) continue;

      const invLen = 1.0 / len;
      dx *= invLen;
      dy *= invLen;
      dz *= invLen;

      const C = len - restLen;
      const s = -C / (w + alpha);

      pos[id0 * 3] += dx * s * w0;
      pos[id0 * 3 + 1] += dy * s * w0;
      pos[id0 * 3 + 2] += dz * s * w0;
      pos[id1 * 3] -= dx * s * w1;
      pos[id1 * 3 + 1] -= dy * s * w1;
      pos[id1 * 3 + 2] -= dz * s * w1;
    }
  }

  _collideSphere(id) {
    const { pos } = this;
    const { center, radius } = this.sphere;
    let dx = pos[id * 3] - center[0];
    let dy = pos[id * 3 + 1] - center[1];
    let dz = pos[id * 3 + 2] - center[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    const r = radius + 0.01;
    if (d2 < r * r && d2 > 1e-9) {
      const d = Math.sqrt(d2);
      const s = r / d;
      pos[id * 3] = center[0] + dx * s;
      pos[id * 3 + 1] = center[1] + dy * s;
      pos[id * 3 + 2] = center[2] + dz * s;
    }
  }

  // --- 法線計算 (描画と風力に使用) -----------------------------------------

  computeNormals() {
    const { normals, pos, indices } = this;
    normals.fill(0);
    for (let t = 0; t < indices.length; t += 3) {
      const ia = indices[t] * 3;
      const ib = indices[t + 1] * 3;
      const ic = indices[t + 2] * 3;

      const ax = pos[ia], ay = pos[ia + 1], az = pos[ia + 2];
      const e1x = pos[ib] - ax, e1y = pos[ib + 1] - ay, e1z = pos[ib + 2] - az;
      const e2x = pos[ic] - ax, e2y = pos[ic + 1] - ay, e2z = pos[ic + 2] - az;

      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;

      normals[ia] += nx; normals[ia + 1] += ny; normals[ia + 2] += nz;
      normals[ib] += nx; normals[ib + 1] += ny; normals[ib + 2] += nz;
      normals[ic] += nx; normals[ic + 1] += ny; normals[ic + 2] += nz;
    }
    for (let i = 0; i < normals.length; i += 3) {
      const nx = normals[i], ny = normals[i + 1], nz = normals[i + 2];
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l;
    }
  }

  // --- ユーティリティ -------------------------------------------------------

  /** 指定質点を強制的にワールド座標へ移動 (マウスドラッグ用) */
  setParticlePosition(id, x, y, z) {
    this.pos[id * 3] = x;
    this.pos[id * 3 + 1] = y;
    this.pos[id * 3 + 2] = z;
    this.vel[id * 3] = this.vel[id * 3 + 1] = this.vel[id * 3 + 2] = 0;
  }

  // --- 個別ピン操作 (ピン編集モード用) -------------------------------------

  isPinned(id) {
    return this.invMass[id] === 0;
  }

  /** 質点を固定する */
  pin(id) {
    this.invMass[id] = 0;
    this.vel[id * 3] = this.vel[id * 3 + 1] = this.vel[id * 3 + 2] = 0;
  }

  /** 質点の固定を解除して可動に戻す */
  unpin(id) {
    this.invMass[id] = this._defaultInvMass;
  }

  /** 固定状態を反転する */
  togglePin(id) {
    if (this.isPinned(id)) this.unpin(id);
    else this.pin(id);
  }

  /** 固定されている質点 id の配列を返す */
  getPinnedIds() {
    const ids = [];
    for (let id = 0; id < this.numParticles; id++) {
      if (this.invMass[id] === 0) ids.push(id);
    }
    return ids;
  }

  reset() {
    this.pos.set(this.restPositions);
    this.prev.set(this.restPositions);
    this.vel.fill(0);
    this.computeNormals();
  }
}
