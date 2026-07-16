import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { BokehPass } from "three/addons/postprocessing/BokehPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { VignetteShader } from "three/addons/shaders/VignetteShader.js";
import { FilmPass } from "three/addons/postprocessing/FilmPass.js";
import GUI from "lil-gui";

import { ClothPhysics } from "./ClothPhysics.js";
import { Wind } from "./Wind.js";
import { Grabber } from "./Grabber.js";
import { createFabricTextures } from "./FabricTexture.js";
import { ClothCollision } from "./ClothCollision.js";
import { GpuCloth } from "./GpuCloth.js";

// ---------------------------------------------------------------------------
// シーン基本セットアップ
// ---------------------------------------------------------------------------
const app = document.getElementById("app");
const statsEl = document.getElementById("stats");

const BG_COLOR = 0x050507;
const scene = new THREE.Scene();
scene.background = new THREE.Color(BG_COLOR);
scene.fog = new THREE.Fog(BG_COLOR, 6, 16);

const camera = new THREE.PerspectiveCamera(
  50,
  window.innerWidth / window.innerHeight,
  0.01,
  100
);
camera.position.set(0, 0.5, 4.5);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
// フィルムのような階調と露出。シルク布のハイライトを美しく出す。
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
app.appendChild(renderer.domElement);

// 環境マップ (スタジオ風)。サテンのなめらかな反射・光沢の要。
const pmrem = new THREE.PMREMGenerator(renderer);
const envTexture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environment = envTexture;

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.target.set(0, -0.2, 0);
// トラックパッドでも使いやすいよう、左ドラッグで視点回転できるようにする。
// 布の上をドラッグしたときだけ「つかむ」操作に切り替える (pointerdown で判定)。
controls.mouseButtons = {
  LEFT: THREE.MOUSE.ROTATE,
  MIDDLE: THREE.MOUSE.PAN,
  RIGHT: THREE.MOUSE.ROTATE,
};

// ---------------------------------------------------------------------------
// ライティング — 黒背景に映えるハイコントラスト構成
//   キー光 (白・上手前) + リム光 (暖色・奥) + フィル (寒色・弱) + 極小アンビエント
//   影は深く落として、折り目の稜線だけが光る絹の質感を狙う。
// ---------------------------------------------------------------------------
scene.add(new THREE.AmbientLight(0x2a3340, 0.12));

const dirLight = new THREE.DirectionalLight(0xffffff, 1.5); // キー光
dirLight.position.set(4, 5, 3);
dirLight.castShadow = true;
dirLight.shadow.mapSize.set(2048, 2048);
dirLight.shadow.camera.near = 0.5;
dirLight.shadow.camera.far = 20;
dirLight.shadow.camera.left = -4;
dirLight.shadow.camera.right = 4;
dirLight.shadow.camera.top = 4;
dirLight.shadow.camera.bottom = -4;
dirLight.shadow.bias = -0.0005;
scene.add(dirLight);

// リム光 (暖色): 布の奥側から当てて折り目の縁を金色に光らせる
const rimLight = new THREE.DirectionalLight(0xffb070, 1.1);
rimLight.position.set(-3, 2, -4);
scene.add(rimLight);

// フィル光 (寒色・弱): 影側をわずかに持ち上げる
const fillLight = new THREE.DirectionalLight(0x4a6a9a, 0.25);
fillLight.position.set(-4, -1, 2);
scene.add(fillLight);

// ---------------------------------------------------------------------------
// 床
// ---------------------------------------------------------------------------
const FLOOR_Y = -2.0;
const floorGeo = new THREE.PlaneGeometry(40, 40);
const floorMat = new THREE.MeshStandardMaterial({
  color: 0x14161b,
  roughness: 0.95,
  metalness: 0.0,
});
const floor = new THREE.Mesh(floorGeo, floorMat);
floor.rotation.x = -Math.PI / 2;
floor.position.y = FLOOR_Y;
floor.receiveShadow = true;
scene.add(floor);

const grid = new THREE.GridHelper(40, 40, 0x2a2f3a, 0x1a1d24);
grid.position.y = FLOOR_Y + 0.001;
scene.add(grid);

// 床・グリッドをまとめて表示切り替えできるようにする (シネマティック時は非表示)
const floorGroup = { setVisible: (v) => { floor.visible = v; grid.visible = v; } };

// ---------------------------------------------------------------------------
// 球体障害物
// ---------------------------------------------------------------------------
const sphereRadius = 0.6;
const sphereMesh = new THREE.Mesh(
  new THREE.SphereGeometry(sphereRadius, 32, 32),
  new THREE.MeshStandardMaterial({ color: 0xe0663a, roughness: 0.6, metalness: 0.1 })
);
sphereMesh.position.set(0, -0.9, 0.2);
sphereMesh.castShadow = true;
sphereMesh.receiveShadow = true;
sphereMesh.visible = false;
scene.add(sphereMesh);

// ---------------------------------------------------------------------------
// 布とその three.js メッシュ
// ---------------------------------------------------------------------------
let cloth, clothMesh, clothGeometry, grabber, wireMesh;
let pinMarkers, pinMarkerGeometry; // 固定点を示す黄色いマーカー
const wind = new Wind();

