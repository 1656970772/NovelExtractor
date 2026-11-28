/* @vitest-environment jsdom */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GraphCanvas } from "./GraphCanvas";
import type { GraphCanvasProps } from "./GraphCanvas";
import { computeGraphLayout } from "./graphLayout";
import type { GraphLayoutInput, GraphLayoutReply } from "./graphLayout";

class LayoutWorkerMock {
  static instances: LayoutWorkerMock[] = [];
  static autoReply = true;
  onmessage: ((event: MessageEvent<GraphLayoutReply>) => void) | null = null;
  onerror: (() => void) | null = null;
  input: GraphLayoutInput | null = null;
  terminate = vi.fn();
  constructor() { LayoutWorkerMock.instances.push(this); }
  postMessage(input: GraphLayoutInput) {
    this.input = input;
    if (LayoutWorkerMock.autoReply) queueMicrotask(() => this.reply());
  }
  reply() { this.onmessage?.({ data: { result: computeGraphLayout(this.input!) } } as MessageEvent<GraphLayoutReply>); }
}

const people = ["甲", "乙", "丙", "独立人物"].map((name, index) => ({ id: `${index}`, name, aliases: [], summary: "", sources: [] }));
const relations: GraphCanvasProps["relations"] = [
  { id: "ab", sourceId: "0", targetId: "1", kind: "mentor", label: "师徒", sources: [] },
  { id: "bc", sourceId: "1", targetId: "2", kind: "friendly", label: "朋友", sources: [] },
  { id: "ca", sourceId: "2", targetId: "0", kind: "hostile", label: "敌对", sources: [] },
  { id: "bc2", sourceId: "2", targetId: "1", kind: "family", label: "亲属", sources: [] }
];
const props: GraphCanvasProps = { people, relations, styles: [], selectedPersonId: "0", selectedRelationId: null, onSelectPerson: vi.fn(), onSelectRelation: vi.fn() };
const pointerMethods = ["setPointerCapture", "hasPointerCapture", "releasePointerCapture"] as const;
const pointerDescriptors = pointerMethods.map((name) => [name, Object.getOwnPropertyDescriptor(SVGElement.prototype, name)] as const);

beforeEach(() => {
  LayoutWorkerMock.instances = [];
  LayoutWorkerMock.autoReply = true;
  vi.stubGlobal("Worker", LayoutWorkerMock);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("PointerEvent", class extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit) { super(type, init); this.pointerId = init.pointerId ?? 1; }
  });
  for (const method of pointerMethods) Object.defineProperty(SVGElement.prototype, method, { configurable: true, value: vi.fn(() => method === "hasPointerCapture") });
  vi.spyOn(SVGElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 10, y: 20, left: 10, top: 20, right: 890, bottom: 670, width: 880, height: 650, toJSON() {} });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const [name, descriptor] of pointerDescriptors) {
    if (descriptor) Object.defineProperty(SVGElement.prototype, name, descriptor);
    else Reflect.deleteProperty(SVGElement.prototype, name);
  }
});

const cameraElement = (container: HTMLElement) => container.querySelector<SVGGElement>("[data-graph-viewport]")!;
function readCamera(container: HTMLElement) {
  const values = cameraElement(container).getAttribute("transform")!.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)!.map(Number);
  return { x: values[0]!, y: values[1]!, scale: values[2]! };
}
async function ready() { await screen.findByRole("button", { name: "查看甲人物详情" }); }

