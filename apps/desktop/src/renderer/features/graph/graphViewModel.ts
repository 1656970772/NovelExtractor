import type { CharacterGraphDto, GraphPersonDto, GraphRelationDto, GraphRelationStyleDto } from "../../../shared/graphTypes";

export interface GraphRelationType {
  key: string;
  kind: string;
  label: string;
  color: string;
  count: number;
}

export function graphRelationTypeKey(relation: Pick<GraphRelationDto, "kind" | "label">): string {
  return JSON.stringify([relation.kind, relation.label.trim()]);
}

export function validGraphRelations(graph: CharacterGraphDto): GraphRelationDto[] {
  const people = new Set(graph.people.map((person) => person.id));
  return graph.relations.filter((relation) => people.has(relation.sourceId)
    && people.has(relation.targetId) && relation.sourceId !== relation.targetId);
}

/** Concrete relation choices come from this book's data, including unfamiliar kinds. */
export function graphRelationTypes(relations: GraphRelationDto[], styles: GraphRelationStyleDto[]): GraphRelationType[] {
  const choices = new Map<string, GraphRelationType>();
  const ranks = new Map(styles.map((style, index) => [style.kind, index]));
  for (const relation of relations) {
    const key = graphRelationTypeKey(relation);
    const style = styles.find((entry) => entry.kind === relation.kind);
    const choice = choices.get(key) ?? { key, kind: relation.kind,
      label: relation.label.trim() || style?.label || "未说明关系",
      color: style?.color ?? "var(--app-color-ink-soft)", count: 0 };
    choice.count += 1;
    choices.set(key, choice);
  }
  return [...choices.values()].sort((a, b) =>
    (ranks.get(a.kind) ?? styles.length) - (ranks.get(b.kind) ?? styles.length)
    || a.label.localeCompare(b.label, "zh-Hans-CN") || a.key.localeCompare(b.key));
}

export function graphPeopleByDegree(graph: CharacterGraphDto): GraphPersonDto[] {
  const neighbors = new Map<string, Set<string>>();
  for (const edge of graph.relations) {
    for (const [from, to] of [[edge.sourceId, edge.targetId], [edge.targetId, edge.sourceId]]) {
      if (!from || !to) continue;
      const set = neighbors.get(from) ?? new Set<string>();
      set.add(to);
      neighbors.set(from, set);
    }
  }
  return [...graph.people].sort((a, b) =>
    (neighbors.get(b.id)?.size ?? 0) - (neighbors.get(a.id)?.size ?? 0)
    || a.name.localeCompare(b.name, "zh-Hans-CN")
    || a.id.localeCompare(b.id)
  );
}

export function findGraphPeople(people: GraphPersonDto[], query: string): GraphPersonDto[] {
  const value = query.trim().toLocaleLowerCase();
  return value ? people.filter((person) => [person.name, ...person.aliases]
    .some((name) => name.toLocaleLowerCase().includes(value))) : people;
}

export function otherPersonId(relation: GraphRelationDto, personId: string): string {
  return relation.sourceId === personId ? relation.targetId : relation.sourceId;
}

export function directRelations(graph: CharacterGraphDto, personId: string): GraphRelationDto[] {
  return validGraphRelations(graph).filter((relation) =>
    (relation.sourceId === personId || relation.targetId === personId)
  );
}

export function sortGraphRelations(relations: GraphRelationDto[], personId: string, people: GraphPersonDto[], styles: GraphRelationStyleDto[]): GraphRelationDto[] {
  const names = new Map(people.map((person) => [person.id, person.name]));
  const ranks = new Map(styles.map((style, index) => [style.kind, index]));
  return [...relations].sort((left, right) =>
    (ranks.get(left.kind) ?? styles.length) - (ranks.get(right.kind) ?? styles.length)
    || right.sources.length - left.sources.length
    || (names.get(otherPersonId(left, personId)) ?? "").localeCompare(names.get(otherPersonId(right, personId)) ?? "", "zh-Hans-CN")
    || left.label.localeCompare(right.label, "zh-Hans-CN")
    || left.id.localeCompare(right.id)
  );
}

export function personGlyph(name: string): string {
  return Array.from(name.trim()).at(-1) ?? "人";
}

export function graphError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}
