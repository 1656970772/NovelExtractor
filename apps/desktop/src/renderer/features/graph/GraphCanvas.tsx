import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { Maximize, Minus, Plus } from "lucide-react";
import type { GraphPersonDto, GraphRelationDto, GraphRelationStyleDto } from "../../../shared/graphTypes";
import { personGlyph } from "./graphViewModel";
import { fitGraphCamera, GRAPH_CAMERA, GRAPH_LAYOUT, zoomGraphCamera } from "./graphLayout";
import type { GraphCamera, GraphLayoutInput, GraphLayoutReply, GraphLayoutResult, GraphViewport } from "./graphLayout";

export interface GraphCanvasProps {
  people: GraphPersonDto[];
  relations: GraphRelationDto[];
  layoutRelations?: GraphRelationDto[];
  styles: GraphRelationStyleDto[];
  selectedPersonId: string | null;
  selectedRelationId: string | null;
  onSelectPerson: (id: string) => void;
  onSelectRelation: (id: string) => void;
  focusPersonId?: string | null;
  focusRevision?: number;
}

function activate(event: KeyboardEvent<SVGGElement>, action: () => void) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    action();
  }
}

export function GraphCanvas({ people, relations, layoutRelations = relations, styles, selectedPersonId, selectedRelationId, onSelectPerson, onSelectRelation, focusPersonId = null, focusRevision = 0 }: GraphCanvasProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [layout, setLayout] = useState<GraphLayoutResult | null>(null);
  const [layoutError, setLayoutError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [isPanning, setIsPanning] = useState(false);
  const [viewport, setViewport] = useState<GraphViewport>({ width: GRAPH_CAMERA.defaultWidth, height: GRAPH_CAMERA.defaultHeight });
  const viewportRef = useRef(viewport);
  const [camera, setCamera] = useState<GraphCamera>({ x: 0, y: 0, scale: 1 });
  const cameraRef = useRef(camera);
  const [hoveredRelationId, setHoveredRelationId] = useState<string | null>(null);
  const [focusedRelationId, setFocusedRelationId] = useState<string | null>(null);
  const drag = useRef<{ pointerId: number; x: number; y: number; cameraX: number; cameraY: number } | null>(null);
  const topologyKey = JSON.stringify([
    people.map(({ id, name }) => [id, name]).sort(([left], [right]) => left!.localeCompare(right!)),
    layoutRelations.map(({ id, sourceId, targetId }) => [id, sourceId, targetId]).sort(([left], [right]) => left!.localeCompare(right!))
  ]);
  const layoutInput = useMemo<GraphLayoutInput>(() => ({
    people: people.map(({ id, name }) => ({ id, name })),
    relations: layoutRelations.map(({ id, sourceId, targetId }) => ({ id, sourceId, targetId }))
  }), [topologyKey]);

  function updateCamera(next: GraphCamera) {
    cameraRef.current = next;
    setCamera(next);
  }

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const measure = () => {
      const bounds = svg.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const next = { width: bounds.width, height: bounds.height };
      const previous = viewportRef.current;
      viewportRef.current = next;
      setViewport(next);
      updateCamera({ ...cameraRef.current, x: cameraRef.current.x + (next.width - previous.width) / 2, y: cameraRef.current.y + (next.height - previous.height) / 2 });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    let worker: Worker | null = null;
    setLayout(null);
    setLayoutError("");
    Promise.resolve().then(() => {
      if (!active) return;
      try {
        worker = new Worker(new URL("./graphLayout.worker.ts", import.meta.url), { type: "module" });
        worker.onmessage = (event: MessageEvent<GraphLayoutReply>) => {
          if (!active) return;
          if (event.data.error) setLayoutError(event.data.error);
          else if (event.data.result) {
            setLayout(event.data.result);
            updateCamera(fitGraphCamera(event.data.result.bounds, viewportRef.current));
          }
          worker?.terminate();
        };
        worker.onerror = () => {
          if (active) setLayoutError("人物网络布局失败，请重试。");
          worker?.terminate();
        };
        worker.postMessage(layoutInput);
      } catch (error) {
        worker?.terminate();
        if (active) setLayoutError(error instanceof Error ? error.message : "人物网络布局失败，请重试。");
      }
    });
    return () => { active = false; worker?.terminate(); };
  }, [layoutInput, attempt]);

  useEffect(() => {
    if (!focusPersonId || !layout) return;
    const node = layout.nodes.find((entry) => entry.id === focusPersonId);
    if (!node) return;
    const scale = Math.max(cameraRef.current.scale, GRAPH_CAMERA.focusScale);
    updateCamera({ x: viewportRef.current.width / 2 - node.x * scale, y: viewportRef.current.height / 2 - node.y * scale, scale });
  }, [focusPersonId, focusRevision, layout]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewportRef.current.height : 1;
      const scale = cameraRef.current.scale * Math.exp(-event.deltaY * unit * GRAPH_CAMERA.wheelSensitivity);
      updateCamera(zoomGraphCamera(cameraRef.current, { x: event.clientX - rect.left, y: event.clientY - rect.top }, scale));
    };
    svg.addEventListener("wheel", wheel, { passive: false });
    return () => svg.removeEventListener("wheel", wheel);
  }, []);

  const peopleById = useMemo(() => new Map(people.map((person) => [person.id, person])), [people]);
  const positions = useMemo(() => new Map(layout?.nodes.map((node) => [node.id, node]) ?? []), [layout]);
  const visibleRelations = relations.filter((edge) => positions.has(edge.sourceId) && positions.has(edge.targetId));
  const pairs = new Map<string, GraphRelationDto[]>();
  for (const edge of visibleRelations) {
    const key = JSON.stringify([edge.sourceId, edge.targetId].sort());
    const pair = pairs.get(key) ?? [];
    pair.push(edge);
    pairs.set(key, pair);
  }
  for (const pair of pairs.values()) pair.sort((left, right) => left.id.localeCompare(right.id));
  const adjacentPeople = new Set<string>();
  for (const edge of visibleRelations) {
    if (edge.sourceId === selectedPersonId) adjacentPeople.add(edge.targetId);
    if (edge.targetId === selectedPersonId) adjacentPeople.add(edge.sourceId);
  }
  const styleFor = (kind: string) => styles.find((style) => style.kind === kind);

  function startPan(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 2) return;
    event.preventDefault();
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, cameraX: cameraRef.current.x, cameraY: cameraRef.current.y };
    setIsPanning(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function movePan(event: PointerEvent<SVGSVGElement>) {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    updateCamera({ ...cameraRef.current, x: start.cameraX + event.clientX - start.x, y: start.cameraY + event.clientY - start.y });
  }
  function stopPan(event: PointerEvent<SVGSVGElement>) {
    drag.current = null;
    setIsPanning(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  function zoomBy(factor: number) {
    updateCamera(zoomGraphCamera(cameraRef.current, { x: viewport.width / 2, y: viewport.height / 2 }, cameraRef.current.scale * factor));
  }

  return (
    <div className={`graph-canvas${isPanning ? " is-panning" : ""}`} aria-busy={!layout && !layoutError}>
      <svg
        ref={svgRef}
        className="graph-canvas__svg"
        viewBox={`0 0 ${viewport.width} ${viewport.height}`}
        aria-label="全书人物关系网络，滚轮缩放、右键拖拽平移、左键选中人物或关系"
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={stopPan}
        onPointerCancel={stopPan}
        onLostPointerCapture={() => { drag.current = null; setIsPanning(false); }}
        onContextMenu={(event) => event.preventDefault()}
      >
        <g data-graph-viewport="true" data-scale={camera.scale} transform={`translate(${camera.x} ${camera.y}) scale(${camera.scale})`}>
          {visibleRelations.map((edge) => {
            const source = positions.get(edge.sourceId)!;
            const target = positions.get(edge.targetId)!;
            const pair = pairs.get(JSON.stringify([edge.sourceId, edge.targetId].sort()))!;
            const offset = (pair.findIndex((entry) => entry.id === edge.id) - (pair.length - 1) / 2) * GRAPH_LAYOUT.parallelEdgeGap;
            const canonicalDirection = edge.sourceId < edge.targetId ? 1 : -1;
            const dx = (target.x - source.x) * canonicalDirection;
            const dy = (target.y - source.y) * canonicalDirection;
            const length = Math.hypot(dx, dy) || 1;
            const cx = (source.x + target.x) / 2 - dy / length * offset * 2;
            const cy = (source.y + target.y) / 2 + dx / length * offset * 2;
            const path = `M ${source.x} ${source.y} Q ${cx} ${cy} ${target.x} ${target.y}`;
            const label = edge.label || styleFor(edge.kind)?.label || "其他关系";
            const selected = selectedRelationId === edge.id;
            const adjacent = edge.sourceId === selectedPersonId || edge.targetId === selectedPersonId;
            const showLabel = selected || hoveredRelationId === edge.id || focusedRelationId === edge.id
              || (adjacent && camera.scale >= GRAPH_LAYOUT.adjacentLabelZoomThreshold)
              || camera.scale >= GRAPH_LAYOUT.labelZoomThreshold;
            return (
              <g
                key={edge.id}
                data-relation-id={edge.id}
                data-source-id={edge.sourceId}
                data-target-id={edge.targetId}
                className={`graph-edge${selected ? " is-selected" : adjacent ? " is-adjacent" : selectedPersonId ? " is-muted" : ""}`}
                role="button"
                tabIndex={0}
                aria-label={`查看${peopleById.get(edge.sourceId)?.name}与${peopleById.get(edge.targetId)?.name}的关系：${label}`}
                aria-pressed={selected}
                onClick={(event) => { if (event.button === 0) onSelectRelation(edge.id); }}
                onKeyDown={(event) => activate(event, () => onSelectRelation(edge.id))}
                onMouseEnter={() => setHoveredRelationId(edge.id)}
                onMouseLeave={() => setHoveredRelationId(null)}
                onFocus={() => setFocusedRelationId(edge.id)}
                onBlur={() => setFocusedRelationId(null)}
                style={{ color: styleFor(edge.kind)?.color ?? "var(--app-color-ink-soft)" }}
              >
                <title>{label}</title>
                <path className="graph-edge__hit" d={path} vectorEffect="non-scaling-stroke" />
                <path className="graph-edge__line" d={path} vectorEffect="non-scaling-stroke" />
                {showLabel ? <text x={(source.x + 2 * cx + target.x) / 4} y={(source.y + 2 * cy + target.y) / 4} className="graph-edge__label" textAnchor="middle" dominantBaseline="central">{label}</text> : null}
              </g>
            );
          })}
          {layout?.nodes.map((node) => {
            const person = peopleById.get(node.id);
            if (!person) return null;
            const selected = node.id === selectedPersonId;
            return (
              <g
                key={node.id}
                data-person-id={node.id}
                data-layout-x={node.x}
                data-layout-y={node.y}
                transform={`translate(${node.x} ${node.y})`}
                className={`graph-node${selected ? " is-selected" : adjacentPeople.has(node.id) ? " is-adjacent" : ""}`}
                role="button"
                tabIndex={0}
                aria-label={`查看${person.name}人物详情`}
                aria-pressed={selected}
                onClick={(event) => { if (event.button === 0) onSelectPerson(person.id); }}
                onKeyDown={(event) => activate(event, () => onSelectPerson(person.id))}
              >
                <title>{person.name}</title>
                <rect x={-node.width / 2} y={-node.height / 2} width={node.width} height={node.height} rx={8} />
                <circle cx={-node.width / 2 + 26} cy={0} r={17} fill="var(--app-color-accent)" />
                <text className="graph-node__glyph" x={-node.width / 2 + 26} y={1} textAnchor="middle" dominantBaseline="central">{personGlyph(person.name)}</text>
                <text className="graph-node__name" x={-node.width / 2 + 51} y={1} dominantBaseline="central">{node.shortName}</text>
              </g>
            );
          })}
        </g>
      </svg>
      {!layout ? <div className="graph-canvas-status" role={layoutError ? "alert" : "status"}><p>{layoutError || "正在排列全书人物关系网络…"}</p>{layoutError ? <button type="button" onClick={() => setAttempt((value) => value + 1)}>重试图谱布局</button> : null}</div> : null}
      <div className="graph-canvas__tools" aria-label="画布控制">
        <div className="graph-zoom-controls">
          <button type="button" aria-label="缩小图谱" disabled={!layout || camera.scale <= GRAPH_CAMERA.minScale} onClick={() => zoomBy(1 / GRAPH_CAMERA.buttonZoomFactor)}><Minus size={18} /></button>
          <output aria-label="缩放比例">{Math.round(camera.scale * 100)}%</output>
          <button type="button" aria-label="放大图谱" disabled={!layout || camera.scale >= GRAPH_CAMERA.maxScale} onClick={() => zoomBy(GRAPH_CAMERA.buttonZoomFactor)}><Plus size={18} /></button>
        </div>
        <button type="button" className="graph-icon-button" aria-label="复位图谱视图" title="适配全图" disabled={!layout} onClick={() => { if (layout) updateCamera(fitGraphCamera(layout.bounds, viewport)); }}><Maximize size={19} /></button>
      </div>
      <p className="graph-canvas__hint">滚轮缩放 · 右键拖拽平移 · 左键选中人物或关系</p>
    </div>
  );
}
