import type { SafeMarkdownPreviewDto } from "./ipcTypes";

/** Open vocabulary; the graph's relationStyles describes configured kinds. */
export type GraphRelationKind = string;

export interface GraphSourceDto {
  reportId: string;
  reportName: string;
  cardId: string;
  cardName: string;
  cardHash: string;
  fieldName: string;
  excerpt: string;
}

export interface GraphPersonDto {
  id: string;
  name: string;
  aliases: string[];
  summary: string;
  sources: GraphSourceDto[];
}

export interface GraphRelationDto {
  id: string;
  sourceId: string;
  targetId: string;
  kind: GraphRelationKind;
  label: string;
  sources: GraphSourceDto[];
}

export interface GraphRelationStyleDto {
  kind: GraphRelationKind;
  label: string;
  color: string;
}

export interface CharacterGraphDto {
  bookId: string;
  generatedAt: string;
  sourceSignature: string;
  people: GraphPersonDto[];
  relations: GraphRelationDto[];
  relationStyles: GraphRelationStyleDto[];
  sourceCardCount: number;
  unresolvedRelationCount: number;
  notices: string[];
}

export interface GetCharacterGraphDto {
  projectId: string;
  bookId: string;
}

export interface GetGraphSourceDto extends GetCharacterGraphDto {
  reportId: string;
  cardId: string;
  cardHash: string;
}

export interface GraphSourcePreviewDto {
  cardName: string;
  reportName: string;
  preview: SafeMarkdownPreviewDto;
}