// 追加の布 (布同士の衝突デモ用)。主布 cloth に対する副次的な布。
const extraCloths = [];
const extraRenders = []; // { cloth, geometry, mesh }

// 粒子衝突ソルバと設定
const collisionSolver = new ClothCollision();
const collision = {
  selfCollision: true, // 自己衝突
  clothCollision: true, // 布同士の衝突 (副布があるとき)
  thicknessScale: 1.0, // 厚み = 質点間隔 × この倍率
  friction: 0.06, // 接触摩擦
};

// 布メッシュの分割数・間隔・向き (解像度スライダ / プリセットが更新する)
const clothCfg = { numX: 40, numY: 40, spacing: 2.0 / 40, plane: "xy", origin: [0, 0, 0] };

// GPU 大規模モード
let gpuMode = false;
let gpuCloth = null;
const gpuCfg = { res: 128, substeps: 30, stiffness: 30000, damping: 0.03, windDrag: 6 };

// 風向き矢印・ピンマーカー等のオーバーレイ表示 (シネマティック時は非表示)
const overlays = { show: true };

// ---------------------------------------------------------------------------
// 風向き矢印インジケータ
//   向き     = 風向き
//   長さ・色 = 強さ (弱=青緑 → 強=赤)、突風に合わせて脈動
// ---------------------------------------------------------------------------
const windArrow = new THREE.ArrowHelper(
  new THREE.Vector3(1, 0, 0),
  new THREE.Vector3(0, 1.4, 0),
  1,
  0x44d0ff,
  0.35,
  0.22
);
windArrow.visible = false;
scene.add(windArrow);

// 強さを色に写像するためのカラーストップ (青緑 → 黄 → 赤)
const WIND_COLD = new THREE.Color(0x33e0c0);
const WIND_MID = new THREE.Color(0xffd23f);
const WIND_HOT = new THREE.Color(0xff3b30);
const _windColor = new THREE.Color();
const _windDir = new THREE.Vector3();

function windStrengthToColor(t) {
  // t: 0..1 に正規化された強さ
  if (t < 0.5) {
    _windColor.copy(WIND_COLD).lerp(WIND_MID, t / 0.5);
  } else {
    _windColor.copy(WIND_MID).lerp(WIND_HOT, (t - 0.5) / 0.5);
  }
  return _windColor;
}

// HTML ゲージ要素
const gaugeEl = document.getElementById("wind-gauge");
const gaugeValueEl = document.getElementById("wind-value");
const gaugeBeaufortEl = document.getElementById("wind-beaufort");
const gaugeBarEl = document.getElementById("wind-bar-fill");

function beaufortLabel(strength) {
  if (strength < 1) return "無風";
  if (strength < 4) return "そよ風";
  if (strength < 8) return "軽風";
  if (strength < 14) return "強風";
  if (strength < 22) return "暴風";
  return "台風";
}

const WIND_MAX = 30; // GUI 上の強さの最大値 (色・長さの正規化基準)

function updateWindIndicator() {
  if (!wind.enabled || !overlays.show) {
    windArrow.visible = false;
    gaugeEl.style.display = "none";
    return;
  }
  windArrow.visible = true;
  gaugeEl.style.display = "block";

  // 突風込みの実効強さ (布中央付近をサンプル)
  const eff = Math.max(0, wind.currentStrength(0, 0));
  const tNorm = Math.min(1, eff / WIND_MAX);

  // 矢印の向き
  _windDir.set(wind.direction[0], wind.direction[1], wind.direction[2]);
  if (_windDir.lengthSq() < 1e-6) _windDir.set(1, 0, 0);
  _windDir.normalize();
  windArrow.setDirection(_windDir);

  // 長さ (最低長を確保しつつ強さで伸縮)
  const len = 0.4 + tNorm * 2.2;
  windArrow.setLength(len, Math.min(0.4, len * 0.28), Math.min(0.28, len * 0.18));

  // 色
  const col = windStrengthToColor(tNorm);
  windArrow.setColor(col);

  // HTML ゲージ
  gaugeValueEl.textContent = eff.toFixed(1);
  gaugeBeaufortEl.textContent = beaufortLabel(eff);
  gaugeBarEl.style.width = `${Math.min(100, (eff / WIND_MAX) * 100)}%`;
  gaugeBarEl.style.background = `#${col.getHexString()}`;
}

const params = {
  resolution: 40,
  paused: false,
  substeps: 15,
  bendCompliance: 0.02,
  stretchCompliance: 0.0,
  shearCompliance: 0.0001,
  gravity: 9.81,
  damping: 0.003,
  pinMode: "two-corners",
  showWireframe: false,
  clothColor: "#b6bac2",
  windEnabled: false,
  windStrength: 8.0,
  windTurbulence: 0.5,
  windDirX: 1.0,
  windDirY: 0.0,
  windDirZ: 0.3,
  sphereObstacle: false,
  pinEditMode: false,
  // 生地テクスチャ
  useTexture: true,
  weaveTiling: 18, // 生地の織り目の細かさ (布全体での繰り返し回数)
  normalStrength: 0.6, // 法線マップの凹凸の強さ
  useColorMap: false, // 織り目の微細な明暗
  reset: () => cloth.reset(),
};

