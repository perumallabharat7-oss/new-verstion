import fs from 'fs';
import path from 'path';
import {
  MODULE_DEFINITIONS,
  type CachedPracticeData,
  type DocumentStatusResponse,
  type ExtractedPage,
  type ExtractedTopic,
  type ModuleSummary,
  type PdfChunk,
  type PdfDocumentMeta,
  type QuizAttempt,
  type RetrievedExcerpt,
  type SearchResult,
} from '../src/shared/types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const PDF_FILE_PATH = path.resolve(DATA_DIR, 'uploaded.pdf');
const INDEX_FILE_PATH = path.resolve(DATA_DIR, 'rag_index.json');
const PRACTICE_FILE_PATH = path.resolve(DATA_DIR, 'practice_cache.json');

function assertInsideDataDir(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid file path outside authorized data directory.');
  }
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export interface StoredRagIndex {
  document: PdfDocumentMeta;
  pages: ExtractedPage[];
  topics: ExtractedTopic[];
  chunks: PdfChunk[];
}

interface StoredPracticeFile {
  byModule: Record<string, CachedPracticeData>;
  quizAttempts: QuizAttempt[];
}

let indexCache: StoredRagIndex | null | undefined = undefined;
let practiceCache: StoredPracticeFile | undefined = undefined;

export function getPdfFilePath(): string {
  assertInsideDataDir(PDF_FILE_PATH);
  return PDF_FILE_PATH;
}

export function savePdfBuffer(buffer: Buffer): void {
  ensureDataDir();
  assertInsideDataDir(PDF_FILE_PATH);
  fs.writeFileSync(PDF_FILE_PATH, buffer);
}

