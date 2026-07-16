/**
 * SpatialHash — 粒子の近傍探索を O(1) 近くで行うための空間ハッシュ格子。
 *
 * Matthias Müller "Ten Minute Physics #15 Self Collision" のハッシュを参考に実装。
 * セル幅 spacing の無限格子を、カウントソートで密な配列に詰めて表現する。
 */
export class SpatialHash {
  constructor(spacing, maxNumObjects) {
    this.spacing = spacing;
    this.tableSize = 2 * maxNumObjects;
    this.cellStart = new Int32Array(this.tableSize + 1);
    this.cellEntries = new Int32Array(maxNumObjects);
    this.queryIds = new Int32Array(maxNumObjects);
    this.querySize = 0;
    this.maxNumObjects = maxNumObjects;
  }

  _hashCoords(xi, yi, zi) {
    const h = (xi * 92837111) ^ (yi * 689287499) ^ (zi * 283923481);
    return Math.abs(h) % this.tableSize;
  }

  _intCoord(c) {
    return Math.floor(c / this.spacing);
  }

  _hashPos(pos, nr) {
    return this._hashCoords(
      this._intCoord(pos[3 * nr]),
      this._intCoord(pos[3 * nr + 1]),
      this._intCoord(pos[3 * nr + 2])
    );
  }

  /** pos (フラット配列) の先頭 numObjects 個をハッシュ格子に登録する。 */
  create(pos, numObjects) {
    const num = Math.min(numObjects, this.cellEntries.length);
    this.cellStart.fill(0);

    // 各セルの粒子数を数える
    for (let i = 0; i < num; i++) {
      const h = this._hashPos(pos, i);
      this.cellStart[h]++;
    }
    // 累積和 (部分和) にして各セルの開始位置を確定
    let start = 0;
    for (let i = 0; i < this.tableSize; i++) {
      start += this.cellStart[i];
      this.cellStart[i] = start;
    }
    this.cellStart[this.tableSize] = start;
    // 粒子をセルへ配置
    for (let i = 0; i < num; i++) {
      const h = this._hashPos(pos, i);
      this.cellStart[h]--;
      this.cellEntries[this.cellStart[h]] = i;
    }
  }

  /** 粒子 nr の周囲 maxDist 以内にある候補を queryIds に集める。 */
  query(pos, nr, maxDist) {
    const x0 = this._intCoord(pos[3 * nr] - maxDist);
    const y0 = this._intCoord(pos[3 * nr + 1] - maxDist);
    const z0 = this._intCoord(pos[3 * nr + 2] - maxDist);
    const x1 = this._intCoord(pos[3 * nr] + maxDist);
    const y1 = this._intCoord(pos[3 * nr + 1] + maxDist);
    const z1 = this._intCoord(pos[3 * nr + 2] + maxDist);

    this.querySize = 0;
    for (let xi = x0; xi <= x1; xi++) {
      for (let yi = y0; yi <= y1; yi++) {
        for (let zi = z0; zi <= z1; zi++) {
          const h = this._hashCoords(xi, yi, zi);
          const start = this.cellStart[h];
          const end = this.cellStart[h + 1];
          for (let i = start; i < end; i++) {
            this.queryIds[this.querySize++] = this.cellEntries[i];
          }
        }
      }
    }
  }
}
