import { describe, expect, it } from "vitest";
import { computeGraphLayout, fitGraphCamera, GRAPH_CAMERA, zoomGraphCamera } from "./graphLayout";
import type { GraphLayoutInput } from "./graphLayout";

const network: GraphLayoutInput = {
  people: Array.from({ length: 12 }, (_, index) => ({ id: `p${index}`, name: `人物${index}` })),
  relations: Array.from({ length: 12 }, (_, index) => ({ id: `e${index}`, sourceId: `p${index}`, targetId: `p${(index + 1) % 12}` }))
};

describe("force-directed graph layout", () => {
  it("is deterministic across input order and never mutates caller data", () => {
    const copy = JSON.stringify(network);
    const first = computeGraphLayout(network);
    const reordered = computeGraphLayout({ people: [...network.people].reverse(), relations: [...network.relations].reverse() });
    expect(reordered).toEqual(first);
    expect(JSON.stringify(network)).toBe(copy);
    expect(first.nodes).toHaveLength(network.people.length);
  });

  it("uses every connection, including links among nonselected people, to determine positions", () => {
    const without = computeGraphLayout({ ...network, relations: network.relations.slice(0, 3) });
    const withNetwork = computeGraphLayout(network);
    const moved = withNetwork.nodes.filter((node, index) => Math.hypot(node.x - without.nodes[index]!.x, node.y - without.nodes[index]!.y) > 10);
    expect(moved.length).toBeGreaterThan(network.people.length / 2);
    const radii = withNetwork.nodes.map((node) => Math.round(Math.hypot(node.x, node.y)));
    expect(new Set(radii).size).toBeGreaterThan(5);
  });

  it("avoids rectangular node overlap in a dense graph and preserves isolates", () => {
    const dense: GraphLayoutInput = {
      people: Array.from({ length: 60 }, (_, index) => ({ id: `p${index}`, name: index % 3 ? `角色${index}` : `拥有很长姓名的角色${index}` })),
      relations: Array.from({ length: 55 }, (_, index) => ({ id: `e${index}`, sourceId: `p${index}`, targetId: `p${Math.floor(index / 5)}` }))
    };
    const result = computeGraphLayout(dense);
    expect(result.nodes).toHaveLength(60);
    for (let index = 0; index < result.nodes.length; index += 1) {
      const node = result.nodes[index]!;
      expect(Number.isFinite(node.x) && Number.isFinite(node.y)).toBe(true);
      for (const other of result.nodes.slice(index + 1)) {
        const overlapX = Math.abs(node.x - other.x) < (node.width + other.width) / 2;
        const overlapY = Math.abs(node.y - other.y) < (node.height + other.height) / 2;
        expect(overlapX && overlapY, `${node.id} overlaps ${other.id}`).toBe(false);
      }
    }
  });

  it("ignores dangling and self links while supporting empty and one-person books", () => {
    expect(computeGraphLayout({ people: [], relations: [] }).nodes).toEqual([]);
    const input = { people: [{ id: "a", name: "独立人物" }], relations: [{ id: "bad", sourceId: "a", targetId: "missing" }, { id: "self", sourceId: "a", targetId: "a" }] };
    expect(computeGraphLayout(input).nodes[0]).toMatchObject({ id: "a", x: 0, y: 0 });
  });

  it("packs isolated people near the main component instead of letting them dominate overview bounds", () => {
    const mainCount = 58;
    const input: GraphLayoutInput = {
      people: Array.from({ length: 68 }, (_, index) => ({ id: `person-${index}`, name: `人物${index}` })),
      relations: Array.from({ length: mainCount - 1 }, (_, index) => ({ id: `main-${index}`, sourceId: "person-0", targetId: `person-${index + 1}` }))
    };
    const layout = computeGraphLayout(input);
    const mainNodes = layout.nodes.filter((node) => Number(node.id.slice(7)) < mainCount);
    const width = layout.bounds.right - layout.bounds.left;
    const height = layout.bounds.bottom - layout.bounds.top;
    const mainWidth = Math.max(...mainNodes.map((node) => node.x + node.width / 2)) - Math.min(...mainNodes.map((node) => node.x - node.width / 2));
    const mainHeight = Math.max(...mainNodes.map((node) => node.y + node.height / 2)) - Math.min(...mainNodes.map((node) => node.y - node.height / 2));
    expect(mainWidth * mainHeight / (width * height)).toBeGreaterThan(0.7);
    expect(fitGraphCamera(layout.bounds, { width: 1000, height: 588 }).scale).toBeGreaterThan(0.4);
    expect(layout.nodes).toHaveLength(68);
  });

  it("places disconnected multi-person components without overlap and retains each component's internal mesh", () => {
    const input: GraphLayoutInput = {
      people: Array.from({ length: 18 }, (_, index) => ({ id: `${index}`, name: `角色${index}` })),
      relations: Array.from({ length: 18 }, (_, index) => ({ id: `edge${index}`, sourceId: `${index}`, targetId: `${Math.floor(index / 6) * 6 + (index + 1) % 6}` }))
    };
    const layout = computeGraphLayout(input);
    for (const node of layout.nodes) for (const other of layout.nodes) {
      if (node.id >= other.id) continue;
      expect(Math.abs(node.x - other.x) < (node.width + other.width) / 2 && Math.abs(node.y - other.y) < (node.height + other.height) / 2).toBe(false);
    }
    expect(layout.nodes).toHaveLength(18);
  });
});

describe("graph camera", () => {
  it("fits all nodes inside a narrow viewport without clipping the graph bounds", () => {
    const result = computeGraphLayout(network);
    const viewport = { width: 400, height: 300 };
    const camera = fitGraphCamera(result.bounds, viewport);
    expect(result.bounds.left * camera.scale + camera.x).toBeGreaterThanOrEqual(0);
    expect(result.bounds.right * camera.scale + camera.x).toBeLessThanOrEqual(viewport.width);
    expect(result.bounds.top * camera.scale + camera.y).toBeGreaterThanOrEqual(0);
    expect(result.bounds.bottom * camera.scale + camera.y).toBeLessThanOrEqual(viewport.height);
  });

  it("keeps the pointer's world position fixed during zoom and clamps scale limits", () => {
    const original = { x: 120, y: -45, scale: 0.4 };
    const anchor = { x: 327, y: 198 };
    for (const requested of [0.1, 2, 100, -1]) {
      const next = zoomGraphCamera(original, anchor, requested);
      expect((anchor.x - next.x) / next.scale).toBeCloseTo((anchor.x - original.x) / original.scale, 7);
      expect((anchor.y - next.y) / next.scale).toBeCloseTo((anchor.y - original.y) / original.scale, 7);
      expect(next.scale).toBeGreaterThanOrEqual(GRAPH_CAMERA.minScale);
      expect(next.scale).toBeLessThanOrEqual(GRAPH_CAMERA.maxScale);
    }
  });
});
