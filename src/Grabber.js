import * as THREE from "three";

/**
 * Grabber — マウスで布の質点をつかんで動かすための補助クラス。
 *
 * レイキャストで布メッシュ上の交点を求め、最も近い質点を一時的に固定 (invMass=0)
 * してカメラに正対する平面上でドラッグする。離すと元の質量に戻す。
 */
export class Grabber {
  constructor(camera, renderer, cloth, clothMesh) {
    this.camera = camera;
    this.renderer = renderer;
    this.cloth = cloth;
    this.clothMesh = clothMesh;

    this.raycaster = new THREE.Raycaster();
    this.raycaster.params.Points = { threshold: 0.05 };
    this.pointer = new THREE.Vector2();

    this.grabbedId = -1;
    this.grabbedInvMass = 0;
    this.distance = 0;
    this.plane = new THREE.Plane();
    this.intersection = new THREE.Vector3();
    this.active = false;
  }

  _updatePointer(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  }

  /**
   * レイキャストして布上で最も近い質点を返す (状態は変えない)。
   * @returns {{id:number, distance:number}|null}
   */
  pick(event) {
    this._updatePointer(event);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObject(this.clothMesh);
    if (hits.length === 0) return null;

    const hit = hits[0];
    const face = hit.face;
    const candidates = [face.a, face.b, face.c];
    let best = -1;
    let bestD = Infinity;
    const p = hit.point;
    for (const id of candidates) {
      const dx = this.cloth.pos[id * 3] - p.x;
      const dy = this.cloth.pos[id * 3 + 1] - p.y;
      const dz = this.cloth.pos[id * 3 + 2] - p.z;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bestD) {
        bestD = d;
        best = id;
      }
    }
    return { id: best, distance: hit.distance };
  }

  /** カメラからの距離 distance を保ったまま、現在のポインタ位置のワールド座標を返す */
  worldAt(event, distance, out = new THREE.Vector3()) {
    this._updatePointer(event);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const ray = this.raycaster.ray;
    return out.copy(ray.origin).addScaledVector(ray.direction, distance);
  }

  start(event) {
    const picked = this.pick(event);
    if (!picked) return false;
    const best = picked.id;

    this.grabbedId = best;
    this.grabbedInvMass = this.cloth.invMass[best];
    this.cloth.invMass[best] = 0; // つかんでいる間は固定

    this.distance = picked.distance;
    this.active = true;
    return true;
  }

  move(event) {
    if (!this.active || this.grabbedId < 0) return;
    this._updatePointer(event);
    this.raycaster.setFromCamera(this.pointer, this.camera);

    // カメラ視線方向に垂直で、つかんだ点を通る平面上へ投影
    const ray = this.raycaster.ray;
    const target = ray.origin.clone().add(ray.direction.clone().multiplyScalar(this.distance));
    this.cloth.setParticlePosition(this.grabbedId, target.x, target.y, target.z);
  }

  end() {
    if (this.grabbedId >= 0) {
      this.cloth.invMass[this.grabbedId] = this.grabbedInvMass;
    }
    this.grabbedId = -1;
    this.active = false;
  }
}
