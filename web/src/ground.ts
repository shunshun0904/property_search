import {
  BufferAttribute, BufferGeometry, type Camera, Group, LinearFilter, LinearMipmapLinearFilter, Mesh,
  ShaderMaterial, Texture, Vector3, type IUniform,
} from "three";
import { latToTile, lonToTile, tileToLat, tileToLon, toLocal } from "./geo.ts";

const TILES = "https://cyberjapandata.gsi.go.jp/xyz";
const ROOT_Z = 12;
const MAX_Z = 17;
const DEM_Z = 14;
const SEGMENTS = 24;
const BOUNDS = { west: 139.5, south: 35.48, east: 139.98, north: 35.86 };
/** 使われなくなった細かいタイルを捨てるまでの時間 */
const KEEP_MS = 15_000;

async function bitmap(url: string, raw = false): Promise<ImageBitmap | undefined> {
  const res = await fetch(url);
  if (!res.ok) return undefined; // 海上など、タイルが無い場所
  const options: ImageBitmapOptions = raw
    ? { colorSpaceConversion: "none", premultiplyAlpha: "none" }
    : { imageOrientation: "flipY" };
  return createImageBitmap(await res.blob(), options);
}

const demCache = new Map<string, Promise<Float32Array | undefined>>();

/** 国土地理院の標高タイル。1画素のRGBが0.01m単位の標高を表し、2^23は値なし（水面など） */
function dem(z: number, x: number, y: number): Promise<Float32Array | undefined> {
  const key = `${z}/${x}/${y}`;
  let entry = demCache.get(key);
  if (!entry) {
    entry = bitmap(`${TILES}/dem_png/${key}.png`, true).then((image) => {
      if (!image) return undefined;
      const canvas = new OffscreenCanvas(256, 256);
      const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
      ctx.drawImage(image, 0, 0);
      const { data } = ctx.getImageData(0, 0, 256, 256);
      return Float32Array.from({ length: 256 * 256 }, (_, i) => {
        const v = data[i * 4]! * 65536 + data[i * 4 + 1]! * 256 + data[i * 4 + 2]!;
        if (v === 2 ** 23) return 0;
        return (v < 2 ** 23 ? v : v - 2 ** 24) * 0.01;
      });
    });
    entry.catch(() => demCache.delete(key));
    demCache.set(key, entry);
  }
  return entry;
}

function sample(grid: Float32Array | undefined, u: number, v: number): number {
  if (!grid) return 0;
  const px = Math.min(Math.max(u * 256 - 0.5, 0), 255);
  const py = Math.min(Math.max(v * 256 - 0.5, 0), 255);
  const [x0, y0] = [Math.floor(px), Math.floor(py)];
  const [x1, y1] = [Math.min(x0 + 1, 255), Math.min(y0 + 1, 255)];
  const [fx, fy] = [px - x0, py - y0];
  const at = (x: number, y: number) => grid[y * 256 + x]!;
  return (at(x0, y0) * (1 - fx) + at(x1, y0) * fx) * (1 - fy) + (at(x0, y1) * (1 - fx) + at(x1, y1) * fx) * fy;
}

/** その地点の標高（m）。調べられなければ0 */
export async function elevationAt(lat: number, lon: number): Promise<number> {
  const [x, y] = [lonToTile(lon, DEM_Z), latToTile(lat, DEM_Z)];
  const grid = await dem(DEM_Z, Math.floor(x), Math.floor(y)).catch(() => undefined);
  return sample(grid, x % 1, y % 1);
}

class Node {
  mesh: Mesh<BufferGeometry, ShaderMaterial> | undefined;
  children: Node[] | undefined;
  splitAt = 0;
  private loading = false;
  readonly center: Vector3;
  readonly size: number;

  constructor(readonly z: number, readonly x: number, readonly y: number) {
    this.center = toLocal(tileToLat(y + 0.5, z), tileToLon(x + 0.5, z), 10);
    this.size = this.center.distanceTo(toLocal(tileToLat(y + 0.5, z), tileToLon(x + 1.5, z), 10));
  }

  load(ground: Ground): void {
    if (this.loading || this.mesh) return;
    this.loading = true;
    const { z, x, y } = this;
    const dz = Math.min(z, DEM_Z);
    const scale = 2 ** (z - dz);
    Promise.all([bitmap(`${TILES}/pale/${z}/${x}/${y}.png`), dem(dz, Math.floor(x / scale), Math.floor(y / scale))])
      .then(([image, grid]) => {
        const texture = new Texture(image);
        texture.flipY = false;
        texture.generateMipmaps = true;
        texture.minFilter = LinearMipmapLinearFilter;
        texture.magFilter = LinearFilter;
        texture.anisotropy = 8;
        texture.needsUpdate = image !== undefined;
        this.mesh = new Mesh(this.geometry(grid, scale), ground.material(texture, image !== undefined));
        this.mesh.visible = false;
        ground.group.add(this.mesh);
      })
      .catch(() => {
        // 通信の失敗。少し待ってから、必要ならもう一度読む
        setTimeout(() => (this.loading = false), 5000);
      });
  }