// 手続き的に生成した生地テクスチャ (法線 / ラフネス / カラー)
const fabric = createFabricTextures({ size: 256, threads: 8, bumpStrength: 2.2 });
for (const t of [fabric.normalMap, fabric.roughnessMap, fabric.colorMap]) {
  t.anisotropy = 8; // ミップ斜め視でのボケを軽減
}

// サテン/シルク表現: sheen で布特有の柔らかい光沢、環境マップの反射で
// なめらかな絹の質感を出す。生地の織り目は法線マップ + ラフネスマップで表現。
// ※ material.anisotropy(異方性ハイライト)は接線属性が必要なため未使用。
const clothMaterial = new THREE.MeshPhysicalMaterial({
  color: params.clothColor,
  roughness: 0.45,
  metalness: 0.0,
  side: THREE.DoubleSide,
  sheen: 0.7,
  sheenRoughness: 0.35,
  sheenColor: new THREE.Color(0xffffff),
  envMapIntensity: 0.45,
  normalMap: fabric.normalMap,
  normalScale: new THREE.Vector2(params.normalStrength, params.normalStrength),
  roughnessMap: fabric.roughnessMap,
});

// 生地テクスチャの有効/無効・タイリングをまとめて反映する
function applyFabricSettings() {
  const on = params.useTexture;
  clothMaterial.normalMap = on ? fabric.normalMap : null;
  clothMaterial.roughnessMap = on ? fabric.roughnessMap : null;
  clothMaterial.map = on && params.useColorMap ? fabric.colorMap : null;
  clothMaterial.normalScale.set(params.normalStrength, params.normalStrength);

  // 縦横比に合わせて繰り返し回数を補正し、織り目が伸びないようにする
  const rep = params.weaveTiling;
  const repX = rep * (clothCfg.numX / clothCfg.numY);
  const repY = rep;
  for (const t of [fabric.normalMap, fabric.roughnessMap, fabric.colorMap]) {
    t.repeat.set(repX, repY);
  }
  clothMaterial.needsUpdate = true;
}
applyFabricSettings();

function buildCloth() {
  // 既存メッシュを破棄
  if (clothMesh) {
    scene.remove(clothMesh);
    clothGeometry.dispose();
  }
  if (wireMesh) scene.remove(wireMesh);
  clearExtraCloths(); // 主布を作り直すときは副布も消す

  cloth = new ClothPhysics({
    numX: clothCfg.numX,
    numY: clothCfg.numY,
    spacing: clothCfg.spacing,
    plane: clothCfg.plane,
    origin: clothCfg.origin,
    totalMass: 1.0,
  });
  cloth.floorY = FLOOR_Y;
  applyParamsToCloth();

  clothGeometry = new THREE.BufferGeometry();
  clothGeometry.setAttribute("position", new THREE.BufferAttribute(cloth.pos, 3));
  clothGeometry.setAttribute("normal", new THREE.BufferAttribute(cloth.normals, 3));
  clothGeometry.setAttribute("uv", new THREE.BufferAttribute(cloth.uvs, 2));
  clothGeometry.setIndex(new THREE.BufferAttribute(cloth.indices, 1));
  clothGeometry.computeBoundingSphere();
  clothGeometry.computeBoundingBox();

  clothMesh = new THREE.Mesh(clothGeometry, clothMaterial);
  clothMesh.castShadow = true;
  clothMesh.receiveShadow = true;
  // 位置を毎フレーム書き換えるためバウンディング球が実体からずれる。
  // 視錐台カリングで丸ごと消えないよう無効化する。
  clothMesh.frustumCulled = false;
  scene.add(clothMesh);

  wireMesh = new THREE.LineSegments(
    new THREE.WireframeGeometry(clothGeometry),
    new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.2 })
  );
  wireMesh.visible = params.showWireframe;
  scene.add(wireMesh);

  // 固定点マーカー (黄色い点)。座標は毎フレーム更新し、固定点の数だけ描画する。
  if (pinMarkers) {
    scene.remove(pinMarkers);
    pinMarkerGeometry.dispose();
  }
  pinMarkerGeometry = new THREE.BufferGeometry();
  pinMarkerGeometry.setAttribute(
    "position",
    new THREE.BufferAttribute(new Float32Array(cloth.numParticles * 3), 3)
  );
  pinMarkers = new THREE.Points(
    pinMarkerGeometry,
    new THREE.PointsMaterial({
      color: 0xffd23f,
      size: 11,
      sizeAttenuation: false,
      depthTest: false,
    })
  );
  pinMarkers.renderOrder = 2;
  pinMarkers.frustumCulled = false;
  scene.add(pinMarkers);

  grabber = new Grabber(camera, renderer, cloth, clothMesh);

  // 布の縦横比が変わったのでテクスチャのタイリングを合わせ直す
  applyFabricSettings();
}

