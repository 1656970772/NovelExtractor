import { useEffect, useMemo, useState } from "react";
import type { CSSProperties } from "react";
import { ArrowLeft, ChevronRight, FileText, LocateFixed, RefreshCw, Search, Users, X } from "lucide-react";
import type { CharacterGraphDto, GetCharacterGraphDto, GetGraphSourceDto, GraphRelationKind, GraphRelationStyleDto, GraphSourceDto, GraphSourcePreviewDto } from "../../../shared/graphTypes";
import { GraphCanvas } from "./GraphCanvas";
import { GraphSourceDialog } from "./GraphSourceDialog";
import { directRelations, findGraphPeople, graphError, graphPeopleByDegree, graphRelationTypeKey, graphRelationTypes, otherPersonId, personGlyph, sortGraphRelations, validGraphRelations } from "./graphViewModel";
import "./graph.css";

export interface GraphPageProps {
  projectId: string;
  books: ReadonlyArray<{ id: string; displayName: string }>;
  initialBookId?: string | null;
  loadGraph?: (input: GetCharacterGraphDto) => Promise<CharacterGraphDto>;
  loadSource?: (input: GetGraphSourceDto) => Promise<GraphSourcePreviewDto>;
}

export function GraphPage(props: GraphPageProps) {
  return <GraphProjectPage key={props.projectId} {...props} />;
}

function GraphProjectPage(props: GraphPageProps) {
  const [chosenBookId, setChosenBookId] = useState(props.initialBookId ?? "");
  const bookId = props.books.some((book) => book.id === chosenBookId) ? chosenBookId : props.books[0]?.id ?? "";
  return <GraphBookPage key={bookId} {...props} bookId={bookId} onBookChange={setChosenBookId} />;
}

