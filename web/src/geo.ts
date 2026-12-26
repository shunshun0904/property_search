import { Matrix4, Vector3 } from "three";

const RAD = Math.PI / 180;
const A = 6378137;
const E2 = 0.00669437999014;

/** 東京23区の楕円体高と標高の差（m）。PLATEAUの建物は楕円体高、国土地理院の標高は海面からの高さ */
export const GEOID = 36.2;

function ecef(lat: number, lon: number, h: number, out = new Vector3()): Vector3 {
  const sinLat = Math.sin(lat * RAD);
  const cosLat = Math.cos(lat * RAD);
  const n = A / Math.sqrt(1 - E2 * sinLat * sinLat);
  return out.set(
    (n + h) * cosLat * Math.cos(lon * RAD),
    (n + h) * cosLat * Math.sin(lon * RAD),
    (n * (1 - E2) + h) * sinLat,
  );
}

const ORIGIN = { lat: 35.6812, lon: 139.7671 };

/** 地球中心座標から、東京駅を原点とする座標（x=東、y=上、z=南、単位m）への変換 */
export const ECEF_TO_LOCAL = (() => {
  const { lat, lon } = ORIGIN;
  const [sa, ca, so, co] = [Math.sin(lat * RAD), Math.cos(lat * RAD), Math.sin(lon * RAD), Math.cos(lon * RAD)];
  const east = new Vector3(-so, co, 0);
  const up = new Vector3(ca * co, ca * so, sa);
  const south = new Vector3(sa * co, sa * so, -ca);
  const o = ecef(lat, lon, GEOID);
  return new Matrix4()
    .makeBasis(east, up, south)
    .transpose()
    .multiply(new Matrix4().makeTranslation(-o.x, -o.y, -o.z));
})();

/** 緯度経度と標高から画面内の座標を求める */
export function toLocal(lat: number, lon: number, elevation: number, out = new Vector3()): Vector3 {
  return ecef(lat, lon, elevation + GEOID, out).applyMatrix4(ECEF_TO_LOCAL);
}

export const lonToTile = (lon: number, z: number) => ((lon + 180) / 360) * 2 ** z;
export const latToTile = (lat: number, z: number) => ((1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2) * 2 ** z;
export const tileToLon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
export const tileToLat = (y: number, z: number) => Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) / RAD;