describe("GraphCanvas network interaction", () => {
  it("renders every person and edge including neighbor-to-neighbor links and preserves layout/camera on selection", async () => {
    const { container, rerender } = render(<GraphCanvas {...props} />);
    await ready();
    expect(container.querySelectorAll("[data-person-id]")).toHaveLength(4);
    expect(container.querySelectorAll("[data-relation-id]")).toHaveLength(4);
    expect(container.querySelector('[data-relation-id="bc"]')).toBeInTheDocument();
    const transforms = [...container.querySelectorAll("[data-person-id]")].map((node) => node.getAttribute("transform"));
    const camera = cameraElement(container).getAttribute("transform");
    rerender(<GraphCanvas {...props} selectedPersonId="1" selectedRelationId="bc" />);
    expect([...container.querySelectorAll("[data-person-id]")].map((node) => node.getAttribute("transform"))).toEqual(transforms);
    expect(cameraElement(container).getAttribute("transform")).toBe(camera);
    expect(LayoutWorkerMock.instances).toHaveLength(1);
  });

  it("filters only displayed edges, leaving the complete layout and viewport unchanged", async () => {
    const { container, rerender } = render(<GraphCanvas {...props} layoutRelations={relations} />);
    await ready();
    const before = [...container.querySelectorAll("[data-person-id]")].map((node) => node.getAttribute("transform"));
    rerender(<GraphCanvas {...props} relations={[relations[1]!]} layoutRelations={relations} />);
    expect(container.querySelectorAll("[data-relation-id]")).toHaveLength(1);
    expect([...container.querySelectorAll("[data-person-id]")].map((node) => node.getAttribute("transform"))).toEqual(before);
    expect(LayoutWorkerMock.instances).toHaveLength(1);
  });

  it("zooms at the pointer anchor and prevents the browser's wheel scrolling", async () => {
    const { container } = render(<GraphCanvas {...props} />);
    await ready();
    const before = readCamera(container);
    const event = new WheelEvent("wheel", { clientX: 310, clientY: 220, deltaY: -150, bubbles: true, cancelable: true });
    fireEvent(container.querySelector("svg.graph-canvas__svg")!, event);
    const after = readCamera(container);
    expect(event.defaultPrevented).toBe(true);
    expect(after.scale).toBeGreaterThan(before.scale);
    expect((300 - before.x) / before.scale).toBeCloseTo((300 - after.x) / after.scale, 6);
    expect((200 - before.y) / before.scale).toBeCloseTo((200 - after.y) / after.scale, 6);
  });

  it("pans with the right button over nodes, suppresses context menu, and leaves left-button drags alone", async () => {
    const onSelectPerson = vi.fn();
    const { container } = render(<GraphCanvas {...props} onSelectPerson={onSelectPerson} />);
    await ready();
    const node = container.querySelector('[data-person-id="0"]')!;
    const svg = container.querySelector("svg.graph-canvas__svg")!;
    const before = readCamera(container);
    fireEvent.pointerDown(node, { button: 2, pointerId: 7, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(svg, { buttons: 2, pointerId: 7, clientX: 170, clientY: 150 });
    fireEvent.pointerUp(svg, { button: 2, pointerId: 7, clientX: 170, clientY: 150 });
    const after = readCamera(container);
    expect(after).toEqual({ ...before, x: before.x + 70, y: before.y + 50 });
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    fireEvent(node, menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(onSelectPerson).not.toHaveBeenCalled();
    fireEvent.pointerDown(svg, { button: 0, pointerId: 8, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(svg, { buttons: 1, pointerId: 8, clientX: 200, clientY: 200 });
    fireEvent.pointerUp(svg, { button: 0, pointerId: 8 });
    expect(readCamera(container)).toEqual(after);
  });

  it("selects nodes and each parallel relation through left click and keyboard without moving the camera", async () => {
    const onSelectPerson = vi.fn();
    const onSelectRelation = vi.fn();
    const { container } = render(<GraphCanvas {...props} onSelectPerson={onSelectPerson} onSelectRelation={onSelectRelation} />);
    await ready();
    const before = readCamera(container);
    fireEvent.click(screen.getByRole("button", { name: "查看乙人物详情" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "查看乙与丙的关系：朋友" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "查看丙与乙的关系：亲属" }));
    expect(onSelectPerson).toHaveBeenCalledWith("1");
    expect(onSelectRelation.mock.calls).toEqual([["bc"], ["bc2"]]);
    expect(readCamera(container)).toEqual(before);
  });

  it("allows repeated search focusing without relayout and resets to fit the whole network", async () => {
    const { container, rerender } = render(<GraphCanvas {...props} />);
    await ready();
    const fit = readCamera(container);
    rerender(<GraphCanvas {...props} focusPersonId="1" focusRevision={1} />);
    const focus = readCamera(container);
    expect(focus).not.toEqual(fit);
    fireEvent.click(screen.getByRole("button", { name: "缩小图谱" }));
    rerender(<GraphCanvas {...props} focusPersonId="1" focusRevision={2} />);
    const refocused = readCamera(container);
    const focusedNode = container.querySelector('[data-person-id="1"]')!;
    expect(Number(focusedNode.getAttribute("data-layout-x")) * refocused.scale + refocused.x).toBeCloseTo(440, 6);
    expect(Number(focusedNode.getAttribute("data-layout-y")) * refocused.scale + refocused.y).toBeCloseTo(325, 6);
    expect(LayoutWorkerMock.instances).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "复位图谱视图" }));
    expect(readCamera(container)).toEqual(fit);
  });

  it("ignores an obsolete worker result when book topology changes and terminates workers on unmount", async () => {
    LayoutWorkerMock.autoReply = false;
    const { container, rerender, unmount } = render(<GraphCanvas {...props} />);
    await waitFor(() => expect(LayoutWorkerMock.instances).toHaveLength(1));
    const old = LayoutWorkerMock.instances[0]!;
    rerender(<GraphCanvas {...props} people={[{ ...people[0]!, id: "new", name: "新书人物" }]} relations={[]} />);
    await waitFor(() => expect(LayoutWorkerMock.instances).toHaveLength(2));
    await act(async () => { old.reply(); });
    expect(container.querySelectorAll("[data-person-id]")).toHaveLength(0);
    await act(async () => { LayoutWorkerMock.instances[1]!.reply(); });
    expect(screen.getByRole("button", { name: "查看新书人物人物详情" })).toBeInTheDocument();
    expect(old.terminate).toHaveBeenCalled();
    unmount();
    expect(LayoutWorkerMock.instances[1]!.terminate).toHaveBeenCalled();
  });

  it("keeps distant edges accessible at overview scale and reveals their labels on hover or focus", async () => {
    const { container } = render(<GraphCanvas {...props} />);
    await ready();
    for (let index = 0; index < 6; index += 1) fireEvent.click(screen.getByRole("button", { name: "缩小图谱" }));
    const edge = container.querySelector('[data-relation-id="bc"]')!;
    expect(edge).toHaveAttribute("tabindex", "0");
    expect(edge.querySelector(".graph-edge__line")).toBeInTheDocument();
    expect(edge.querySelector(".graph-edge__label")).not.toBeInTheDocument();
    fireEvent.mouseEnter(edge);
    expect(edge.querySelector(".graph-edge__label")).toHaveTextContent("朋友");
    fireEvent.mouseLeave(edge);
    fireEvent.focus(edge);
    expect(edge.querySelector(".graph-edge__label")).toHaveTextContent("朋友");
  });

  it("reports worker failure and retries without substituting a radial layout", async () => {
    LayoutWorkerMock.autoReply = false;
    const { container } = render(<GraphCanvas {...props} />);
    await waitFor(() => expect(LayoutWorkerMock.instances).toHaveLength(1));
    act(() => { LayoutWorkerMock.instances[0]!.onerror?.(); });
    expect(screen.getByRole("alert")).toHaveTextContent("人物网络布局失败");
    expect(container.querySelectorAll("[data-person-id]")).toHaveLength(0);
    LayoutWorkerMock.autoReply = true;
    fireEvent.click(screen.getByRole("button", { name: "重试图谱布局" }));
    await ready();
    expect(LayoutWorkerMock.instances).toHaveLength(2);
    expect(container.querySelectorAll("[data-person-id]")).toHaveLength(4);
  });
});
