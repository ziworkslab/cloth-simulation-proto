import * as THREE from "three";
import { GPUComputationRenderer } from "three/addons/misc/GPUComputationRenderer.js";

/**
 * GpuCloth — GPU 上で動く大規模クロス。
 *
 * WebGL2 にはネイティブの compute shader が無いため、three.js の
 * GPUComputationRenderer (フラグメントシェーダ + ピンポンテクスチャによる GPGPU) を使う。
 *
 * - 位置をフロートテクスチャ (res×res) に保持し、質点 (i,j) をテクセル (i,j) に対応させる。
 * - 位置更新シェーダで近傍のバネ (構造/せん断/曲げ) を gather し、
 *   Verlet 積分で位置を進める (質量=1)。重力・風・床/球衝突・ピンもここで処理。
 * - 描画は、頂点シェーダで位置テクスチャを読み取って平面メッシュを変形する。
 *   法線は近傍テクセルの差分から求める。
 *
 * CPU版のような自己衝突・マウスドラッグ・ピン編集は未対応 (大規模化の実証が目的)。
 */

const POSITION_SHADER = /* glsl */ `
  uniform float dt;
  uniform vec3 gravity;
  uniform float restStruct;
  uniform float restShear;
  uniform float restBend;
  uniform float stiffness;
  uniform float damping;
  uniform float maxForce;    // バネ力のクランプ (発散防止)
  uniform vec3 windVec;      // 風向き × 強さ
  uniform float turbulence;
  uniform float windTime;
  uniform float windDrag;
  uniform float floorY;
  uniform vec3 sphereCenter;
  uniform float sphereRadius;
  uniform float useSphere;

  vec3 samplePos(vec2 uv) { return texture2D(texturePosition, uv).xyz; }

  void addSpring(inout vec3 f, vec3 pos, vec2 uv, vec2 texel, vec2 off, float rest) {
    vec2 nuv = uv + off * texel;
    if (nuv.x < 0.0 || nuv.x > 1.0 || nuv.y < 0.0 || nuv.y > 1.0) return;
    vec3 d = samplePos(nuv) - pos;
    float len = length(d);
    if (len > 1e-6) {
      float mag = stiffness * (len - rest) / len;
      f += clamp(mag, -maxForce, maxForce) * d;
    }
  }

  void main() {
    vec2 uv = gl_FragCoord.xy / resolution.xy;
    vec2 texel = 1.0 / resolution.xy;
    vec4 P = texture2D(texturePosition, uv);
    vec3 pos = P.xyz;
    float freeMass = P.w; // 1=可動, 0=固定
    vec3 prev = texture2D(texturePrevious, uv).xyz;

    if (freeMass < 0.5) { gl_FragColor = vec4(pos, freeMass); return; }

    vec3 f = vec3(0.0);
    // 構造バネ
    addSpring(f, pos, uv, texel, vec2( 1.0, 0.0), restStruct);
    addSpring(f, pos, uv, texel, vec2(-1.0, 0.0), restStruct);
    addSpring(f, pos, uv, texel, vec2( 0.0, 1.0), restStruct);
    addSpring(f, pos, uv, texel, vec2( 0.0,-1.0), restStruct);
    // せん断バネ
    addSpring(f, pos, uv, texel, vec2( 1.0, 1.0), restShear);
    addSpring(f, pos, uv, texel, vec2(-1.0, 1.0), restShear);
    addSpring(f, pos, uv, texel, vec2( 1.0,-1.0), restShear);
    addSpring(f, pos, uv, texel, vec2(-1.0,-1.0), restShear);
    // 曲げバネ
    addSpring(f, pos, uv, texel, vec2( 2.0, 0.0), restBend);
    addSpring(f, pos, uv, texel, vec2(-2.0, 0.0), restBend);
    addSpring(f, pos, uv, texel, vec2( 0.0, 2.0), restBend);
    addSpring(f, pos, uv, texel, vec2( 0.0,-2.0), restBend);

    // 重力
    f += gravity;

    // 風 (面法線方向の抗力)
    if (dot(windVec, windVec) > 1e-8) {
      vec3 r = samplePos(clamp(uv + vec2(texel.x, 0.0), 0.0, 1.0));
      vec3 l = samplePos(clamp(uv - vec2(texel.x, 0.0), 0.0, 1.0));
      vec3 u = samplePos(clamp(uv + vec2(0.0, texel.y), 0.0, 1.0));
      vec3 dn = samplePos(clamp(uv - vec2(0.0, texel.y), 0.0, 1.0));
      vec3 nrm = cross(r - l, u - dn);
      float nl = length(nrm);
      if (nl > 1e-6) {
        nrm /= nl;
        float gust = 1.0 + turbulence * sin(windTime + pos.x * 2.0 + pos.y * 1.5);
        vec3 vel = (pos - prev) / dt;
        vec3 rel = windVec * gust - vel;
        f += dot(rel, nrm) * nrm * windDrag;
      }
    }

    // Verlet 積分 (質量=1)
    vec3 vel = (pos - prev) * (1.0 - damping);
    vec3 newPos = pos + vel + f * dt * dt;

    // 床との衝突
    if (newPos.y < floorY) newPos.y = floorY;
    // 球体との衝突
    if (useSphere > 0.5) {
      vec3 d = newPos - sphereCenter;
      float len = length(d);
      float rr = sphereRadius + 0.01;
      if (len < rr && len > 1e-6) newPos = sphereCenter + d * (rr / len);
    }

    gl_FragColor = vec4(newPos, freeMass);
  }
`;

