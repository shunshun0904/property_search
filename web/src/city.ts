import {
  BufferGeometry, CanvasTexture, Color, Group, Line, LineBasicMaterial, LineLoop, PerspectiveCamera, Scene,
  Spherical, Sprite, SpriteMaterial, Vector3, WebGLRenderer,
} from "three";
import { MapControls } from "three/addons/controls/MapControls.js";
import type { BuildingFacts, Candidate, Location, Precision, WardTileset } from "../../shared/types.ts";
import { Buildings } from "./buildings.ts";
import { toLocal } from "./geo.ts";
import { elevationAt, Ground } from "./ground.ts";

const FIELD = new Color("#0b1b46");
const EDGE = new Color("#5f82dc");
const WINDOW = new Color("#ffb84d");
const PALE = new Color("#a3b7ec");

/** 位置の確かさごとの、見る距離と円の半径（m） */
const VIEW: Record<Precision, { distance: number; ring: number }> = {
  building: { distance: 230, ring: 0 },
  block: { distance: 330, ring: 45 },
  district: { distance: 1000, ring: 260 },
  ward: { distance: 4200, ring: 0 },
};
/** 目印の高さ（m）。特定した物件は近くから見るので低くする */
const BEAM_HEIGHT = 90;
const NEAR_BEAM_HEIGHT = 40;

interface Marker {
  candidate: Candidate;
  group: Group;
  base: Vector3;
  top: Vector3;
}

interface Flight {
  from: { target: Vector3; view: Spherical };
  to: { target: Vector3; view: Spherical };
  start: number;
  duration: number;
  hump: number;
}

const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

function squareTexture(): CanvasTexture<OffscreenCanvas> {
  const canvas = new OffscreenCanvas(16, 16);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(2, 2, 12, 12);
  return new CanvasTexture(canvas);
}

export class City {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(38, 1, 5, 60_000);
  private readonly controls: MapControls;
  private readonly ground: Ground;
  private readonly buildings: Buildings;
  private readonly markers = new Map<string, Marker>();
  private readonly lamp = squareTexture();
  private rows: ReadonlyMap<string, HTMLElement> = new Map();
  private flight: Flight | undefined;
  private identified: { candidate: Candidate; found: boolean; litAt: number; checkedAt: number } | undefined;
  /** 特定した物件の建物が見つかったとき、PLATEAUの建物情報を渡す */
  onBuilding: (candidate: Candidate, facts: BuildingFacts) => void = () => {};

  constructor(private readonly canvas: HTMLCanvasElement, private readonly leaders: SVGSVGElement) {
    this.renderer = new WebGLRenderer({ canvas, antialias: true, logarithmicDepthBuffer: false });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.scene.background = FIELD;
    const shared = {
      uField: { value: FIELD }, uEdge: { value: EDGE }, uWindow: { value: WINDOW },
      uFace: { value: new Color("#2a4aa6") }, uFade: { value: 0.00012 },
    };
    this.ground = new Ground(shared);
    this.buildings = new Buildings(shared, this.camera, this.renderer);
    this.scene.add(this.ground.group, this.buildings.group);

    this.controls = new MapControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.minDistance = 90;
    this.controls.maxDistance = 14_000;
    this.controls.target.copy(toLocal(35.6812, 139.7671, 0));
    this.camera.position.setFromSpherical(new Spherical(2300, 1.12, 0.6)).add(this.controls.target);
    this.controls.autoRotate = !reducedMotion.matches;
    this.controls.autoRotateSpeed = 0.35;
    this.controls.addEventListener("start", () => {
      this.flight = undefined;
      this.controls.autoRotate = false;
    });

    const resize = () => {
      const [w, h] = [innerWidth, innerHeight];
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      // 下の字幕と操作部にかからないよう、注視点を画面の少し上に置く。狭い画面では上に文字が並ぶので下げる
      this.camera.setViewOffset(w, h, 0, h * (w > 760 ? 0.09 : -0.07), w, h);
    };
    resize();
    addEventListener("resize", resize);
    this.renderer.setAnimationLoop((now) => this.frame(now));
  }

  async start(): Promise<void> {
    const res = await fetch("/api/tilesets");
    if (!res.ok) throw new Error(`建物モデルの一覧を取得できません（HTTP ${res.status}）`);
    this.buildings.setWards((await res.json()) as WardTileset[]);
  }