// --- 副布 (布同士の衝突デモ用) ---------------------------------------------

// 布物理オブジェクトから three.js メッシュを作って scene に追加する
function addExtraCloth(clothObj, color) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(clothObj.pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(clothObj.normals, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(clothObj.uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(clothObj.indices, 1));
  geo.computeBoundingSphere();

  // 主布マテリアルを複製して色だけ変える (見分けやすく)
  const mat = clothMaterial.clone();
  mat.color = new THREE.Color(color);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  scene.add(mesh);

  clothObj.computeNormals();
  extraCloths.push(clothObj);
  extraRenders.push({ cloth: clothObj, geometry: geo, mesh });
}

function clearExtraCloths() {
  for (const r of extraRenders) {
    scene.remove(r.mesh);
    r.geometry.dispose();
    r.mesh.material.dispose();
  }
  extraCloths.length = 0;
  extraRenders.length = 0;
}

// --- ワールド更新 (全布を歩調を合わせてステップし衝突を挟む) -----------------

function stepWorld(dt, substeps) {
  if (!(dt > 0) || substeps < 1) return;
  const list = extraCloths.length ? [cloth, ...extraCloths] : [cloth];
  const sdt = dt / substeps;
  const w = wind.enabled ? wind : null;
  const thickness = clothCfg.spacing * collision.thicknessScale;
  const doCollision =
    collision.selfCollision || (collision.clothCollision && list.length > 1);

  for (let s = 0; s < substeps; s++) {
    for (const c of list) c.preSolve(sdt, w);
    for (const c of list) c.solveConstraints(sdt);
    if (doCollision) {
      collisionSolver.resolve(list, {
        thickness,
        friction: collision.friction,
        self: collision.selfCollision,
        between: collision.clothCollision,
      });
    }
    for (const c of list) c.postSolve(sdt);
  }
  for (const c of list) c.computeNormals();
}

// 固定点マーカーの座標を現在のピン状態に合わせて更新する
function updatePinMarkers() {
  pinMarkers.visible = overlays.show;
  if (!overlays.show) return;
  const arr = pinMarkerGeometry.attributes.position.array;
  let count = 0;
  for (let id = 0; id < cloth.numParticles; id++) {
    if (cloth.invMass[id] === 0) {
      arr[count * 3] = cloth.pos[id * 3];
      arr[count * 3 + 1] = cloth.pos[id * 3 + 1];
      arr[count * 3 + 2] = cloth.pos[id * 3 + 2];
      count++;
    }
  }
  pinMarkerGeometry.setDrawRange(0, count);
  pinMarkerGeometry.attributes.position.needsUpdate = true;
}

// 指定した布に共通パラメータ (compliance/重力/減衰/床/球) を適用する。
// ピンモードは布ごとに異なりうるので、pinMode を渡さなければ触らない。
function applyParamsToClothObj(c, { pinMode } = {}) {
  c.bendCompliance = params.bendCompliance;
  c.stretchCompliance = params.stretchCompliance;
  c.shearCompliance = params.shearCompliance;
  c.gravity[1] = -params.gravity;
  c.velDamping = params.damping;
  c.floorY = FLOOR_Y;
  if (pinMode !== undefined) c.setPinMode(pinMode);
  c.sphere = params.sphereObstacle
    ? {
        center: [sphereMesh.position.x, sphereMesh.position.y, sphereMesh.position.z],
        radius: sphereRadius,
      }
    : null;
}

function applyParamsToCloth() {
  applyParamsToClothObj(cloth, { pinMode: params.pinMode });
  for (const c of extraCloths) applyParamsToClothObj(c);
}

buildCloth();

// ---------------------------------------------------------------------------
// GUI
// ---------------------------------------------------------------------------
const gui = new GUI({ title: "Cloth Simulation" });

const fSim = gui.addFolder("シミュレーション");
fSim.add(params, "paused").name("一時停止");
fSim.add(params, "substeps", 1, 40, 1).name("サブステップ");
fSim.add(params, "gravity", 0, 30, 0.1).name("重力").onChange(applyParamsToCloth);
fSim.add(params, "damping", 0, 0.05, 0.001).name("減衰").onChange(applyParamsToCloth);
fSim.add(params, "reset").name("リセット");

const fCloth = gui.addFolder("布");
fCloth
  .add(params, "resolution", 8, 100, 1)
  .name("解像度")
  .onFinishChange((v) => {
    clothCfg.numX = v;
    clothCfg.numY = v;
    clothCfg.spacing = 2.0 / v;
    buildCloth();
  });
fCloth
  .add(params, "bendCompliance", 0, 0.2, 0.001)
  .name("曲げやわらかさ")
  .onChange(applyParamsToCloth);
fCloth
  .add(params, "stretchCompliance", 0, 0.01, 0.0001)
  .name("伸びやすさ")
  .onChange(applyParamsToCloth);
fCloth
  .add(params, "pinMode", [
    "two-corners",
    "top-row",
    "four-corners",
    "left-edge",
    "left-corners",
    "none",
  ])
  .name("固定プリセット")
  .onChange(applyParamsToCloth);
fCloth
  .add(params, "pinEditMode")
  .name("ピン編集モード")
  .onChange(setPinEditMode);
fCloth.add({ clearPins: () => cloth.setPinMode("none") }, "clearPins").name("全ピン解除");
fCloth.addColor(params, "clothColor").name("色").onChange((v) => {
  clothMaterial.color.set(v);
});
fCloth.add(params, "showWireframe").name("ワイヤーフレーム").onChange((v) => {
  wireMesh.visible = v;
});

const fTexture = fCloth.addFolder("生地テクスチャ");
fTexture.add(params, "useTexture").name("有効").onChange(applyFabricSettings);
fTexture.add(params, "normalStrength", 0, 2, 0.01).name("凹凸の強さ").onChange(applyFabricSettings);
fTexture.add(params, "weaveTiling", 2, 60, 1).name("織り目の細かさ").onChange(applyFabricSettings);
fTexture.add(params, "useColorMap").name("織り目の明暗").onChange(applyFabricSettings);

const fWind = gui.addFolder("風");
fWind.add(params, "windEnabled").name("有効").onChange((v) => (wind.enabled = v));
fWind.add(params, "windStrength", 0, 30, 0.1).name("強さ").onChange((v) => (wind.strength = v));
fWind.add(params, "windTurbulence", 0, 1.5, 0.01).name("乱流").onChange((v) => (wind.turbulence = v));
fWind.add(params, "windDirX", -1, 1, 0.01).name("風向 X").onChange(updateWindDir);
fWind.add(params, "windDirY", -1, 1, 0.01).name("風向 Y").onChange(updateWindDir);
fWind.add(params, "windDirZ", -1, 1, 0.01).name("風向 Z").onChange(updateWindDir);

const fAero = fWind.addFolder("空気抵抗");
fAero.add(wind, "areaDrag").name("面積ベース (精密)");
fAero.add(wind, "dragCoeff", 0, 4, 0.05).name("抗力係数");

const fWave = fWind.addFolder("進行波 (うねり)");
fWave.add(wind.wave, "enabled").name("有効");
fWave.add(wind.wave, "amplitude", 0, 20, 0.1).name("強さ");
fWave.add(wind.wave, "length", 0.3, 5, 0.05).name("波長");
fWave.add(wind.wave, "speed", 0, 8, 0.1).name("速度");

const fObstacle = gui.addFolder("障害物");
fObstacle.add(params, "sphereObstacle").name("球体").onChange((v) => {
  sphereMesh.visible = v;
  applyParamsToCloth();
});

const fCollision = gui.addFolder("衝突");
fCollision.add(collision, "selfCollision").name("自己衝突");
fCollision.add(collision, "clothCollision").name("布同士");
fCollision.add(collision, "thicknessScale", 0.5, 3, 0.05).name("厚み (×間隔)");
fCollision.add(collision, "friction", 0, 0.5, 0.01).name("摩擦");

function updateWindDir() {
  wind.direction[0] = params.windDirX;
  wind.direction[1] = params.windDirY;
  wind.direction[2] = params.windDirZ;
}
updateWindDir();

// ---------------------------------------------------------------------------
// ポストプロセス (シネマティック)
//   RenderPass → 被写界深度(Bokeh) → Bloom → ビネット → フィルムグレイン → 出力
//   OutputPass が最後にトーンマッピングと色空間変換を行う。
// ---------------------------------------------------------------------------
const post = {
  enabled: false,
  bloom: true,
  bloomStrength: 0.32,
  bloomRadius: 0.5,
  bloomThreshold: 0.9,
  dof: true,
  focus: 4.4,
  aperture: 1.6,
  maxblur: 0.006,
  vignette: true,
  vignetteDarkness: 1.25,
  grain: true,
  grainAmount: 0.28,
};

const composer = new EffectComposer(renderer);
composer.setSize(window.innerWidth, window.innerHeight);
composer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

const renderPass = new RenderPass(scene, camera);
composer.addPass(renderPass);

const bokehPass = new BokehPass(scene, camera, {
  focus: post.focus,
  aperture: post.aperture * 0.001,
  maxblur: post.maxblur,
});
composer.addPass(bokehPass);

const bloomPass = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  post.bloomStrength,
  post.bloomRadius,
  post.bloomThreshold
);
composer.addPass(bloomPass);