function uniqueSources(sources: GraphSourceDto[]): GraphSourceDto[] {
  const seen = new Set<string>();
  return sources.filter((source) => {
    const key = JSON.stringify([source.reportId, source.cardId, source.cardHash]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function GraphBookPage({ projectId, books, bookId, loadGraph, loadSource, onBookChange }: GraphPageProps & { bookId: string; onBookChange: (id: string) => void }) {
  const [graph, setGraph] = useState<CharacterGraphDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [personId, setPersonId] = useState<string | null>(null);
  const [relationId, setRelationId] = useState<string | null>(null);
  const [filterTypes, setFilterTypes] = useState<string[] | null>(null);
  const [typeQuery, setTypeQuery] = useState("");
  const [focusRequest, setFocusRequest] = useState<{ personId: string; revision: number } | null>(null);
  const [sourceInput, setSourceInput] = useState<GetGraphSourceDto | null>(null);

  useEffect(() => {
    let active = true;
    setSourceInput(null);
    setRelationId(null);
    setError("");
    if (!bookId) return;
    if (!loadGraph) {
      setError("当前版本无法读取图谱，请更新桌面端后重试。");
      return;
    }
    setLoading(true);
    Promise.resolve().then(() => active ? loadGraph({ projectId, bookId }) : null).then((result) => {
      if (!active || !result) return;
      setGraph(result);
      setPersonId((current) => result.people.some((person) => person.id === current) ? current : graphPeopleByDegree(result)[0]?.id ?? null);
    }).catch((reason: unknown) => {
      if (active) setError(graphError(reason, "读取人物关系失败，请重试。"));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [projectId, bookId, loadGraph, refresh]);

  const people = useMemo(() => graph ? graphPeopleByDegree(graph) : [], [graph]);
  const foundPeople = useMemo(() => findGraphPeople(people, query), [people, query]);
  const person = people.find((entry) => entry.id === personId) ?? null;
  const networkRelations = useMemo(() => graph ? validGraphRelations(graph) : [], [graph]);
  const types = useMemo(() => graphRelationTypes(networkRelations, graph?.relationStyles ?? []), [networkRelations, graph]);
  const visibleNetworkRelations = useMemo(() => networkRelations.filter((relation) => filterTypes === null || filterTypes.includes(graphRelationTypeKey(relation))), [networkRelations, filterTypes]);
  const allRelations = useMemo(() => graph && person ? sortGraphRelations(directRelations(graph, person.id), person.id, graph.people, graph.relationStyles) : [], [graph, person]);
  const relations = allRelations.filter((relation) => filterTypes === null || filterTypes.includes(graphRelationTypeKey(relation)));
  const selectedRelation = visibleNetworkRelations.find((relation) => relation.id === relationId) ?? null;
  const peopleById = new Map(people.map((entry) => [entry.id, entry]));
  const relationStyles: GraphRelationStyleDto[] = [...(graph?.relationStyles ?? [])];
  for (const relation of graph?.relations ?? []) {
    if (!relationStyles.some((style) => style.kind === relation.kind)) relationStyles.push({ kind: relation.kind, label: "其他", color: "var(--app-color-ink-soft)" });
  }
  const styleFor = (kind: GraphRelationKind) => relationStyles.find((style) => style.kind === kind);
  const colorStyle = (color?: string) => ({ "--graph-relation-color": color ?? "var(--app-color-ink-soft)" }) as CSSProperties;
  const selectPerson = (id: string) => { setPersonId(id); setRelationId(null); };
  function locatePerson(id: string) {
    selectPerson(id);
    setFocusRequest((current) => ({ personId: id, revision: (current?.revision ?? 0) + 1 }));
  }
  function toggleType(key: string) {
    const current = filterTypes ?? types.map((type) => type.key);
    setFilterTypes(current.includes(key) ? current.filter((value) => value !== key) : [...current, key]);
    setRelationId(null);
  }
  function openSource(source: GraphSourceDto) {
    setSourceInput({ projectId, bookId, reportId: source.reportId, cardId: source.cardId, cardHash: source.cardHash });
  }
  function sourceButtons(sources: GraphSourceDto[]) {
    return uniqueSources(sources).map((source) => <button key={`${source.reportId}:${source.cardId}`} type="button" className="graph-source-link" onClick={() => openSource(source)}><FileText size={17} aria-hidden="true" /><span>{source.reportName} · {source.cardName}</span><ChevronRight size={17} aria-hidden="true" /></button>);
  }

  return (
    <section className="graph-page" aria-labelledby="graph-title">
      <aside className="graph-search-panel" aria-label="人物搜索">
        <div className="graph-search-input"><Search size={18} aria-hidden="true" /><input aria-label="搜索人物姓名或别名" placeholder="搜索人物姓名或别名" value={query} onChange={(event) => setQuery(event.target.value)} disabled={!graph} />{query ? <button type="button" aria-label="清除搜索" onClick={() => setQuery("")}><X size={17} /></button> : null}</div>
        <div className="graph-section-heading"><h2>{query.trim() ? "搜索结果" : "全部人物"}</h2><span>{foundPeople.length}</span></div>
        <div className="graph-person-list" aria-label="人物列表">
          {foundPeople.map((entry) => <button key={entry.id} type="button" className={`graph-person-result${entry.id === personId ? " is-selected" : ""}`} aria-pressed={entry.id === personId} onClick={() => locatePerson(entry.id)}><span className="graph-avatar" aria-hidden="true">{personGlyph(entry.name)}</span><span className="graph-person-result__copy"><strong>{entry.name}</strong><small>{query.trim() && !entry.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) ? `别名：${entry.aliases.filter((alias) => alias.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).join("、")}` : entry.aliases.length ? entry.aliases.join("、") : "角色卡"}</small></span></button>)}
          {graph && foundPeople.length === 0 ? <p className="graph-empty">{query ? "没有匹配的人物，试试其他姓名或别名。" : "当前书籍暂无已提取人物。"}</p> : null}
          {!graph ? <p className="graph-empty">{loading ? "正在整理人物…" : "选择已提取角色卡的书籍后查看人物。"}</p> : null}
        </div>
        {query ? <button type="button" className="graph-clear-search" onClick={() => setQuery("")}><X size={16} />清除搜索</button> : null}
        <p className="graph-search-note">仅展示已提取人物与有来源的关系</p>
      </aside>

      <header className="graph-page-heading">
        <div><p className="section-kicker">Graph</p><h1 id="graph-title">人物关系图谱</h1></div>
        <div className="graph-page-heading__actions"><select aria-label="图谱书籍" value={bookId} disabled={books.length === 0} onChange={(event) => onBookChange(event.target.value)}>{books.length ? books.map((book) => <option key={book.id} value={book.id}>{book.displayName}</option>) : <option value="">暂无书籍</option>}</select><button type="button" className="graph-refresh" onClick={() => setRefresh((value) => value + 1)} disabled={loading || !bookId || !loadGraph}><RefreshCw size={17} className={loading ? "graph-spinning" : undefined} />{loading ? "读取中…" : "更新图谱"}</button></div>
      </header>

      <div className="graph-workspace">
        {error ? <div className="state-banner state-banner--danger" role="alert">{error}{graph ? " 当前仍显示上次成功读取的图谱。" : ""}</div> : null}
        <section className="graph-map-panel" aria-label="人物关系画布" aria-busy={loading}>
          <div className="graph-map-heading">
            <div><h2>全书人物网络</h2><span className="graph-muted">{person ? `已选中：${person.name}` : "左键选择人物或关系"}</span></div>
            {graph && types.length ? <details className="graph-filter-menu">
              <summary>关系类型 · {filterTypes === null ? `全部 ${types.length} 种` : `${types.filter((type) => filterTypes.includes(type.key)).length} / ${types.length} 种`}</summary>
              <div className="graph-filter-popover">
                <div className="graph-filter-actions"><button type="button" onClick={() => { setFilterTypes(null); setRelationId(null); }}>全选关系</button><button type="button" onClick={() => { setFilterTypes([]); setRelationId(null); }}>清空筛选</button></div>
                <input type="search" aria-label="搜索关系类型" placeholder="搜索具体关系" value={typeQuery} onChange={(event) => setTypeQuery(event.target.value)} />
                <div className="graph-filters" role="group" aria-label="关系类型筛选">
                  {types.filter((type) => type.label.includes(typeQuery.trim())).map((type) => <button key={type.key} type="button" aria-label={type.label} aria-pressed={filterTypes === null || filterTypes.includes(type.key)} style={colorStyle(type.color)} onClick={() => toggleType(type.key)}><i aria-hidden="true" /><span>{type.label}</span><small>{type.count}</small></button>)}
                </div>
                <p className="graph-muted">按本书已提取的具体关系筛选</p>
              </div>
            </details> : null}
          </div>
          {graph && graph.people.length ? <>
            <GraphCanvas people={graph.people} relations={visibleNetworkRelations} layoutRelations={networkRelations} styles={relationStyles} selectedPersonId={personId} selectedRelationId={relationId} focusPersonId={focusRequest?.personId} focusRevision={focusRequest?.revision} onSelectPerson={selectPerson} onSelectRelation={setRelationId} />
            {visibleNetworkRelations.length === 0 ? <p className="graph-map-empty" role="status">{networkRelations.length ? "当前筛选下暂无关系，请调整关系类型。" : "尚无可识别的关系连线，可选择人物查看来源卡片。"}</p> : null}
            <div className="graph-map-footer"><span>全书 {graph.people.length} 位人物 · 显示 {visibleNetworkRelations.length} / {networkRelations.length} 条关系</span><span>人物之间的关系均保留在网络中</span></div>
          </> : <div className="graph-main-empty" role="status"><Users size={42} aria-hidden="true" /><h2>{loading ? "正在读取人物关系" : !bookId ? "项目中暂无书籍" : error ? "图谱读取失败" : "当前书籍暂无人物图谱"}</h2><p>{loading ? "从已提取角色卡整理人物与关系来源。" : !bookId ? "先在小说提取中导入书籍。" : error ? "可点击更新图谱重试。" : "完成角色卡提取后，点击更新图谱即可查看。"}</p></div>}
        </section>
        {graph ? <footer className="graph-coverage"><span>{graph.people.length} 位人物 · {graph.sourceCardCount} 张来源卡片</span><span>更新于 {new Date(graph.generatedAt).toLocaleString("zh-CN", { hour12: false })}</span>{graph.unresolvedRelationCount > 0 ? <span className="graph-pending">{graph.unresolvedRelationCount} 处关系待确认</span> : null}{graph.notices.length > 0 ? <details><summary>查看整理说明（{graph.notices.length}）</summary><ul>{graph.notices.map((notice, index) => <li key={index}>{notice}</li>)}</ul></details> : null}</footer> : null}
      </div>

      <aside className="graph-detail-panel" aria-label={selectedRelation ? "关系详情" : "人物详情"}>
        {selectedRelation ? <>
          <button type="button" className="graph-back-button" onClick={() => setRelationId(null)}><ArrowLeft size={16} />返回人物详情</button>
          <h2>关系详情</h2><div className="graph-relation-title" style={colorStyle(styleFor(selectedRelation.kind)?.color)}><span>{peopleById.get(selectedRelation.sourceId)?.name}</span><strong>{selectedRelation.label || styleFor(selectedRelation.kind)?.label || "其他关系"}</strong><span>{peopleById.get(selectedRelation.targetId)?.name}</span></div>
          <p className="graph-muted">双方关系以来源说明为准；同一对人物可以存在多种关系。</p>
          <section className="graph-detail-section"><h3>来源说明</h3>{selectedRelation.sources.length ? selectedRelation.sources.map((source, index) => <div className="graph-evidence" key={`${source.reportId}:${source.cardId}:${index}`}><p className="graph-evidence__field">{source.fieldName || "关系描述"}</p><blockquote>{source.excerpt || "来源卡片未提供摘录，可打开卡片核对。"}</blockquote>{sourceButtons([source])}</div>) : <p className="graph-muted">该关系暂无可打开的来源说明。</p>}</section>
        </> : person ? <>
          <h2>人物详情</h2><div className="graph-person-title"><span className="graph-avatar graph-avatar--large" aria-hidden="true">{personGlyph(person.name)}</span><div><h3>{person.name}</h3><span className="graph-card-tag">角色卡</span></div></div>
          <button type="button" className="graph-locate-person" onClick={() => locatePerson(person.id)}><LocateFixed size={16} />定位人物</button>
          {person.aliases.length ? <p className="graph-muted">别名：{person.aliases.join("、")}</p> : null}<p className="graph-summary">{person.summary || "暂无人物简介，可查看来源卡片。"}</p>
          <section className="graph-detail-section"><div className="graph-section-heading"><h3>直接关系</h3><span>{relations.length}</span></div><div className="graph-relation-list">{relations.map((relation) => <button key={relation.id} type="button" style={colorStyle(styleFor(relation.kind)?.color)} onClick={() => setRelationId(relation.id)}><i aria-hidden="true" /><span>{peopleById.get(otherPersonId(relation, person.id))?.name ?? "未知人物"}</span><small>{relation.label || styleFor(relation.kind)?.label || "其他关系"}</small><ChevronRight size={14} aria-hidden="true" /></button>)}</div>{relations.length === 0 ? <p className="graph-muted">{allRelations.length ? "当前筛选下暂无关系。" : "暂无可确认的直接关系。"}</p> : null}</section>
          <section className="graph-detail-section"><h3>来源卡片</h3>{person.sources.length ? sourceButtons(person.sources) : <p className="graph-muted">暂无可打开的来源卡片。</p>}</section>
        </> : <div className="graph-detail-empty"><Users size={28} /><h2>人物详情</h2><p>选择人物查看简介、直接关系与来源卡片。</p></div>}
      </aside>
      {sourceInput ? <GraphSourceDialog key={`${sourceInput.reportId}:${sourceInput.cardId}`} input={sourceInput} loadSource={loadSource} onClose={() => setSourceInput(null)} /> : null}
    </section>
  );
}
