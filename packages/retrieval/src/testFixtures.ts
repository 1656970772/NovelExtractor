import type { CardRetrievalDocument } from "./types";

export function retrievalDocument(
  input: Partial<CardRetrievalDocument> & Pick<CardRetrievalDocument, "cardId" | "cardName">
): CardRetrievalDocument {
  return {
    cardHash: `hash-${input.cardId}`,
    normalizedNames: [],
    summary: "",
    lexicalText: "",
    embeddingText: "",
    relationKeys: [],
    ...input
  };
}