const vignettePass = new ShaderPass(VignetteShader);
vignettePass.uniforms.offset.value = 1.1;
vignettePass.uniforms.darkness.value = post.vignetteDarkness;
composer.addPass(vignettePass);

const filmPass = new FilmPass(post.grainAmount);
composer.addPass(filmPass);

composer.addPass(new OutputPass());

function syncPostToggles() {
  bokehPass.enabled = post.enabled && post.dof;
  bloomPass.enabled = post.enabled && post.bloom;
  vignettePass.enabled = post.enabled && post.vignette;
  filmPass.enabled = post.enabled && post.grain;
}
syncPostToggles();

const fVisual = gui.addFolder("ビジュアル");
fVisual.add(overlays, "show").name("操作オーバーレイ表示");
fVisual.add(post, "enabled").name("ポスト処理").onChange(syncPostToggles);
fVisual
  .add(renderer, "toneMappingExposure", 0.2, 2.5, 0.01)
  .name("露出");
fVisual.add(post, "bloom").name("Bloom").onChange(syncPostToggles);
fVisual.add(post, "bloomStrength", 0, 2, 0.01).name("Bloom強さ").onChange((v) => (bloomPass.strength = v));
fVisual.add(post, "bloomThreshold", 0, 1, 0.01).name("Bloom閾値").onChange((v) => (bloomPass.threshold = v));
fVisual.add(post, "dof").name("被写界深度").onChange(syncPostToggles);
fVisual.add(post, "focus", 1, 10, 0.05).name("ピント距離").onChange((v) => (bokehPass.uniforms.focus.value = v));
fVisual.add(post, "aperture", 0, 6, 0.05).name("ボケ量").onChange((v) => (bokehPass.uniforms.aperture.value = v * 0.001));
fVisual.add(post, "vignette").name("ビネット").onChange(syncPostToggles);
fVisual.add(post, "grain").name("グレイン").onChange(syncPostToggles);
fVisual.add(post, "grainAmount", 0, 1, 0.01).name("グレイン量").onChange((v) => (filmPass.uniforms.intensity.value = v));