  flyToArea(location: Location): void {
    void this.flyTo(location, location.precision === "ward" ? 4200 : 1500);
  }

  flyToCandidate(c: Candidate): void {
    if (c.location && c.location.precision !== "ward") void this.flyTo(c.location, VIEW[c.location.precision].distance);
  }

  setCandidates(candidates: Candidate[], rows: ReadonlyMap<string, HTMLElement>): void {
    this.rows = rows;
    const before = this.markers.size;
    for (const m of this.markers.values()) this.disposeMarker(m);
    this.markers.clear();
    for (const c of candidates) if (c.location && c.location.precision !== "ward") this.addMarker(c, c.location);

    const chosen = candidates.find((c) => c.status === "identified");
    if (chosen && chosen.id !== this.identified?.candidate.id) {
      this.buildings.extinguish();
      this.identified = { candidate: chosen, found: false, litAt: 0, checkedAt: 0 };
      this.flyToCandidate(chosen);
    } else if (!chosen) {
      this.buildings.extinguish();
      this.identified = undefined;
      if (this.markers.size > before) this.frameAll();
    }
  }

  private addMarker(candidate: Candidate, location: Location): void {
    const marker: Marker = {
      candidate, group: new Group(),
      base: toLocal(location.lat, location.lon, 0),
      top: toLocal(location.lat, location.lon, candidate.status === "identified" ? NEAR_BEAM_HEIGHT : BEAM_HEIGHT),
    };
    this.markers.set(candidate.id, marker);
    this.scene.add(marker.group);
    void elevationAt(location.lat, location.lon).then((h) => {
      if (this.markers.get(candidate.id) !== marker) return;
      marker.base.y += h;
      marker.top.y += h;
      this.drawMarker(marker, VIEW[location.precision].ring);
    });
  }

