import { forceCenter, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";
import type { Force, SimulationLinkDatum, SimulationNodeDatum } from "d3-force";

export const GRAPH_LAYOUT = {
  seed: 0x62726170,
  initialSpread: 100,
  chargeStrength: -450,
  linkDistance: 70,
  linkStrength: 0.12,
  centerStrength: 0.045,
  verticalCenterStrength: 0.1,
  collisionPadding: 10,
  collisionIterations: 4,
  iterations: 420,
  nodeHeight: 48,
  minNodeWidth: 112,
  maxNodeWidth: 232,
  maxNameCharacters: 8,
  componentGap: 48,
  componentPackingAspect: 1.6,
  parallelEdgeGap: 38,
  adjacentLabelZoomThreshold: 0.65,
  labelZoomThreshold: 1.1
} as const;

export const GRAPH_CAMERA = {
  defaultWidth: 880,
  defaultHeight: 650,
  fitPadding: 60,
  minScale: 0.001,
  maxScale: 4,
  wheelSensitivity: 0.0018,
  buttonZoomFactor: 1.2,
  focusScale: 0.85
} as const;

export interface GraphLayoutInput {
  people: Array<{ id: string; name: string }>;
  relations: Array<{ id: string; sourceId: string; targetId: string }>;
}
export interface GraphLayoutNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  shortName: string;
}
export interface GraphBounds { left: number; top: number; right: number; bottom: number }
export interface GraphLayoutResult { nodes: GraphLayoutNode[]; bounds: GraphBounds }
export type GraphLayoutReply = { result: GraphLayoutResult; error?: never } | { error: string; result?: never };
export interface GraphViewport { width: number; height: number }
export interface GraphCamera { x: number; y: number; scale: number }
type ForceNode = SimulationNodeDatum & GraphLayoutNode & { radius: number };

function seededRandom(seed: number) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

export function graphNodeLabel(name: string): { shortName: string; width: number; height: number } {
  const characters = Array.from(name);
  const shortName = characters.slice(0, GRAPH_LAYOUT.maxNameCharacters).join("")
    + (characters.length > GRAPH_LAYOUT.maxNameCharacters ? "…" : "");
  return {
    shortName,
    width: Math.min(GRAPH_LAYOUT.maxNodeWidth, Math.max(GRAPH_LAYOUT.minNodeWidth, Array.from(shortName).length * 18 + 62)),
    height: GRAPH_LAYOUT.nodeHeight
  };
}

function nodeBounds(nodes: GraphLayoutNode[]): GraphBounds {
  return nodes.length ? {
    left: Math.min(...nodes.map((node) => node.x - node.width / 2)),
    right: Math.max(...nodes.map((node) => node.x + node.width / 2)),
    top: Math.min(...nodes.map((node) => node.y - node.height / 2)),
    bottom: Math.max(...nodes.map((node) => node.y + node.height / 2))
  } : { left: -100, right: 100, top: -100, bottom: 100 };
}

