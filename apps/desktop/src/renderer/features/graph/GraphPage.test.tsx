/* @vitest-environment jsdom */
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CharacterGraphDto, GraphPersonDto, GraphRelationDto, GraphSourceDto, GraphSourcePreviewDto } from "../../../shared/graphTypes";
import { GraphPage } from "./GraphPage";
import { graphRelationTypes, sortGraphRelations } from "./graphViewModel";


// Camera and pointer behavior has its own Canvas/Electron tests. Here we verify the full graph input.
vi.mock("./GraphCanvas", () => ({ GraphCanvas: (props: {
  people: GraphPersonDto[]; relations: GraphRelationDto[]; layoutRelations: GraphRelationDto[];
  selectedPersonId: string | null; focusPersonId?: string; focusRevision?: number;
  onSelectPerson(id: string): void; onSelectRelation(id: string): void;
}) => {
  const selected = props.people.find((p) => p.id === props.selectedPersonId);
  return <div data-testid="network" data-people={props.people.map((p) => p.id).join(",")} data-layout={props.layoutRelations.map((r) => r.id).join(",")} data-focus={props.focusPersonId} data-focus-revision={props.focusRevision}>
    {props.people.map((p) => <button key={p.id} onClick={() => props.onSelectPerson(p.id)}>选择人物：{p.name}</button>)}
    {props.relations.map((r) => {
      const from = props.people.find((p) => p.id === r.sourceId)!;
      const to = props.people.find((p) => p.id === r.targetId)!;
      const names = selected?.id === to.id ? [to.name, from.name] : [from.name, to.name];
      return <button key={r.id} data-relation-id={r.id} aria-label={"查看" + names[0] + "与" + names[1] + "的关系：" + r.label} onClick={() => props.onSelectRelation(r.id)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") props.onSelectRelation(r.id); }}>{r.label}</button>;
    })}
  </div>;
} }));

const source: GraphSourceDto = { reportId: "role-report", reportName: "角色卡", cardId: "card-a", cardName: "甲", cardHash: "hash-a", fieldName: "重要关系与关系机制", excerpt: "甲拜乙为师，乙传授其修行方法。" };
const person = (id: string, name: string, aliases: string[] = []): GraphPersonDto => ({ id, name, aliases, summary: `${name}的简介`, sources: [{ ...source, cardId: `card-${id}`, cardName: name }] });
const graph: CharacterGraphDto = {
  bookId: "book-a", generatedAt: "2026-09-08T06:00:00Z", sourceSignature: "signature", sourceCardCount: 4, unresolvedRelationCount: 2, notices: ["一处身份存在歧义，尚未合并。"],
  people: [person("b", "乙", ["青衣先生"]), person("a", "甲"), person("c", "丙")],
  relations: [
    { id: "mentor", sourceId: "a", targetId: "b", kind: "mentor", label: "师徒", sources: [source] },
    { id: "hostile", sourceId: "c", targetId: "a", kind: "hostile", label: "敌对", sources: [{ ...source, excerpt: "丙追杀甲。" }] }
  ],
  relationStyles: [{ kind: "mentor", label: "师徒", color: "#29826e" }, { kind: "hostile", label: "敌对", color: "#bc5948" }]
};
const preview: GraphSourcePreviewDto = { cardName: "甲", reportName: "角色卡", preview: { reportId: "role-report", generatedAt: "2026-09-08T06:00:00Z", html: "<p>完整来源内容，保留角色卡说明。</p>", headings: [] } };
const books = [{ id: "book-a", displayName: "测试小说甲" }, { id: "book-b", displayName: "测试小说乙" }];
const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");

beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } }
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const [name, descriptor] of [["showModal", originalShowModal], ["close", originalClose]] as const) {
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  }
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("GraphPage", () => {
  it("selects the most connected person, supports alias search and opens relation evidence with the keyboard", async () => {
    const loadGraph = vi.fn().mockResolvedValue(graph);
    const loadSource = vi.fn().mockResolvedValue(preview);
    render(<GraphPage projectId="project" books={books} loadGraph={loadGraph} loadSource={loadSource} />);
    expect(await screen.findByText("已选中：甲")).toBeInTheDocument();
    expect(screen.getByText("2 处关系待确认")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索人物姓名或别名" }), { target: { value: "青衣" } });
    const people = within(screen.getByLabelText("人物列表"));
    expect(people.getByRole("button", { name: /乙.*别名：青衣先生/ })).toBeInTheDocument();
    expect(people.queryByText("甲")).not.toBeInTheDocument();
    fireEvent.click(people.getByRole("button", { name: /青衣先生/ }));
    expect(screen.getByText("已选中：乙")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "查看乙与甲的关系：师徒" }), { key: "Enter" });
    const details = within(screen.getByRole("complementary", { name: "关系详情" }));
    expect(details.getByText(source.excerpt)).toBeInTheDocument();
    fireEvent.click(details.getByRole("button", { name: "角色卡 · 甲" }));
    expect(await screen.findByText("完整来源内容，保留角色卡说明。")).toBeInTheDocument();
    expect(loadSource).toHaveBeenCalledWith({ projectId: "project", bookId: "book-a", reportId: "role-report", cardId: "card-a", cardHash: "hash-a" });
    fireEvent.click(screen.getByRole("button", { name: "关闭来源说明" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("filters both the canvas and complete relationship list, and can clear search", async () => {
    render(<GraphPage projectId="project" books={books} loadGraph={vi.fn().mockResolvedValue(graph)} />);
    await screen.findByText("已选中：甲");
    document.querySelector<HTMLDetailsElement>(".graph-filter-menu")!.open = true;
    const filters = within(screen.getByLabelText("关系类型筛选"));
    fireEvent.click(filters.getByRole("button", { name: "敌对" }));
    expect(screen.queryByRole("button", { name: "查看甲与丙的关系：敌对" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("complementary", { name: "人物详情" })).queryByText("丙")).not.toBeInTheDocument();
    fireEvent.click(filters.getByRole("button", { name: "师徒" }));
    expect(screen.getByText("当前筛选下暂无关系，请调整关系类型。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "全选关系" }));
    expect(screen.getByRole("button", { name: "查看甲与丙的关系：敌对" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索人物姓名或别名" }), { target: { value: "不存在的人" } });
    expect(screen.getByText("没有匹配的人物，试试其他姓名或别名。")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "清除搜索" })[0]!);
    expect(within(screen.getByLabelText("人物列表")).getAllByRole("button")).toHaveLength(3);
  });

  it("discards a late response after a book switch and resets the previous book context", async () => {
    const first = deferred<CharacterGraphDto>();
    const loadGraph = vi.fn().mockImplementation(({ bookId }) => bookId === "book-a" ? first.promise : Promise.resolve({ ...graph, bookId: "book-b", people: [person("z", "另一本人物")], relations: [] }));
    render(<GraphPage projectId="project" books={books} loadGraph={loadGraph} />);
    await waitFor(() => expect(loadGraph).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole("combobox", { name: "图谱书籍" }), { target: { value: "book-b" } });
    expect(await screen.findByText("已选中：另一本人物")).toBeInTheDocument();
    await act(async () => { first.resolve(graph); });
    expect(screen.queryByText("已选中：甲")).not.toBeInTheDocument();
    expect(screen.getByText("尚无可识别的关系连线，可选择人物查看来源卡片。")).toBeInTheDocument();
  });

  it("removes the old graph and source dialog immediately when switching project", async () => {
    const pending = deferred<GraphSourcePreviewDto>();
    const loadGraph = vi.fn().mockImplementation(({ projectId }) => Promise.resolve(projectId === "old" ? graph : { ...graph, people: [], relations: [] }));
    const loadSource = vi.fn().mockReturnValue(pending.promise);
    const { rerender } = render(<GraphPage projectId="old" books={books} loadGraph={loadGraph} loadSource={loadSource} />);
    await screen.findByText("已选中：甲");
    fireEvent.click(screen.getByRole("button", { name: "角色卡 · 甲" }));
    await waitFor(() => expect(loadSource).toHaveBeenCalledOnce());
    rerender(<GraphPage projectId="new" books={books} loadGraph={loadGraph} loadSource={loadSource} />);
    expect(screen.queryByText("已选中：甲")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await screen.findByText("当前书籍暂无人物图谱");
    await act(async () => { pending.resolve(preview); });
    expect(screen.queryByText("完整来源内容，保留角色卡说明。")).not.toBeInTheDocument();
  });

  it("provides loading, missing API, empty book and recoverable error states", async () => {
    const { rerender } = render(<GraphPage projectId="none" books={[]} />);
    expect(screen.getByText("项目中暂无书籍")).toBeInTheDocument();
    rerender(<GraphPage projectId="missing" books={books} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("当前版本无法读取图谱");
    const pending = deferred<CharacterGraphDto>();
    const loadGraph = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(graph);
    rerender(<GraphPage projectId="retry" books={books} loadGraph={loadGraph} />);
    expect(screen.getByText("正在读取人物关系")).toBeInTheDocument();
    await act(async () => { pending.reject(new Error("报告暂时不可用")); });
    expect(screen.getByRole("alert")).toHaveTextContent("报告暂时不可用");
    fireEvent.click(screen.getByRole("button", { name: "更新图谱" }));
    expect(await screen.findByText("已选中：甲")).toBeInTheDocument();
  });

  it("keeps the previous successful graph on refresh failure and labels it explicitly", async () => {
    const loadGraph = vi.fn().mockResolvedValueOnce(graph).mockRejectedValueOnce(new Error("读取失败"));
    render(<GraphPage projectId="project" books={books} loadGraph={loadGraph} />);
    await screen.findByText("已选中：甲");
    fireEvent.click(screen.getByRole("button", { name: "更新图谱" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("当前仍显示上次成功读取的图谱");
    expect(screen.getByText("已选中：甲")).toBeInTheDocument();
  });

  it("retains every node and non-selected-person edge while searching, selecting and filtering", async () => {
    const extra = Array.from({ length: 30 }, (_, i) => person("n" + i, "人物" + i));
    const mesh: CharacterGraphDto = {
      ...graph, people: [...graph.people, ...extra, person("isolated", "独立人物")],
      relations: [...graph.relations, ...extra.slice(1).map((p, i) => ({ ...graph.relations[0]!, id: "chain" + i, sourceId: extra[i]!.id, targetId: p.id, kind: "symbiosis", label: "镜像共生" }))]
    };
    render(<GraphPage projectId="project" books={books} loadGraph={vi.fn().mockResolvedValue(mesh)} />);
    const canvas = await screen.findByTestId("network");
    const allPeople = canvas.getAttribute("data-people");
    const allLayout = canvas.getAttribute("data-layout");
    expect(within(canvas).getAllByRole("button", { name: /选择人物/ })).toHaveLength(34);
    expect(canvas.querySelectorAll("[data-relation-id]")).toHaveLength(31);
    fireEvent.click(screen.getByRole("button", { name: "选择人物：甲" }));
    expect(canvas.querySelector('[data-relation-id="chain0"]')).toBeInTheDocument();
    fireEvent.click(canvas.querySelector<HTMLButtonElement>('[data-relation-id="chain0"]')!);
    expect(screen.getByRole("complementary", { name: "关系详情" })).toHaveTextContent("镜像共生");
    fireEvent.change(screen.getByRole("textbox", { name: "搜索人物姓名或别名" }), { target: { value: "青衣" } });
    fireEvent.click(within(screen.getByLabelText("人物列表")).getByRole("button", { name: /青衣先生/ }));
    expect(canvas).toHaveAttribute("data-focus", "b");
    expect(canvas).toHaveAttribute("data-focus-revision", "1");
    fireEvent.click(screen.getByRole("button", { name: "定位人物" }));
    expect(canvas).toHaveAttribute("data-focus-revision", "2");
    document.querySelector<HTMLDetailsElement>(".graph-filter-menu")!.open = true;
    fireEvent.click(screen.getByRole("button", { name: "清空筛选" }));
    fireEvent.click(within(screen.getByRole("group", { name: "关系类型筛选" })).getByRole("button", { name: "镜像共生" }));
    expect(canvas.querySelectorAll("[data-relation-id]")).toHaveLength(29);
    expect(canvas).toHaveAttribute("data-people", allPeople);
    expect(canvas).toHaveAttribute("data-layout", allLayout);
    expect(screen.queryByText("显示更多人物")).not.toBeInTheDocument();
  });


  it("surfaces stale source errors, allows retry, and closes with Escape", async () => {
    const loadSource = vi.fn().mockRejectedValueOnce(new Error("来源卡片已更新，请更新图谱后重试。")).mockResolvedValue(preview);
    render(<GraphPage projectId="project" books={books} loadGraph={vi.fn().mockResolvedValue(graph)} loadSource={loadSource} />);
    await screen.findByText("已选中：甲");
    const opener = screen.getByRole("button", { name: "角色卡 · 甲" });
    opener.focus();
    fireEvent.click(opener);
    expect(await screen.findByRole("alert")).toHaveTextContent("来源卡片已更新");
    fireEvent.click(screen.getByRole("button", { name: "重试读取来源" }));
    await screen.findByText("完整来源内容，保留角色卡说明。");
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { bubbles: false, cancelable: true }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("falls back for unclassified relationships and explains unavailable source API", async () => {
    const unknown: CharacterGraphDto = { ...graph, relationStyles: [], relations: [{ ...graph.relations[0]!, kind: "other", label: "" }] };
    render(<GraphPage projectId="project" books={books} loadGraph={vi.fn().mockResolvedValue(unknown)} />);
    await screen.findByLabelText("关系类型筛选");
    document.querySelector<HTMLDetailsElement>(".graph-filter-menu")!.open = true;
    expect(within(screen.getByLabelText("关系类型筛选")).getByRole("button", { name: "未说明关系" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /角色卡 · / }));
    expect(await screen.findByRole("alert")).toHaveTextContent("当前版本无法读取来源");
  });

  it("retains separate relations for a pair and exposes full long names to keyboard users", async () => {
    const longName = "拥有很长名字的测试人物全名";
    const paired: CharacterGraphDto = {
      ...graph,
      people: [person("a", "甲"), person("b", longName)],
      relations: [graph.relations[0]!, { ...graph.relations[1]!, sourceId: "a", targetId: "b", sources: [{ ...source, excerpt: "后来反目成仇。" }] }]
    };
    render(<GraphPage projectId="project" books={books} loadGraph={vi.fn().mockResolvedValue(paired)} />);
    await screen.findByLabelText("关系类型筛选");
    fireEvent.click(within(screen.getByLabelText("人物列表")).getByRole("button", { name: /甲/ }));
    expect(screen.getByRole("button", { name: `选择人物：${longName}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `查看甲与${longName}的关系：师徒` })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: `查看甲与${longName}的关系：敌对` }), { key: " " });
    expect(within(screen.getByRole("complementary", { name: "关系详情" })).getByText("后来反目成仇。")).toBeInTheDocument();
    document.querySelector<HTMLDetailsElement>(".graph-filter-menu")!.open = true;
    fireEvent.click(within(screen.getByLabelText("关系类型筛选")).getByRole("button", { name: "敌对" }));
    expect(screen.queryByRole("complementary", { name: "关系详情" })).not.toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "人物详情" })).toBeInTheDocument();
  });

  it("creates separate concrete choices and sorts the selected person's detail list by evidence", () => {
    const mixed = [
      { ...graph.relations[0]!, label: "同门" },
      { ...graph.relations[0]!, label: "师兄弟", sources: [source, { ...source, cardId: "second-evidence" }] },
      { ...graph.relations[0]!, kind: "custom", label: "镜像共生" }
    ];
    expect(graphRelationTypes(mixed, graph.relationStyles).map((type) => type.label)).toEqual(expect.arrayContaining(["同门", "师兄弟", "镜像共生"]));
    expect(sortGraphRelations(mixed, "a", graph.people, graph.relationStyles)[0]!.label).toBe("师兄弟");
  });


  it("does not submit duplicate graph or source requests during StrictMode effect replay", async () => {
    const loadGraph = vi.fn().mockResolvedValue(graph);
    const loadSource = vi.fn().mockResolvedValue(preview);
    render(<StrictMode><GraphPage projectId="project" books={books} loadGraph={loadGraph} loadSource={loadSource} /></StrictMode>);
    await screen.findByText("已选中：甲");
    expect(loadGraph).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "角色卡 · 甲" }));
    await screen.findByText("完整来源内容，保留角色卡说明。");
    expect(loadSource).toHaveBeenCalledOnce();
  });
});