const PREVIOUS_SHADER = /* glsl */ `
  void main() {
    vec2 uv = gl_FragCoord.xy / resolution.xy;
    gl_FragColor = texture2D(texturePosition, uv); // prev = 現在位置 (更新前)
  }
`;

export class GpuCloth {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {object} opts
   * @param {number} opts.res      1辺の質点数 (テクスチャ解像度)
   * @param {number} opts.spacing  質点間隔
   * @param {number} opts.floorY
   */
  constructor(renderer, { res = 128, spacing = 0.02, floorY = -2.0 } = {}) {
    this.renderer = renderer;
    this.res = res;
    this.spacing = spacing;
    this.numParticles = res * res;

    this.gpu = new GPUComputationRenderer(res, res, renderer);

    // 初期位置テクスチャ (垂直に吊るす。上端の行を固定)
    const tex = this.gpu.createTexture();
    const data = tex.image.data;
    for (let j = 0; j < res; j++) {
      for (let i = 0; i < res; i++) {
        const k = (j * res + i) * 4;
        data[k] = (i - (res - 1) / 2) * spacing;
        data[k + 1] = ((res - 1) / 2 - j) * spacing;
        data[k + 2] = Math.sin(i * 0.7) * Math.cos(j * 0.9) * spacing * 0.3;
        data[k + 3] = j === 0 ? 0.0 : 1.0; // 上端の行を固定
      }
    }
    const prevTex = this.gpu.createTexture();
    prevTex.image.data.set(data);

    this.posVar = this.gpu.addVariable("texturePosition", POSITION_SHADER, tex);
    this.prevVar = this.gpu.addVariable("texturePrevious", PREVIOUS_SHADER, prevTex);
    this.gpu.setVariableDependencies(this.posVar, [this.posVar, this.prevVar]);
    this.gpu.setVariableDependencies(this.prevVar, [this.posVar]);

    const s2 = Math.SQRT2;
    Object.assign(this.posVar.material.uniforms, {
      dt: { value: 1 / 60 },
      gravity: { value: new THREE.Vector3(0, -9.81, 0) },
      restStruct: { value: spacing },
      restShear: { value: spacing * s2 },
      restBend: { value: spacing * 2 },
      stiffness: { value: 4000 },
      damping: { value: 0.02 },
      maxForce: { value: 6000 },
      windVec: { value: new THREE.Vector3() },
      turbulence: { value: 0.5 },
      windTime: { value: 0 },
      windDrag: { value: 6.0 },
      floorY: { value: floorY },
      sphereCenter: { value: new THREE.Vector3(0, -9999, 0) },
      sphereRadius: { value: 0 },
      useSphere: { value: 0 },
    });

    const err = this.gpu.init();
    if (err !== null) {
      console.error("[GpuCloth] GPUComputationRenderer init error:", err);
      this.initError = err;
    }

    this._buildMesh();
    // 初期テクスチャを描画側にも渡しておく (一時停止でも初期形状が見える)
    this.posTexUniform.value = this.gpu.getCurrentRenderTarget(this.posVar).texture;
  }