// 人物卡是宽矩形。按横向包围盒排序，只检查横向仍相交的邻居，避免大圆碰撞浪费纵向空间。
// 已验证 68 人真实书籍和 60 人密图；横向密集时最坏 O(n²)。若布局线程持续超过 1 秒
// 或单个分量超过 500 人，改用二维空间索引检索碰撞候选，保留当前矩形约束和分量打包。
function rectangleCollision(): Force<ForceNode, SimulationLinkDatum<ForceNode>> {
  let nodes: ForceNode[] = [];
  const force = () => {
    for (let iteration = 0; iteration < GRAPH_LAYOUT.collisionIterations; iteration += 1) {
      const boxes = nodes.map((node) => ({
        node,
        left: node.x + (node.vx ?? 0) - node.width / 2 - GRAPH_LAYOUT.collisionPadding,
        right: node.x + (node.vx ?? 0) + node.width / 2 + GRAPH_LAYOUT.collisionPadding
      })).sort((left, right) => left.left - right.left);
      for (let index = 0; index < boxes.length; index += 1) {
        const box = boxes[index]!;
        for (let otherIndex = index + 1; otherIndex < boxes.length; otherIndex += 1) {
          const other = boxes[otherIndex]!;
          if (other.left >= box.right) break;
          const left = box.node;
          const right = other.node;
          const dx = right.x + (right.vx ?? 0) - left.x - (left.vx ?? 0);
          const dy = right.y + (right.vy ?? 0) - left.y - (left.vy ?? 0);
          const overlapX = (left.width + right.width) / 2 + GRAPH_LAYOUT.collisionPadding * 2 - Math.abs(dx);
          const overlapY = (left.height + right.height) / 2 + GRAPH_LAYOUT.collisionPadding * 2 - Math.abs(dy);
          if (overlapX <= 0 || overlapY <= 0) continue;
          if (overlapX < overlapY) {
            const correction = Math.sign(dx || 1) * overlapX / 2;
            left.vx = (left.vx ?? 0) - correction;
            right.vx = (right.vx ?? 0) + correction;
          } else {
            const correction = Math.sign(dy || 1) * overlapY / 2;
            left.vy = (left.vy ?? 0) - correction;
            right.vy = (right.vy ?? 0) + correction;
          }
        }
      }
    }
  };
  force.initialize = (next: ForceNode[]) => { nodes = next; };
  return force;
}