// ---------------------------------------------------------------------------
// シーンプリセット
// ---------------------------------------------------------------------------
function refreshGui() {
  gui.controllersRecursive().forEach((c) => c.updateDisplay());
}

// リファレンス動画のような「流れるシルクのリボン」
function applySilkRibbon() {
  exitGpuMode();
  clothCfg.numX = 96;
  clothCfg.numY = 30;
  clothCfg.spacing = 0.05;
  clothCfg.plane = "xy";
  clothCfg.origin = [0, 0, 0];
  params.pinMode = "left-edge";
  params.gravity = 2.5;
  params.damping = 0.02;
  params.substeps = 15;
  params.clothColor = "#b6bac2";
  clothMaterial.color.set(params.clothColor);
  buildCloth();

  wind.enabled = true;
  params.windEnabled = true;
  wind.strength = 5.0;
  params.windStrength = 5.0;
  wind.turbulence = 0.3;
  params.windTurbulence = 0.3;
  wind.direction[0] = 1; wind.direction[1] = 0.05; wind.direction[2] = 0.25;
  params.windDirX = 1; params.windDirY = 0.05; params.windDirZ = 0.25;
  wind.wave.enabled = true;
  wind.wave.amplitude = 7.0;
  wind.wave.length = 1.7;
  wind.wave.speed = 2.6;

  floorGroup.setVisible(false);
  overlays.show = false; // 風向き矢印・ピンマーカーを隠してクリーンな絵に
  renderer.toneMappingExposure = 1.0;
  post.enabled = true; // シネマティックなのでポスト処理を有効化
  syncPostToggles();

  camera.position.set(0.2, 0.3, 5.2);
  controls.target.set(0, -0.1, 0);
  controls.update();
  refreshGui();
}

// インタラクティブなサンドボックス (元の設定)
function applySandbox() {
  exitGpuMode();
  clothCfg.numX = 40;
  clothCfg.numY = 40;
  clothCfg.spacing = 2.0 / 40;
  clothCfg.plane = "xy";
  clothCfg.origin = [0, 0, 0];
  params.pinMode = "two-corners";
  params.gravity = 9.81;
  params.damping = 0.003;
  buildCloth();

  wind.enabled = false;
  params.windEnabled = false;
  wind.wave.enabled = false;

  floorGroup.setVisible(true);
  overlays.show = true;
  renderer.toneMappingExposure = 1.0;
  post.enabled = false; // サンドボックスはポスト処理オフ
  syncPostToggles();

  camera.position.set(0, 0.5, 4.5);
  controls.target.set(0, -0.2, 0);
  controls.update();
  refreshGui();
}

// 2枚の水平な布を球に落として重ねる (布同士の衝突デモ)
function applyTwoCloths() {
  exitGpuMode();
  params.gravity = 9.81;
  params.damping = 0.02;
  params.substeps = 15;
  params.pinMode = "none";
  params.clothColor = "#b6bac2";
  clothMaterial.color.set(params.clothColor);

  // 球体を中央に置く
  params.sphereObstacle = true;
  sphereMesh.visible = true;
  sphereMesh.position.set(0, -0.5, 0);

  // 主布: 水平シート (低い方)
  clothCfg.numX = 40;
  clothCfg.numY = 40;
  clothCfg.spacing = 0.05;
  clothCfg.plane = "xz";
  clothCfg.origin = [-0.1, 0.6, 0];
  buildCloth(); // extraCloths もクリアされる

  // 副布: もう1枚を少し上・横にずらして落とす
  const c2 = new ClothPhysics({
    numX: 40,
    numY: 40,
    spacing: 0.05,
    plane: "xz",
    origin: [0.1, 1.1, 0.05],
    totalMass: 1.0,
  });
  applyParamsToClothObj(c2, { pinMode: "none" });
  addExtraCloth(c2, "#d99a5b"); // 暖色で見分ける

  collision.selfCollision = true;
  collision.clothCollision = true;

  wind.enabled = false;
  params.windEnabled = false;
  wind.wave.enabled = false;

  floorGroup.setVisible(true);
  overlays.show = true;
  renderer.toneMappingExposure = 1.0;
  post.enabled = false;
  syncPostToggles();

  camera.position.set(0, 1.2, 4.2);
  controls.target.set(0, -0.3, 0);
  controls.update();
  refreshGui();
}

