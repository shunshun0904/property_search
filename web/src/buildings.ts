import { TilesRenderer } from "3d-tiles-renderer";
import { GLTFExtensionsPlugin } from "3d-tiles-renderer/plugins";
import {
  BufferGeometry, EdgesGeometry, Group, type IUniform, LineSegments, type Material, Mesh, type Object3D,
  type PerspectiveCamera, Raycaster, ShaderMaterial, Vector3, type WebGLRenderer,
} from "three";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import type { BuildingFacts, WardTileset } from "../../shared/types.ts";
import { ECEF_TO_LOCAL, toLocal } from "./geo.ts";

/** カメラの注視点からこの距離に入った区だけ、建物を読み込む（m） */
const LOAD_WITHIN = 5000;
const DROP_BEYOND = 12000;
/** 住所の代表点から建物を探す範囲（m） */
const SEARCH_RADIUS = 14;
/** これより細かいタイルは輪郭線を作らない（読み込み時に固まるのを防ぐ） */
const MAX_EDGE_VERTICES = 400_000;

interface Ward {
  info: WardTileset;
  corners: Vector3[];
  tiles?: TilesRenderer;
}

interface BatchTable {
  getDataFromId(id: number): Record<string, unknown>;
}

export interface Building {
  mesh: Mesh<BufferGeometry, Material>;
  id: number;
  /** 屋根の上の点 */
  roof: Vector3;
  facts: BuildingFacts;
}

const VERTEX = /* glsl */ `
  attribute float _batchid;
  uniform float uLit;
  varying vec3 vN; varying vec3 vW; varying float vDist; varying float vLit;
  void main() {
    vN = normalize(mat3(modelMatrix) * normal);
    vW = (modelMatrix * vec4(position, 1.0)).xyz;
    vLit = 1.0 - step(0.5, abs(_batchid - uLit));
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vDist = -mv.z;
    gl_Position = projectionMatrix * mv;
  }`;

const FRAGMENT = /* glsl */ `
  uniform vec3 uField, uFace, uEdge, uWindow; uniform float uFade, uTime;
  varying vec3 vN; varying vec3 vW; varying float vDist; varying float vLit;
  void main() {
    vec3 n = normalize(vN);
    float roof = smoothstep(0.55, 0.95, n.y);
    float side = 0.5 + 0.5 * dot(normalize(vec2(n.x, n.z) + 1e-5), normalize(vec2(-0.8, 0.45)));
    vec3 c = mix(uField, uFace, mix(0.35 + 0.65 * side, 1.12, roof));
    c = mix(uField, c, exp(-vDist * uFade));
    if (vLit > 0.5) {
      // 灯った家。壁面に階と窓の間隔で明かりを並べ、屋根は少し落とす
      float along = dot(vW.xz, normalize(vec2(-n.z, n.x) + 1e-5));
      vec2 cell = vec2(fract(along / 2.4), fract(vW.y / 3.0));
      float pane = step(0.2, cell.x) * step(cell.x, 0.8) * step(0.28, cell.y) * step(cell.y, 0.82);
      float glow = mix(mix(0.42, 1.0, pane), 0.62, roof);
      c = uWindow * glow * (0.35 + 0.65 * smoothstep(0.0, 0.9, uTime));
    }
    gl_FragColor = vec4(c, 1.0);
    #include <colorspace_fragment>
  }`;

/** 23区のPLATEAU建物モデル。注視点の近くの区だけを出し入れする */
export class Buildings {
  readonly group = new Group();
  private wards: Ward[] = [];
  private readonly plain: ShaderMaterial;
  private readonly lit: ShaderMaterial;
  private readonly edges: ShaderMaterial;
  private readonly draco = new DRACOLoader();
  private readonly ray = new Raycaster();
  private current: Building | undefined;
  /** タイルが入れ替わり、灯していた建物を探し直す必要があるとき true */
  stale = false;