  _buildMesh() {
    const { res, spacing } = this;
    const geo = new THREE.BufferGeometry();
    const n = res * res;
    const positions = new Float32Array(n * 3); // ダミー (頂点シェーダで上書き)
    const normals = new Float32Array(n * 3); // ダミー (法線もシェーダで計算)
    const uv = new Float32Array(n * 2);
    const reference = new Float32Array(n * 2);
    for (let j = 0; j < res; j++) {
      for (let i = 0; i < res; i++) {
        const id = j * res + i;
        const rx = (i + 0.5) / res;
        const ry = (j + 0.5) / res;
        reference[id * 2] = rx;
        reference[id * 2 + 1] = ry;
        uv[id * 2] = rx;
        uv[id * 2 + 1] = ry;
        normals[id * 3 + 2] = 1;
      }
    }
    const indices = [];
    for (let j = 0; j < res - 1; j++) {
      for (let i = 0; i < res - 1; i++) {
        const a = j * res + i;
        const b = j * res + i + 1;
        const c = (j + 1) * res + i;
        const d = (j + 1) * res + i + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    geo.setAttribute("reference", new THREE.BufferAttribute(reference, 2));
    geo.setIndex(indices);
    // 頂点シェーダで大きく動くのでカリング無効・十分大きい境界球
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), res * spacing);

    // CPU 版と同じ MeshPhysicalMaterial を使い、色・質感・トーンマッピングを揃える。
    // 頂点位置と法線だけを onBeforeCompile で位置テクスチャから注入する。
    this.posTexUniform = { value: null }; // コンパイル時期に依存せず共有する参照
    const texelVec = new THREE.Vector2(1 / res, 1 / res);

    const mat = new THREE.MeshPhysicalMaterial({
      color: 0x9aa0aa,
      roughness: 0.45,
      metalness: 0.0,
      side: THREE.DoubleSide,
      sheen: 0.7,
      sheenRoughness: 0.35,
      sheenColor: new THREE.Color(0xffffff),
      envMapIntensity: 0.45,
    });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.posTex = this.posTexUniform;
      shader.uniforms.gpuTexel = { value: texelVec };
      shader.vertexShader =
        "uniform sampler2D posTex;\nuniform vec2 gpuTexel;\nattribute vec2 reference;\n" +
        shader.vertexShader
          .replace(
            "#include <begin_vertex>",
            "vec3 transformed = texture2D( posTex, reference ).xyz;"
          )
          .replace(
            "#include <beginnormal_vertex>",
            `
            vec3 gpR = texture2D( posTex, clamp(reference + vec2(gpuTexel.x, 0.0), 0.0, 1.0) ).xyz;
            vec3 gpL = texture2D( posTex, clamp(reference - vec2(gpuTexel.x, 0.0), 0.0, 1.0) ).xyz;
            vec3 gpU = texture2D( posTex, clamp(reference + vec2(0.0, gpuTexel.y), 0.0, 1.0) ).xyz;
            vec3 gpD = texture2D( posTex, clamp(reference - vec2(0.0, gpuTexel.y), 0.0, 1.0) ).xyz;
            vec3 gpN = cross( gpR - gpL, gpU - gpD );
            vec3 objectNormal = length(gpN) > 1e-6 ? normalize(gpN) : vec3(0.0, 0.0, 1.0);
            `
          );
    };

    this.material = mat;
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false; // 影は専用の深度マテリアルが要るので今は無効
    this.mesh.receiveShadow = true;
  }

  /** 障害物球を設定 (null で無効) */
  setSphere(sphere) {
    const u = this.posVar.material.uniforms;
    if (sphere) {
      u.useSphere.value = 1;
      u.sphereCenter.value.set(sphere.center[0], sphere.center[1], sphere.center[2]);
      u.sphereRadius.value = sphere.radius;
    } else {
      u.useSphere.value = 0;
    }
  }

  /** シミュレーションを 1 フレーム分進める */
  update(dt, substeps, { gravity, wind, stiffness, damping, windDrag } = {}) {
    if (this.initError) return;
    const u = this.posVar.material.uniforms;
    const sub = Math.max(1, substeps | 0);
    const sdt = Math.min(dt, 1 / 30) / sub;
    u.dt.value = sdt;
    if (gravity !== undefined) u.gravity.value.set(0, -gravity, 0);
    if (stiffness !== undefined) {
      u.stiffness.value = stiffness;
      u.maxForce.value = stiffness * 3; // 発散防止のクランプ
    }
    if (damping !== undefined) u.damping.value = damping;
    if (windDrag !== undefined) u.windDrag.value = windDrag;

    if (wind && wind.enabled) {
      const d = wind.direction;
      const len = Math.hypot(d[0], d[1], d[2]) || 1;
      u.windVec.value.set(
        (d[0] / len) * wind.strength,
        (d[1] / len) * wind.strength,
        (d[2] / len) * wind.strength
      );
      u.turbulence.value = wind.turbulence;
      u.windTime.value = wind.time;
    } else {
      u.windVec.value.set(0, 0, 0);
    }

    for (let s = 0; s < sub; s++) this.gpu.compute();

    this.posTexUniform.value = this.gpu.getCurrentRenderTarget(this.posVar).texture;
  }

  setColor(hex) {
    this.material.color.set(hex);
  }

  dispose() {
    this.gpu.dispose();
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