// GPU 大規模モードを抜けて CPU 布に戻す
function exitGpuMode() {
  if (gpuCloth) {
    scene.remove(gpuCloth.mesh);
    gpuCloth.dispose();
    gpuCloth = null;
  }
  gpuMode = false;
  if (clothMesh) clothMesh.visible = true;
}

// GPU (GPGPU) で動く大規模クロス
function applyGpuLarge() {
  // CPU 布・副布を隠す
  if (clothMesh) clothMesh.visible = false;
  if (wireMesh) wireMesh.visible = false;
  clearExtraCloths();

  // GPU 布を (再) 生成
  if (gpuCloth) {
    scene.remove(gpuCloth.mesh);
    gpuCloth.dispose();
  }
  const res = gpuCfg.res;
  const spacing = 3.0 / res; // 幅 ~3 の布
  gpuCloth = new GpuCloth(renderer, { res, spacing, floorY: FLOOR_Y });
  gpuCloth.setColor(params.clothColor);
  gpuCloth.setSphere(
    params.sphereObstacle
      ? {
          center: [sphereMesh.position.x, sphereMesh.position.y, sphereMesh.position.z],
          radius: sphereRadius,
        }
      : null
  );
  scene.add(gpuCloth.mesh);
  gpuMode = true;

  // 風を有効化して大きくはためかせる
  wind.enabled = true;
  params.windEnabled = true;
  wind.strength = 6;
  params.windStrength = 6;
  wind.turbulence = 0.6;
  params.windTurbulence = 0.6;
  wind.direction[0] = 0.6; wind.direction[1] = 0.1; wind.direction[2] = 1.0;
  params.windDirX = 0.6; params.windDirY = 0.1; params.windDirZ = 1.0;

  floorGroup.setVisible(true);
  overlays.show = false; // ピンマーカー等は GPU 布に無いので隠す
  post.enabled = false;
  syncPostToggles();
  renderer.toneMappingExposure = 1.0;

  camera.position.set(0, 0.2, 4.6);
  controls.target.set(0, -0.4, 0);
  controls.update();
  refreshGui();
}

const fScene = gui.addFolder("シーンプリセット");
fScene.add({ silk: applySilkRibbon }, "silk").name("🎬 シルクのリボン");
fScene.add({ sandbox: applySandbox }, "sandbox").name("🧪 サンドボックス");
fScene.add({ two: applyTwoCloths }, "two").name("🧻 2枚の布 (衝突)");
fScene.add({ gpu: applyGpuLarge }, "gpu").name("⚡ GPU 大規模");

const fGpu = gui.addFolder("GPU設定");
fGpu
  .add(gpuCfg, "res", [64, 96, 128, 192, 256])
  .name("解像度")
  .onChange(() => {
    if (gpuMode) applyGpuLarge(); // 再生成
  });
fGpu.add(gpuCfg, "substeps", 5, 60, 1).name("サブステップ");
fGpu.add(gpuCfg, "stiffness", 2000, 120000, 500).name("剛性 (バネ)");
fGpu.add(gpuCfg, "damping", 0, 0.1, 0.005).name("減衰");
fGpu.add(gpuCfg, "windDrag", 0, 20, 0.1).name("風の抗力");

// ---------------------------------------------------------------------------
// マウス操作
//   通常モード:
//     布の上をドラッグ → 一時的につかむ (離すと物理に戻る)
//     何もない所をドラッグ → 視点回転
//   ピン編集モード:
//     布上の頂点をクリック → その頂点のピンを ON/OFF
//     ピン(頂点)をドラッグ → 固定点をその場所へ移動して固定
//     何もない所をドラッグ → 視点回転
//   いずれも capture フェーズで先にレイキャストし、布に当たったときだけ
//   controls を無効化して OrbitControls の回転が始まらないようにする。
// ---------------------------------------------------------------------------
const DRAG_THRESHOLD = 5; // これ以上動いたらクリックではなくドラッグ扱い (px)
const edit = { id: -1, distance: 0, downX: 0, downY: 0, moved: false, wasPinned: false };

const infoEl = document.getElementById("info");
const INFO_NORMAL =
  "<b>Cloth Simulation (XPBD)</b><br />布の上をドラッグ → つかむ / 何もない所をドラッグ → 視点回転 / ホイール(2本指) → ズーム";
