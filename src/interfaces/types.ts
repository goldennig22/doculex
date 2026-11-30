import type { z } from 'zod';
import type { answerBasisSchema, askResponseSchema, citationSchema, langSchema } from '../utils/schemas';
import type { ActCode } from '../services/citations/acts';

export type PageText = { page: number; text: string };

export type UploadDocumentInput = {
    file: Buffer,
    title: string,
    language: 'fr'|'en',
    sourceUrl?: string|null,
    actCode: ActCode,
    actVersion: string,
}

export type ChunkDraft = {
  articleRef: string; // statute: "1", "12 bis", "35-1"; decision: a section ("faits", "moyen-2", "dispositif")
  part: number; // 0 for the first (or only) part of an article
  pageStart: number;
  pageEnd: number;
  content: string;
  sectionPath: string|null;
  tokenCount: number;
};

export type ShowDocumentInput = {
    documentId: string
}

export type SearchResult = {
    id: string,
    articleRef: string,
    pageStart: number,
    content: string,
    similarity?: number,
    documentTitle: string,
    documentId: string,
}

/** What the prompt numbers <source n="…">: an article of a statute, or one section of a published decision. */
type SourceBase = {
    n: number,
    documentId: string,
    documentTitle: string,
    /** Every part joined, part labels removed. */
    content: string,
    pageStart: number,
    pageEnd: number,
}

export type ArticleSource = SourceBase & {
    kind: 'article',
    articleRef: string,
    sectionPath: string|null,
    /** The act this statute holds (documents.act_code / act_version), to link the decisions that apply it. */
    actCode: string|null,
    actVersion: string|null,
}

export type DecisionType = 'arret' | 'avis' | 'ordonnance' | 'autre';

/** A decision applies an article that is also in the prompt: the article comes first, then the court's reading. */
export type Interpretation = {
    /** n of the article source. */
    source: number,
    articleRef: string,
    actCode: string,
    /** The version the court applied (decision_citations.act_version); null when the linker couldn't tell. */
    decisionVersion: string|null,
    /** The version of the text in the prompt. */
    sourceVersion: string|null,
    /** false: the prompt holds another version than the one the court applied (191/2015 applied AUSCGIE 2014 art. 864,
     *  the prompt has the 1997 text), so the prompt says so instead of presenting them as the same text. */
    sameVersion: boolean,
}

export type DecisionSource = SourceBase & {
    kind: 'decision',
    decisionId: string,
    caseNumber: string|null,
    court: string|null,
    decisionDate: string|null,
    decisionType: DecisionType,
    /** chunks.article_ref of the section sent: always a quotable one ("moyen-1", "dispositif", "texte"). */
    section: string,
    interprets: Interpretation[],
}

export type Source = ArticleSource | DecisionSource;

export type UserQuery = {
    id?: string,
    question: string,
    language: string,
    found: boolean,
    stoppedAt: 'threshold' | 'llm' | 'no_valid_citation' | 'error'| null,
    topSimilarity: number|null,
    /** Layer 1's two halves, before the mix strategy picked what counts; topDecision null when not searched. */
    topArticle: number|null,
    topDecision: number|null,
    /** ASK_HYBRID: the question in the other language; null when not translated or the translation failed. */
    translatedQuestion: string|null,
    translationModel: string|null,
    /** The answering model. Tokens and cost add up every LLM call made for the question. */
    model: string|null,
    inputTokens: number|null,
    outputTokens: number|null,
    costUsd: number|null,
    latencyMs: number,
    /** 'api': the route; 'eval': the answer eval script (paid test runs, kept apart from real traffic). */
    source: QuerySource,
}

export type QuerySource = 'api' | 'eval';

// Inferred from the response schemas, so the API docs, the serializer and the code can't disagree
export type Citation = z.infer<typeof citationSchema>;
export type ArticleCitation = Extract<Citation, { type: 'article' }>;
export type DecisionCitation = Extract<Citation, { type: 'decision' }>;

export type AskResponse = z.infer<typeof askResponseSchema>;
export type AnswerBasis = z.infer<typeof answerBasisSchema>;

export type Lang = z.infer<typeof langSchema>;

export type SourceRef = { document: string; article: string };

export type DecisionRef = { caseNumber: string|null; section: string };

/** Why a citation the model returned was not shown (answer.service.ts, checkCitation). */
export type CitationRejection = 'unknown_source' | 'too_short' | 'not_in_source' | 'not_quotable' | 'party_argument';

export type AskTrace = UserQuery & {
    sourceArticles: SourceRef[];
    sourceDecisions: DecisionRef[];
    rejectedCitations: { source: number; reason: CitationRejection }[];
};

export type AskResult = { response: AskResponse; trace: AskTrace };

export type Role = 'admin' | 'reviewer' | 'contributor';

export type ApiKeyIdentity = { id: string | null; role: Role; label: string }; 
export type DocumentKind = 'statute' | 'decision';