export function loadIndex(): StoredRagIndex | null {
  if (indexCache !== undefined) return indexCache;
  ensureDataDir();
  assertInsideDataDir(INDEX_FILE_PATH);
  if (!fs.existsSync(INDEX_FILE_PATH)) {
    indexCache = null;
    return null;
  }
  try {
    const raw = fs.readFileSync(INDEX_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as StoredRagIndex;
    indexCache = parsed;
    return parsed;
  } catch {
    indexCache = null;
    return null;
  }
}

export function saveIndex(index: StoredRagIndex): void {
  ensureDataDir();
  assertInsideDataDir(INDEX_FILE_PATH);
  fs.writeFileSync(INDEX_FILE_PATH, JSON.stringify(index), 'utf8');
  indexCache = index;
}

export function clearAllData(): void {
  ensureDataDir();
  for (const target of [PDF_FILE_PATH, INDEX_FILE_PATH, PRACTICE_FILE_PATH]) {
    assertInsideDataDir(target);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }
  indexCache = null;
  practiceCache = { byModule: {}, quizAttempts: [] };
}

function loadPractice(): StoredPracticeFile {
  if (practiceCache !== undefined) return practiceCache;
  ensureDataDir();
  assertInsideDataDir(PRACTICE_FILE_PATH);
  if (!fs.existsSync(PRACTICE_FILE_PATH)) {
    practiceCache = { byModule: {}, quizAttempts: [] };
    return practiceCache;
  }
  try {
    const raw = fs.readFileSync(PRACTICE_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as StoredPracticeFile;
    practiceCache = {
      byModule: parsed.byModule ?? {},
      quizAttempts: Array.isArray(parsed.quizAttempts) ? parsed.quizAttempts : [],
    };
    return practiceCache;
  } catch {
    practiceCache = { byModule: {}, quizAttempts: [] };
    return practiceCache;
  }
}

function savePractice(data: StoredPracticeFile): void {
  ensureDataDir();
  assertInsideDataDir(PRACTICE_FILE_PATH);
  fs.writeFileSync(PRACTICE_FILE_PATH, JSON.stringify(data), 'utf8');
  practiceCache = data;
}

export function resetPracticeCache(): void {
  savePractice({ byModule: {}, quizAttempts: [] });
}

export function getCachedPractice(moduleNumber: number): CachedPracticeData {
  const store = loadPractice();
  return (
    store.byModule[String(moduleNumber)] ?? {
      quiz: null,
      flashcards: null,
      interview: null,
    }
  );
}

export function updateCachedPractice(
  moduleNumber: number,
  partial: Partial<CachedPracticeData>
): CachedPracticeData {
  const store = loadPractice();
  const key = String(moduleNumber);
  const existing = store.byModule[key] ?? {
    quiz: null,
    flashcards: null,
    interview: null,
  };
  const updated: CachedPracticeData = { ...existing, ...partial };
  store.byModule[key] = updated;
  savePractice(store);
  return updated;
}

export function saveQuizAttempt(attempt: QuizAttempt): void {
  const store = loadPractice();
  store.quizAttempts.unshift(attempt);
  store.quizAttempts = store.quizAttempts.slice(0, 50);
  savePractice(store);
}

export function getQuizAttempts(): QuizAttempt[] {
  return loadPractice().quizAttempts;
}

export function buildModuleSummaries(index: StoredRagIndex | null): ModuleSummary[] {
  return MODULE_DEFINITIONS.map((def) => {
    if (!index) {
      return {
        number: def.number,
        title: def.title,
        shortTitle: def.shortTitle,
        topicCount: 0,
        chunkCount: 0,
        pageNumbers: [],
        startPage: null,
        endPage: null,
      };
    }

    const modTopics = index.topics.filter((t) => t.moduleNumber === def.number);
    const modChunks = index.chunks.filter((c) => c.moduleNumber === def.number);
    const pagesSet = new Set<number>();
    for (const p of index.pages) {
      if (p.moduleNumber === def.number && p.rawText.trim().length > 0) {
        pagesSet.add(p.pageNumber);
      }
    }
    const pageNumbers = Array.from(pagesSet).sort((a, b) => a - b);

    return {
      number: def.number,
      title: def.title,
      shortTitle: def.shortTitle,
      topicCount: modTopics.length,
      chunkCount: modChunks.length,
      pageNumbers,
      startPage: pageNumbers.length > 0 ? pageNumbers[0] : null,
      endPage: pageNumbers.length > 0 ? pageNumbers[pageNumbers.length - 1] : null,
    };
  });
}

export function getDocumentStatus(): DocumentStatusResponse {
  const index = loadIndex();
  return {
    hasDocument: Boolean(index),
    document: index?.document ?? null,
    modules: buildModuleSummaries(index),
    totalTopics: index?.topics.length ?? 0,
    totalPages: index?.document.pageCount ?? 0,
    totalChunks: index?.chunks.length ?? 0,
    recentAttempts: getQuizAttempts().slice(0, 15),
  };
}

// --- Retrieval & Search ---

const STOP_WORDS = new Set([
  'the',
  'is',
  'at',
  'which',
  'on',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'for',
  'with',
  'what',
  'are',
  'how',
  'why',
  'when',
  'where',
  'who',
  'explain',
  'tell',
  'me',
  'about',
  'describe',
  'define',
  'give',
  'please',
  'does',
  'do',
  'can',
  'from',
  'this',
  'that',
  'it',
  'be',
  'as',
  'by',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function computeLexicalScore(queryTokens: string[], queryLower: string, chunk: PdfChunk): number {
  if (queryTokens.length === 0) return 0;
  const headingLower = chunk.heading.toLowerCase();
  const contentLower = chunk.content.toLowerCase();

  let matched = 0;
  let headingBonus = 0;
  for (const tok of queryTokens) {
    if (contentLower.includes(tok)) {
      matched += 1;
    }
    if (headingLower.includes(tok)) {
      headingBonus += 0.25;
    }
  }

  let phraseBonus = 0;
  if (queryLower.length >= 5 && contentLower.includes(queryLower)) {
    phraseBonus = 0.25;
  }

  return Math.min(1, matched / queryTokens.length + headingBonus * 0.35 + phraseBonus);
}

/**
 * Retrieve top relevant chunks from the stored PDF using hybrid vector cosine similarity
 * + lexical keyword scoring. Applies a strict relevance threshold to reject unrelated queries.
 */
export function retrieveRelevantChunks(
  question: string,
  queryEmbedding: number[] | null,
  topK = 6
): RetrievedExcerpt[] {
  const index = loadIndex();
  if (!index || index.chunks.length === 0) return [];

  const queryTokens = tokenize(question);
  const queryLower = question.trim().toLowerCase();

  const scored: RetrievedExcerpt[] = index.chunks.map((chunk) => {
    const semanticScore =
      queryEmbedding && chunk.embedding && chunk.embedding.length === queryEmbedding.length
        ? Math.max(0, cosineSimilarity(queryEmbedding, chunk.embedding))
        : 0;
    const lexicalScore = computeLexicalScore(queryTokens, queryLower, chunk);

    const hasEmbedding = Boolean(
      queryEmbedding && chunk.embedding && chunk.embedding.length === queryEmbedding.length
    );

    const score = hasEmbedding ? semanticScore * 0.72 + lexicalScore * 0.28 : lexicalScore;

    return {
      chunkId: chunk.id,
      pageNumber: chunk.pageNumber,
      moduleNumber: chunk.moduleNumber,
      heading: chunk.heading,
      content: chunk.content,
      score,
      semanticScore,
      lexicalScore,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  // Strict threshold so out-of-PDF questions (e.g. cooking recipes, sports, world capitals)
  // are rejected before calling Gemini!
  const filtered = scored.filter((item) => {
    const hasEmb = Boolean(queryEmbedding && item.semanticScore > 0);
    if (hasEmb) {
      return item.score >= 0.44 || (item.semanticScore >= 0.56 && item.lexicalScore >= 0) || item.lexicalScore >= 0.6;
    }
    return item.lexicalScore >= 0.45;
  });

  return filtered.slice(0, topK);
}

export function searchPdfNotes(rawQuery: string, limit = 30): SearchResult[] {
  const index = loadIndex();
  const query = rawQuery.trim().toLowerCase();
  if (!index || !query) return [];

  const terms = tokenize(rawQuery);
  const results: Array<{ result: SearchResult; rank: number }> = [];

  for (const chunk of index.chunks) {
    const headingLower = chunk.heading.toLowerCase();
    const contentLower = chunk.content.toLowerCase();
    let rank = 0;

    if (headingLower.includes(query)) rank += 10;
    if (contentLower.includes(query)) rank += 6;
    for (const term of terms) {
      if (headingLower.includes(term)) rank += 3;
      if (contentLower.includes(term)) rank += 1;
    }

    if (rank === 0) continue;

    // Extract centered snippet around first match
    const matchPos = Math.max(
      contentLower.indexOf(query),
      ...terms.map((t) => contentLower.indexOf(t))
    );
    const start = matchPos > 60 ? matchPos - 60 : 0;
    const end = Math.min(chunk.content.length, start + 220);
    const snippet =
      (start > 0 ? '…' : '') +
      chunk.content.slice(start, end).replace(/\s+/g, ' ').trim() +
      (end < chunk.content.length ? '…' : '');

    const mod = MODULE_DEFINITIONS.find((m) => m.number === chunk.moduleNumber);
    results.push({
      rank,
      result: {
        topicId: chunk.topicId,
        moduleNumber: chunk.moduleNumber,
        moduleTitle: mod?.title ?? `Module ${chunk.moduleNumber}`,
        heading: chunk.heading,
        pageNumber: chunk.pageNumber,
        snippet,
      },
    });
  }

  results.sort((a, b) => b.rank - a.rank);

  // Deduplicate by topicId + pageNumber
  const seen = new Set<string>();
  const finalResults: SearchResult[] = [];
  for (const item of results) {
    const key = `${item.result.topicId}:${item.result.pageNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    finalResults.push(item.result);
    if (finalResults.length >= limit) break;
  }

  return finalResults;
}