const INFO_EDIT =
  "<b>ピン編集モード</b><br />頂点をクリック → 固定/解除 / ピンをドラッグ → 固定位置を移動 / 何もない所をドラッグ → 視点回転";

function setPinEditMode(on) {
  params.pinEditMode = on;
  infoEl.innerHTML = on ? INFO_EDIT : INFO_NORMAL;
}

renderer.domElement.addEventListener(
  "pointerdown",
  (e) => {
    if (e.button !== 0) return; // 左ボタンのみ判定

    if (params.pinEditMode) {
      const picked = grabber.pick(e);
      if (picked) {
        edit.id = picked.id;
        edit.distance = picked.distance;
        edit.downX = e.clientX;
        edit.downY = e.clientY;
        edit.moved = false;
        edit.wasPinned = cloth.isPinned(edit.id);
        // ドラッグで動かせるよう、押下中は一旦固定しておく
        cloth.pin(edit.id);
        controls.enabled = false;
      }
      return;
    }

    // 通常モード: つかむ
    if (grabber.start(e)) {
      controls.enabled = false;
    }
  },
  { capture: true }
);

window.addEventListener("pointermove", (e) => {
  if (params.pinEditMode) {
    if (edit.id < 0) return;
    if (!edit.moved) {
      const dx = e.clientX - edit.downX;
      const dy = e.clientY - edit.downY;
      if (dx * dx + dy * dy > DRAG_THRESHOLD * DRAG_THRESHOLD) edit.moved = true;
    }
    if (edit.moved) {
      const p = grabber.worldAt(e, edit.distance);
      cloth.setParticlePosition(edit.id, p.x, p.y, p.z);
      // 一時停止中でもドラッグ結果が反映されるよう更新フラグを立てる
      clothGeometry.attributes.position.needsUpdate = true;
    }
    return;
  }

  if (grabber.active) grabber.move(e);
});

window.addEventListener("pointerup", () => {
  if (params.pinEditMode) {
    if (edit.id >= 0) {
      if (!edit.moved) {
        // クリック(動かさず離した) → 固定状態をトグル
        if (edit.wasPinned) cloth.unpin(edit.id);
        else cloth.pin(edit.id);
      }
      // ドラッグした場合は移動後の位置で固定したまま (何もしない)
      edit.id = -1;
      controls.enabled = true;
    }
    return;
  }

  if (grabber.active) {
    grabber.end();
    controls.enabled = true;
  }
});

// ---------------------------------------------------------------------------
// メインループ
// ---------------------------------------------------------------------------
const clock = new THREE.Clock();
let frameCount = 0;
let accumTime = 0;
let displayedFps = 0;

function animate() {
  requestAnimationFrame(animate);
  const rawDt = clock.getDelta();
  const dt = Math.min(rawDt, 1 / 30); // スパイク対策で上限を設ける

  if (!params.paused) {
    if (gpuMode && gpuCloth) {
      // GPU 大規模モード: 計算も描画用の位置更新も GPU 側で完結
      wind.update(dt);
      gpuCloth.update(dt, gpuCfg.substeps, {
        gravity: params.gravity,
        wind,
        stiffness: gpuCfg.stiffness,
        damping: gpuCfg.damping,
        windDrag: gpuCfg.windDrag,
      });
    } else {
      wind.update(dt);
      stepWorld(dt, params.substeps);

      clothGeometry.attributes.position.needsUpdate = true;
      clothGeometry.attributes.normal.needsUpdate = true;
      clothGeometry.computeBoundingSphere();

      // 副布のジオメトリも更新
      for (const r of extraRenders) {
        r.geometry.attributes.position.needsUpdate = true;
        r.geometry.attributes.normal.needsUpdate = true;
        r.geometry.computeBoundingSphere();
      }

      if (params.showWireframe) {
        // ワイヤーフレームは位置更新のたびに作り直すと重いので簡易的に更新
        wireMesh.geometry.dispose();
        wireMesh.geometry = new THREE.WireframeGeometry(clothGeometry);
      }
    }
  }

  updateWindIndicator();
  updatePinMarkers();

  controls.update();
  if (post.enabled) {
    composer.render(dt);
  } else {
    renderer.render(scene, camera);
  }

  // FPS 表示
  frameCount++;
  accumTime += rawDt;
  if (accumTime >= 0.5) {
    displayedFps = Math.round(frameCount / accumTime);
    frameCount = 0;
    accumTime = 0;
  }
  if (gpuMode && gpuCloth) {
    const n = gpuCloth.numParticles;
    statsEl.textContent = `${displayedFps} fps  |  GPU  |  ${n.toLocaleString()} 質点  |  ${((gpuCloth.res - 1) ** 2 * 2).toLocaleString()} 三角形`;
  } else {
    statsEl.textContent = `${displayedFps} fps  |  ${cloth.numParticles} 質点  |  ${cloth.indices.length / 3} 三角形`;
  }
}
animate();

// ---------------------------------------------------------------------------
// リサイズ
// ---------------------------------------------------------------------------
window.addEventListener("resize", () => {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  composer.setSize(w, h);
  bloomPass.setSize(w, h);
});