  private drawMarker({ candidate, group, base, top }: Marker, radius: number): void {
    const out = candidate.status === "eliminated";
    const color = out ? EDGE : WINDOW;
    const opacity = out ? 0.45 : 1;
    if (!out) {
      const beam = new Line(new BufferGeometry().setFromPoints([base, top]), new LineBasicMaterial({ color, transparent: true, opacity: 0.8 }));
      group.add(beam);
    }
    // 除外した物件は明かりを消し、地面の近くに小さく残す
    const lamp = new Sprite(new SpriteMaterial({ map: this.lamp, color, opacity, sizeAttenuation: false, depthTest: false, transparent: true }));
    lamp.position.copy(out ? base : top);
    lamp.scale.setScalar(out ? 0.008 : 0.016);
    lamp.renderOrder = 2;
    group.add(lamp);
    if (radius > 0 && !out) {
      const points = Array.from({ length: 72 }, (_, i) => {
        const a = (i / 72) * Math.PI * 2;
        return new Vector3(base.x + Math.cos(a) * radius, base.y + 3, base.z + Math.sin(a) * radius);
      });
      const ring = new LineLoop(new BufferGeometry().setFromPoints(points), new LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.9 }));
      ring.renderOrder = 1;
      group.add(ring);
    }
  }

  /** 灯した建物の屋根のすぐ上に目印を置き直す */
  private moveAbove(id: string, roof: Vector3): void {
    const marker = this.markers.get(id);
    if (!marker) return;
    marker.base.copy(roof);
    marker.top.set(roof.x, roof.y + 14, roof.z);
    this.disposeMarker(marker);
    marker.group = new Group();
    this.scene.add(marker.group);
    this.drawMarker(marker, 0);
  }

  private disposeMarker({ group }: Marker): void {
    group.removeFromParent();
    group.traverse((o) => {
      if (o instanceof Line) {
        o.geometry.dispose();
        (o.material as LineBasicMaterial).dispose();
      } else if (o instanceof Sprite) o.material.dispose();
    });
  }

  /** 残っている候補がすべて入る位置へ引く */
  private frameAll(): void {
    const live = [...this.markers.values()].filter((m) => m.candidate.status !== "eliminated");
    if (live.length === 0) return;
    if (live.length === 1) return this.flyToCandidate(live[0]!.candidate);
    const center = live.reduce((sum, m) => sum.add(m.base), new Vector3()).divideScalar(live.length);
    const spread = Math.max(...live.map((m) => m.base.distanceTo(center)));
    this.fly(center, Math.min(Math.max(spread * 3.4, 900), 12_000));
  }

  private async flyTo(location: Location, distance: number): Promise<void> {
    const h = await elevationAt(location.lat, location.lon);
    this.fly(toLocal(location.lat, location.lon, h + (distance < 500 ? 12 : 0)), distance);
  }

  private fly(target: Vector3, distance: number): void {
    const view = new Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target));
    const travel = this.controls.target.distanceTo(target);
    const to = new Spherical(distance, distance < 500 ? 1.08 : 0.95, view.theta + 0.7);
    this.controls.autoRotate = false;
    this.flight = {
      from: { target: this.controls.target.clone(), view },
      to: { target, view: to },
      start: performance.now(),
      duration: reducedMotion.matches ? 1 : Math.min(2200 + travel * 0.18, 4800),
      // 遠くへ飛ぶときは、途中でいったん高度を上げる
      hump: Math.min(travel / Math.max(view.radius, distance), 6) * 0.22,
    };
  }

  private frame(now: number): void {
    if (this.flight) {
      const { from, to, start, duration, hump } = this.flight;
      const raw = Math.min(Math.max((now - start) / duration, 0), 1);
      const t = ease(raw);
      const lerp = (a: number, b: number) => a + (b - a) * t;
      const radius = Math.exp(lerp(Math.log(from.view.radius), Math.log(to.view.radius)) + hump * Math.sin(Math.PI * t));
      this.controls.target.lerpVectors(from.target, to.target, t);
      this.camera.position
        .setFromSpherical(new Spherical(radius, lerp(from.view.phi, to.view.phi), lerp(from.view.theta, to.view.theta)))
        .add(this.controls.target);
      if (raw === 1) {
        this.flight = undefined;
        this.controls.autoRotate = this.identified !== undefined && !reducedMotion.matches;
      }
    }
    this.controls.update();
    this.camera.near = Math.max(this.camera.position.distanceTo(this.controls.target) * 0.02, 2);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
    this.ground.update(this.camera);
    this.buildings.update(this.flight?.to.target ?? this.controls.target);
    this.lightIdentified(now);
    this.renderer.render(this.scene, this.camera);
    this.drawLeaders();
  }

  /** 号まで分かっている物件だけ、該当する建物を探して灯す */
  private lightIdentified(now: number): void {
    const it = this.identified;
    const location = it?.candidate.location;
    if (!it || location?.precision !== "building") return;
    if (it.litAt) this.buildings.glow = reducedMotion.matches ? 1 : Math.min((now - it.litAt) / 1200, 1);
    if (this.flight || now - it.checkedAt < 400 || (it.found && !this.buildings.stale)) return;
    it.checkedAt = now;
    this.buildings.stale = false;
    const building = this.buildings.find(location.lat, location.lon);
    if (!building) return;
    this.buildings.light(building);
    if (!it.found) {
      it.found = true;
      it.litAt = now;
      this.moveAbove(it.candidate.id, building.roof);
      this.onBuilding(it.candidate, building.facts);
    }
  }

  private drawLeaders(): void {
    const paths: string[] = [];
    const p = new Vector3();
    const list = this.rows.values().next().value?.parentElement?.getBoundingClientRect();
    for (const [id, m] of this.markers) {
      const row = this.rows.get(id);
      if (!row || !list || m.candidate.status === "eliminated") continue;
      if (this.identified && m.candidate.status !== "identified") continue;
      const box = row.getBoundingClientRect();
      const y = box.top + 24;
      if (y < list.top || y > list.bottom) continue;
      p.copy(m.top).project(this.camera);
      if (p.z > 1 || Math.abs(p.x) > 1 || Math.abs(p.y) > 1) continue;
      const [sx, sy] = [((p.x + 1) / 2) * innerWidth, ((1 - p.y) / 2) * innerHeight];
      if (sx > box.left - 30) continue;
      const cls = m.candidate.status === "identified" ? ' class="lit"' : "";
      paths.push(`<path${cls} d="M${box.left + 4} ${y}H${box.left - 26}L${sx.toFixed(1)} ${sy.toFixed(1)}"/>`);
    }
    this.leaders.innerHTML = paths.join("");
  }
}