  constructor(
    shared: Record<string, IUniform>,
    private readonly camera: PerspectiveCamera,
    private readonly renderer: WebGLRenderer,
  ) {
    const make = (lit: number) =>
      new ShaderMaterial({
        uniforms: { ...shared, uLit: { value: lit }, uTime: { value: 1 } },
        vertexShader: VERTEX,
        fragmentShader: FRAGMENT,
      });
    this.plain = make(-1);
    this.lit = make(-1);
    this.edges = new ShaderMaterial({
      uniforms: { ...shared },
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        varying float vDist;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vDist = -mv.z;
          gl_Position = projectionMatrix * mv;
          gl_Position.z -= 0.00004 * gl_Position.w;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uEdge; varying float vDist;
        void main() {
          gl_FragColor = vec4(uEdge, 0.7 * (1.0 - smoothstep(350.0, 2600.0, vDist)));
          #include <colorspace_fragment>
        }`,
    });
  }

  setWards(infos: WardTileset[]): void {
    this.wards = infos.map((info) => {
      const [w, s, e, n] = info.bounds;
      return { info, corners: [toLocal(s, w, 0), toLocal(n, e, 0)] };
    });
  }

  update(target: Vector3): void {
    for (const ward of this.wards) {
      const [sw, ne] = ward.corners as [Vector3, Vector3];
      const dx = Math.max(sw.x - target.x, 0, target.x - ne.x);
      const dz = Math.max(ne.z - target.z, 0, target.z - sw.z);
      const distance = Math.hypot(dx, dz);
      if (!ward.tiles && distance < LOAD_WITHIN) ward.tiles = this.open(ward.info);
      else if (ward.tiles && distance > DROP_BEYOND) {
        ward.tiles.group.removeFromParent();
        ward.tiles.dispose();
        delete ward.tiles;
      }
      if (ward.tiles) {
        ward.tiles.setResolutionFromRenderer(this.camera, this.renderer);
        ward.tiles.update();
      }
    }
  }

  private open(info: WardTileset): TilesRenderer {
    const tiles = new TilesRenderer(info.url);
    const shareFrom = this.wards.find((w) => w.tiles)?.tiles;
    if (shareFrom) {
      // 区をまたいで、メモリの上限と同時通信数を共有する
      tiles.lruCache = shareFrom.lruCache;
      tiles.downloadQueue = shareFrom.downloadQueue;
      tiles.parseQueue = shareFrom.parseQueue;
    }
    tiles.registerPlugin(new GLTFExtensionsPlugin({ dracoLoader: this.draco, autoDispose: false }));
    tiles.errorTarget = 20;
    tiles.setCamera(this.camera);
    tiles.group.applyMatrix4(ECEF_TO_LOCAL);
    tiles.addEventListener("load-model", ({ scene }) => this.dress(scene));
    tiles.addEventListener("dispose-model", ({ scene }) => this.undress(scene));
    tiles.addEventListener("tile-visibility-change", () => (this.stale = true));
    this.group.add(tiles.group);
    return tiles;
  }

  private dress(scene: Object3D): void {
    const meshes: Mesh<BufferGeometry, Material>[] = [];
    scene.traverse((o) => {
      if (o instanceof Mesh) meshes.push(o);
    });
    for (const mesh of meshes) {
      mesh.material.dispose();
      mesh.material = this.plain;
      if (mesh.geometry.attributes.position!.count > MAX_EDGE_VERTICES) continue;
      const lines = new LineSegments(new EdgesGeometry(mesh.geometry, 30), this.edges);
      lines.raycast = () => {};
      mesh.add(lines);
    }
  }

  private undress(scene: Object3D): void {
    scene.traverse((o) => {
      if (o instanceof LineSegments) o.geometry.dispose();
      if (o === this.current?.mesh) this.current = undefined;
    });
  }

  /** 住所の代表点に最も近い建物を探す。真上から見下ろし、中心から外へ順に調べる */
  find(lat: number, lon: number): Building | undefined {
    const base = toLocal(lat, lon, 0);
    const origin = new Vector3();
    const down = new Vector3(0, -1, 0);
    for (let r = 0; r <= SEARCH_RADIUS; r += 2) {
      const steps = r === 0 ? 1 : Math.ceil((2 * Math.PI * r) / 3);
      for (let i = 0; i < steps; i++) {
        const angle = (i / steps) * Math.PI * 2;
        origin.set(base.x + Math.cos(angle) * r, base.y + 1200, base.z + Math.sin(angle) * r);
        this.ray.set(origin, down);
        const hit = this.ray.intersectObject(this.group, true)[0];
        if (!hit?.face || !(hit.object instanceof Mesh)) continue;
        const mesh = hit.object as Mesh<BufferGeometry, Material>;
        const batch = mesh.geometry.attributes._batchid;
        if (!batch) continue;
        const id = batch.getX(hit.face.a);
        return { mesh, id, roof: hit.point.clone(), facts: readFacts(mesh, id) };
      }
    }
    return undefined;
  }

  light(building: Building): void {
    if (this.current && this.current.mesh !== building.mesh) this.current.mesh.material = this.plain;
    this.lit.uniforms.uLit!.value = building.id;
    building.mesh.material = this.lit;
    this.current = building;
  }

  /** 灯りの強さ。0で点き始め、1で点ききる */
  set glow(t: number) {
    this.lit.uniforms.uTime!.value = t;
  }

  extinguish(): void {
    if (this.current) this.current.mesh.material = this.plain;
    this.current = undefined;
  }
}

function readFacts(mesh: Object3D, id: number): BuildingFacts {
  let node: (Object3D & { batchTable?: BatchTable }) | null = mesh;
  while (node && !node.batchTable) node = node.parent;
  const row = node?.batchTable?.getDataFromId(id) ?? {};
  const [usage, storeys, height] = [row["bldg:usage"], Number(row["bldg:storeysAboveGround"]), Number(row["bldg:measuredHeight"])];
  return {
    ...(typeof usage === "string" && usage && usage !== "不明" && { usage }),
    // 9999は「不明」を表す値
    ...(storeys > 0 && storeys < 200 && { storeys }),
    ...(height > 0 && height < 700 && { height_m: height }),
  };
}