  private geometry(grid: Float32Array | undefined, scale: number): BufferGeometry {
    const n = SEGMENTS + 1;
    const position = new Float32Array(n * n * 3);
    const uv = new Float32Array(n * n * 2);
    const index: number[] = [];
    const p = new Vector3();
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const [u, v] = [i / SEGMENTS, j / SEGMENTS];
        const h = sample(grid, ((this.x + u) / scale) % 1 || (u === 1 ? 1 : 0), ((this.y + v) / scale) % 1 || (v === 1 ? 1 : 0));
        toLocal(tileToLat(this.y + v, this.z), tileToLon(this.x + u, this.z), h, p).toArray(position, (j * n + i) * 3);
        uv.set([u, 1 - v], (j * n + i) * 2);
        if (i < SEGMENTS && j < SEGMENTS) {
          const a = j * n + i;
          index.push(a, a + n, a + 1, a + 1, a + n, a + n + 1);
        }
      }
    }
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(position, 3));
    g.setAttribute("uv", new BufferAttribute(uv, 2));
    g.setIndex(index);
    return g;
  }

  hide(): void {
    if (this.mesh) this.mesh.visible = false;
    this.children?.forEach((c) => c.hide());
  }

  dispose(): void {
    this.children?.forEach((c) => c.dispose());
    if (!this.mesh) return;
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material.uniforms.map!.value as Texture).dispose();
    this.mesh.material.dispose();
    this.mesh = undefined;
  }
}

/** 国土地理院の淡色地図を標高に沿わせ、青焼き図面の色に変えて敷く */
export class Ground {
  readonly group = new Group();
  private readonly roots: Node[] = [];
  private readonly eye = new Vector3();

  constructor(private readonly shared: Record<string, IUniform>) {
    for (let x = Math.floor(lonToTile(BOUNDS.west, ROOT_Z)); x <= lonToTile(BOUNDS.east, ROOT_Z); x++) {
      for (let y = Math.floor(latToTile(BOUNDS.north, ROOT_Z)); y <= latToTile(BOUNDS.south, ROOT_Z); y++) {
        this.roots.push(new Node(ROOT_Z, x, y));
      }
    }
  }

  material(map: Texture, hasMap: boolean): ShaderMaterial {
    return new ShaderMaterial({
      uniforms: { ...this.shared, map: { value: map }, hasMap: { value: hasMap ? 1 : 0 } },
      vertexShader: /* glsl */ `
        varying vec2 vUv; varying float vDist;
        void main() {
          vUv = uv;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vDist = -mv.z;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D map; uniform float hasMap; uniform vec3 uField, uEdge; uniform float uFade;
        varying vec2 vUv; varying float vDist;
        void main() {
          float lum = dot(texture2D(map, vUv).rgb, vec3(0.3, 0.59, 0.11));
          float ink = hasMap * smoothstep(0.02, 0.5, 1.0 - lum);
          vec3 c = mix(uField * 0.86, uEdge, ink * 0.62);
          gl_FragColor = vec4(mix(uField, c, exp(-vDist * uFade)), 1.0);
          #include <colorspace_fragment>
        }`,
      // 建物の底面と重なってちらつかないよう、わずかに奥へずらす
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
  }

  update(camera: Camera): void {
    camera.getWorldPosition(this.eye);
    const now = performance.now();
    for (const root of this.roots) {
      root.hide();
      this.visit(root, now);
    }
  }

  private visit(node: Node, now: number): void {
    node.load(this);
    const distance = Math.max(this.eye.distanceTo(node.center) - node.size * 0.7, 0);
    if (node.z < MAX_Z && distance < node.size * 1.7) {
      node.splitAt = now;
      node.children ??= [0, 1, 2, 3].map((i) => new Node(node.z + 1, node.x * 2 + (i & 1), node.y * 2 + (i >> 1)));
      for (const c of node.children) c.load(this);
      if (node.children.every((c) => c.mesh)) {
        for (const c of node.children) this.visit(c, now);
        return;
      }
    } else if (node.children && now - node.splitAt > KEEP_MS) {
      for (const c of node.children) c.dispose();
      node.children = undefined;
    }
    if (node.mesh) node.mesh.visible = true;
  }
}