export function computeGraphLayout(input: GraphLayoutInput): GraphLayoutResult {
  const random = seededRandom(GRAPH_LAYOUT.seed);
  const people = [...input.people].sort((a, b) => a.id.localeCompare(b.id));
  const spread = Math.sqrt(Math.max(1, people.length)) * GRAPH_LAYOUT.initialSpread;
  const nodes: ForceNode[] = people.map((person) => {
    const dimensions = graphNodeLabel(person.name);
    return { id: person.id, ...dimensions, x: (random() - 0.5) * spread, y: (random() - 0.5) * spread,
      radius: Math.hypot(dimensions.width, dimensions.height) / 2 + GRAPH_LAYOUT.collisionPadding };
  });
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const pairs = new Map<string, SimulationLinkDatum<ForceNode>>();
  for (const relation of input.relations) {
    if (relation.sourceId === relation.targetId || !byId.has(relation.sourceId) || !byId.has(relation.targetId)) continue;
    const [source, target] = [relation.sourceId, relation.targetId].sort();
    pairs.set(JSON.stringify([source, target]), { source, target });
  }
  const links = [...pairs.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, link]) => link);
  const parents = new Map(nodes.map((node) => [node.id, node.id]));
  const find = (id: string): string => {
    const parent = parents.get(id)!;
    if (parent === id) return id;
    const root = find(parent);
    parents.set(id, root);
    return root;
  };
  for (const link of links) {
    const source = find(link.source as string);
    const target = find(link.target as string);
    if (source !== target) parents.set(source > target ? source : target, source < target ? source : target);
  }
  const components = new Map<string, ForceNode[]>();
  for (const node of nodes) {
    const root = find(node.id);
    const members = components.get(root) ?? [];
    members.push(node);
    components.set(root, members);
  }
  const connected = [...components.values()].filter((members) => members.length > 1);
  for (const members of connected) {
    const memberIds = new Set(members.map((node) => node.id));
    const componentLinks = links.filter((link) => memberIds.has(link.source as string));
    const simulation = forceSimulation<ForceNode>(members).stop().randomSource(random)
      .force("links", forceLink<ForceNode, SimulationLinkDatum<ForceNode>>(componentLinks)
        .id((node) => node.id)
        .distance((link) => GRAPH_LAYOUT.linkDistance + ((link.source as ForceNode).radius + (link.target as ForceNode).radius) / 2)
        .strength(GRAPH_LAYOUT.linkStrength))
      .force("charge", forceManyBody<ForceNode>().strength(GRAPH_LAYOUT.chargeStrength))
      .force("collide", rectangleCollision())
      .force("center", forceCenter(0, 0))
      .force("x", forceX<ForceNode>(0).strength(GRAPH_LAYOUT.centerStrength))
      .force("y", forceY<ForceNode>(0).strength(GRAPH_LAYOUT.verticalCenterStrength));
    simulation.tick(GRAPH_LAYOUT.iterations);
    simulation.stop();
  }
  const isolates = [...components.values()].filter((members) => members.length === 1).flat();
  if (isolates.length) {
    const cellWidth = Math.max(...isolates.map((node) => node.width)) + GRAPH_LAYOUT.collisionPadding * 2;
    const cellHeight = GRAPH_LAYOUT.nodeHeight + GRAPH_LAYOUT.collisionPadding * 2;
    const availableWidth = Math.max(0, ...connected.map((members) => { const bounds = nodeBounds(members); return bounds.right - bounds.left; }));
    const columns = Math.min(isolates.length, Math.max(1, availableWidth ? Math.floor(availableWidth / cellWidth) : Math.ceil(Math.sqrt(isolates.length * GRAPH_LAYOUT.componentPackingAspect))));
    isolates.forEach((node, index) => { node.x = (index % columns) * cellWidth; node.y = Math.floor(index / columns) * cellHeight; });
  }
  const packs = [...connected, ...(isolates.length ? [isolates] : [])].map((members) => ({ members, bounds: nodeBounds(members) }))
    .sort((left, right) => right.members.length - left.members.length || left.members[0]!.id.localeCompare(right.members[0]!.id));
  const totalArea = packs.reduce((sum, pack) => sum + (pack.bounds.right - pack.bounds.left + GRAPH_LAYOUT.componentGap) * (pack.bounds.bottom - pack.bounds.top + GRAPH_LAYOUT.componentGap), 0);
  const rowWidth = Math.max(0, Math.sqrt(totalArea * GRAPH_LAYOUT.componentPackingAspect), ...packs.map((pack) => pack.bounds.right - pack.bounds.left));
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  for (const pack of packs) {
    const width = pack.bounds.right - pack.bounds.left;
    const height = pack.bounds.bottom - pack.bounds.top;
    if (x > 0 && x + width > rowWidth) { x = 0; y += rowHeight + GRAPH_LAYOUT.componentGap; rowHeight = 0; }
    for (const node of pack.members) { node.x += x - pack.bounds.left; node.y += y - pack.bounds.top; }
    x += width + GRAPH_LAYOUT.componentGap;
    rowHeight = Math.max(rowHeight, height);
  }
  const bounds = nodeBounds(nodes);
  const center = { x: (bounds.left + bounds.right) / 2, y: (bounds.top + bounds.bottom) / 2 };
  const resultNodes = nodes.map(({ id, x: nodeX, y: nodeY, width, height, shortName }) => ({ id, x: nodeX - center.x, y: nodeY - center.y, width, height, shortName }));
  return { nodes: resultNodes, bounds: nodeBounds(resultNodes) };
}

export function fitGraphCamera(bounds: GraphBounds, viewport: GraphViewport): GraphCamera {
  const scale = Math.min(1, Math.max(GRAPH_CAMERA.minScale, Math.min(
    Math.max(1, viewport.width - GRAPH_CAMERA.fitPadding * 2) / Math.max(1, bounds.right - bounds.left),
    Math.max(1, viewport.height - GRAPH_CAMERA.fitPadding * 2) / Math.max(1, bounds.bottom - bounds.top)
  )));
  return { x: viewport.width / 2 - (bounds.left + bounds.right) / 2 * scale, y: viewport.height / 2 - (bounds.top + bounds.bottom) / 2 * scale, scale };
}

export function zoomGraphCamera(camera: GraphCamera, anchor: { x: number; y: number }, scale: number): GraphCamera {
  const nextScale = Math.max(GRAPH_CAMERA.minScale, Math.min(GRAPH_CAMERA.maxScale, scale));
  const ratio = nextScale / camera.scale;
  return { x: anchor.x - (anchor.x - camera.x) * ratio, y: anchor.y - (anchor.y - camera.y) * ratio, scale: nextScale };
}
