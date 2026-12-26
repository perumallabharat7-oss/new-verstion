import { GoogleGenAI } from '@google/genai';
import {
  InterviewLevel,
  InterviewQuestion,
  MODULE_DEFINITIONS,
  NOT_FOUND_MESSAGE,
  RetrievedExcerpt,
  STRICT_SYSTEM_PROMPT,
  type Flashcard,
  type QuizQuestion,
} from '../src/shared/types.ts';

let cachedClient: GoogleGenAI | null = null;

function getAi(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Please verify the key in Settings > Secrets.'
    );
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedClient;
}

function getFriendlyGeminiError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes('PERMISSION_DENIED') || raw.includes('API_KEY_INVALID') || raw.includes('403')) {
    return new Error(
      'Gemini API access was denied. Please check your GEMINI_API_KEY in Settings > Secrets.'
    );
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return new Error(
      'Gemini API rate limit or quota reached. Please wait briefly and try again.'
    );
  }
  return new Error(`Gemini API error: ${raw}`);
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable = msg.includes('429') || msg.includes('503') || msg.includes('UNAVAILABLE');
      if (!retryable || attempt === maxRetries - 1) {
        throw getFriendlyGeminiError(err);
      }
      const delayMs = 600 * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw getFriendlyGeminiError(lastErr);
}

/**
 * Generate one vector embedding per text item using gemini-embedding-2 with controlled concurrency.
 */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const ai = getAi();
  const CONCURRENCY = 5;
  const allEmbeddings: number[][] = new Array(texts.length);

  for (let i = 0; i < texts.length; i += CONCURRENCY) {
    const slice = texts.slice(i, i + CONCURRENCY);
    await Promise.all(
      slice.map(async (rawText, offset) => {
        const text = rawText.slice(0, 6000);
        const response = await withRetry(() =>
          ai.models.embedContent({
            model: 'gemini-embedding-2',
            contents: text,
          })
        );
        const vector = response.embeddings?.[0]?.values;
        if (!vector || vector.length === 0) {
          throw new Error('Empty embedding vector returned by gemini-embedding-2.');
        }
        allEmbeddings[i + offset] = vector;
      })
    );
  }

  return allEmbeddings;
}

export async function embedQuery(query: string): Promise<number[]> {
  const vectors = await embedTexts([query]);
  return vectors[0];
}

/**
 * Generate a strictly PDF-grounded answer from retrieved excerpts.
 */
export async function generateStrictAnswer(
  question: string,
  excerpts: RetrievedExcerpt[]
): Promise<{ answer: string; foundInPdf: boolean; sourcePages: number[] }> {
  if (excerpts.length === 0) {
    return { answer: NOT_FOUND_MESSAGE, foundInPdf: false, sourcePages: [] };
  }

  const ai = getAi();
  const allowedPages = new Set(excerpts.map((e) => e.pageNumber));
  const formattedContext = excerpts
    .map(
      (excerpt, idx) =>
        `--- EXCERPT ${idx + 1} [Page ${excerpt.pageNumber}] (${excerpt.heading}) ---\n${excerpt.content}`
    )
    .join('\n\n');

  const userPrompt = `Retrieved PDF context from LLM_RAG_Complete_Student_Notes_Updated.pdf:

${formattedContext}

Student question: ${question}

Instructions:
- Answer ONLY using facts explicitly stated in the excerpts above.
- Cite page numbers inline as [Page X] using ONLY pages from this set: ${Array.from(allowedPages)
    .sort((a, b) => a - b)
    .join(', ')}.
- Organize the answer clearly with short paragraphs or bullet points when appropriate.
- If the excerpts above do not contain enough information to answer the question directly, respond with this exact text and nothing else:
${NOT_FOUND_MESSAGE}`;

  const interaction = await withRetry(() =>
    ai.interactions.create({
      model: 'gemini-helium',
      system_instruction: STRICT_SYSTEM_PROMPT,
      input: userPrompt,
      generation_config: { thinking_level: 'low' },
      store: false,
    })
  );

  const rawAnswer = (interaction.output_text ?? '').trim();
  if (!rawAnswer) {
    throw new Error('The AI assistant returned an empty response. Please try again.');
  }

  const normalized = rawAnswer.toLowerCase();
  const isNotFound =
    normalized.includes('not available in the uploaded llm & rag student notes pdf') ||
    normalized.includes('information is unavailable in the provided pdf') ||
    normalized.includes('not available in the provided pdf');

  if (isNotFound) {
    return {
      answer: NOT_FOUND_MESSAGE,
      foundInPdf: false,
      sourcePages: [],
    };
  }

  // Strictly extract ONLY page numbers that actually exist in the retrieved excerpts
  const citedPages = new Set<number>();
  const pageMatches = rawAnswer.matchAll(/\[?Pages?\s+(\d+)(?:\s*[-–]\s*(\d+))?\]?/gi);
  for (const match of pageMatches) {
    const start = Number.parseInt(match[1], 10);
    if (allowedPages.has(start)) citedPages.add(start);
    if (match[2]) {
      const end = Number.parseInt(match[2], 10);
      for (let p = start; p <= end && p - start <= 10; p++) {
        if (allowedPages.has(p)) citedPages.add(p);
      }
    }
  }

  const verifiedPages =
    citedPages.size > 0
      ? Array.from(citedPages).sort((a, b) => a - b)
      : Array.from(allowedPages).sort((a, b) => a - b);

  return {
    answer: rawAnswer,
    foundInPdf: true,
    sourcePages: verifiedPages,
  };
}

/**
 * Optionally refine page-to-module mapping using Gemini based solely on extracted headings & snippets.
 */
export async function refineModuleMapping(
  pages: Array<{ pageNumber: number; heading: string; preview: string; fallbackModule: number }>
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (pages.length === 0) return result;

  try {
    const ai = getAi();
    const moduleList = MODULE_DEFINITIONS.map((m) => `${m.number}. ${m.title}`).join('\n');
    const pageSummary = pages
      .map(
        (p) =>
          `Page ${p.pageNumber} | Heading: "${p.heading.slice(0, 120)}" | Text start: "${p.preview
            .replace(/\s+/g, ' ')
            .slice(0, 220)}"`
      )
      .join('\n');

    const interaction = await withRetry(
      () =>
        ai.interactions.create({
          model: 'gemini-helium',
          system_instruction:
            'You classify each PDF page into the single best matching module number (1 to 14) from the fixed list below. Output JSON only. Preserve sequential flow for continuation pages.',
          input: `Modules:\n${moduleList}\n\nPDF Pages:\n${pageSummary}\n\nAssign every pageNumber to its moduleNumber (1-14).`,
          generation_config: { thinking_level: 'low' },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                mappings: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      pageNumber: { type: 'integer' },
                      moduleNumber: { type: 'integer' },
                    },
                    required: ['pageNumber', 'moduleNumber'],
                  },
                },
              },
              required: ['mappings'],
            },
          },
          store: false,
        }),
      2
    );

    const parsed = JSON.parse(interaction.output_text ?? '{}') as {
      mappings?: Array<{ pageNumber: number; moduleNumber: number }>;
    };
    for (const item of parsed.mappings ?? []) {
      if (
        Number.isInteger(item.pageNumber) &&
        Number.isInteger(item.moduleNumber) &&
        item.moduleNumber >= 1 &&
        item.moduleNumber <= 14
      ) {
        result.set(item.pageNumber, item.moduleNumber);
      }
    }
  } catch {
    // Graceful fallback: caller retains deterministic keyword/heading mapping
  }

  return result;
}

function buildModuleContext(
  excerpts: Array<{ pageNumber: number; heading: string; content: string }>,
  maxChars = 28000
): { context: string; allowedPages: Set<number> } {
  const allowedPages = new Set<number>();
  const parts: string[] = [];
  let total = 0;

  for (const item of excerpts) {
    const entry = `[Page ${item.pageNumber}] ${item.heading}\n${item.content}`;
    if (total + entry.length > maxChars && parts.length > 0) break;
    parts.push(entry);
    allowedPages.add(item.pageNumber);
    total += entry.length;
  }

  return { context: parts.join('\n\n---\n\n'), allowedPages };
}

export async function generateModuleQuiz(
  moduleNumber: number,
  moduleTitle: string,
  excerpts: Array<{ pageNumber: number; heading: string; content: string }>,
  requestedCount = 5
): Promise<QuizQuestion[]> {
  const { context, allowedPages } = buildModuleContext(excerpts);
  if (allowedPages.size === 0) return [];
  const validPagesList = Array.from(allowedPages).sort((a, b) => a - b);
  const count = Math.min(Math.max(requestedCount, 3), 10);

  const ai = getAi();
  const interaction = await withRetry(() =>
    ai.interactions.create({
      model: 'gemini-helium',
      system_instruction: `You create strictly PDF-grounded multiple-choice quizzes. Use ONLY facts explicitly written in the provided PDF text for Module ${moduleNumber}: ${moduleTitle}. Never introduce external concepts, facts, or terminology not present in the excerpts. Every question MUST cite an exact sourcePage from this allowed set: ${validPagesList.join(', ')}. If the excerpts only support fewer than ${count} questions, return fewer questions rather than inventing facts.`,
      input: `PDF Content for Module ${moduleNumber} (${moduleTitle}):\n\n${context}\n\nGenerate up to ${count} distinct 4-option MCQs strictly grounded in the text above. Provide a concise PDF-grounded explanation and exact sourcePage for each question.`,
      generation_config: { thinking_level: 'low' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  question: { type: 'string' },
                  options: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                  correctIndex: { type: 'integer' },
                  explanation: { type: 'string' },
                  sourcePage: { type: 'integer' },
                },
                required: ['question', 'options', 'correctIndex', 'explanation', 'sourcePage'],
              },
            },
          },
          required: ['questions'],
        },
      },
      store: false,
    })
  );

  const parsed = JSON.parse(interaction.output_text ?? '{}') as {
    questions?: Array<{
      question: string;
      options: string[];
      correctIndex: number;
      explanation: string;
      sourcePage: number;
    }>;
  };

  const questions: QuizQuestion[] = [];
  for (const [idx, q] of (parsed.questions ?? []).entries()) {
    if (!q.question || !Array.isArray(q.options) || q.options.length !== 4) continue;
    if (!allowedPages.has(q.sourcePage)) continue; // strictly block fabricated page citations
    const correctIndex =
      Number.isInteger(q.correctIndex) && q.correctIndex >= 0 && q.correctIndex <= 3
        ? q.correctIndex
        : 0;
    questions.push({
      id: `m${moduleNumber}-q${idx + 1}-${Date.now()}`,
      question: q.question.trim(),
      options: [q.options[0], q.options[1], q.options[2], q.options[3]],
      correctIndex,
      explanation: (q.explanation ?? '').trim(),
      sourcePage: q.sourcePage,
    });
  }

  return questions;
}

export async function generateModuleFlashcards(
  moduleNumber: number,
  moduleTitle: string,
  excerpts: Array<{ pageNumber: number; heading: string; content: string }>,
  requestedCount = 8
): Promise<Flashcard[]> {
  const { context, allowedPages } = buildModuleContext(excerpts);
  if (allowedPages.size === 0) return [];
  const validPagesList = Array.from(allowedPages).sort((a, b) => a - b);
  const count = Math.min(Math.max(requestedCount, 4), 12);

  const ai = getAi();
  const interaction = await withRetry(() =>
    ai.interactions.create({
      model: 'gemini-helium',
      system_instruction: `You create concise study flashcards strictly from the provided PDF excerpts for Module ${moduleNumber}: ${moduleTitle}. Never add outside knowledge. Every flashcard MUST reference an exact sourcePage from: ${validPagesList.join(', ')}.`,
      input: `PDF Content:\n\n${context}\n\nGenerate up to ${count} flashcards covering key terms, definitions, formulas, and comparisons directly present in the PDF text.`,
      generation_config: { thinking_level: 'low' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            cards: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  front: { type: 'string' },
                  back: { type: 'string' },
                  sourcePage: { type: 'integer' },
                },
                required: ['front', 'back', 'sourcePage'],
              },
            },
          },
          required: ['cards'],
        },
      },
      store: false,
    })
  );

  const parsed = JSON.parse(interaction.output_text ?? '{}') as {
    cards?: Array<{ front: string; back: string; sourcePage: number }>;
  };

  return (parsed.cards ?? [])
    .filter((c) => c.front?.trim() && c.back?.trim() && allowedPages.has(c.sourcePage))
    .map((c, idx) => ({
      id: `m${moduleNumber}-fc${idx + 1}`,
      front: c.front.trim(),
      back: c.back.trim(),
      sourcePage: c.sourcePage,
    }));
}

const VALID_LEVELS: InterviewLevel[] = [
  'Basic',
  'Intermediate',
  'Advanced',
  'Technical',
  'Practical',
];

export async function generateModuleInterview(
  moduleNumber: number,
  moduleTitle: string,
  excerpts: Array<{ pageNumber: number; heading: string; content: string }>
): Promise<InterviewQuestion[]> {
  const { context, allowedPages } = buildModuleContext(excerpts);
  if (allowedPages.size === 0) return [];
  const validPagesList = Array.from(allowedPages).sort((a, b) => a - b);

  const ai = getAi();
  const interaction = await withRetry(() =>
    ai.interactions.create({
      model: 'gemini-helium',
      system_instruction: `You create interview preparation questions and answers strictly grounded in the provided PDF excerpts for Module ${moduleNumber}: ${moduleTitle}.
Allowed levels: Basic, Intermediate, Advanced, Technical, Practical.
CRITICAL: Only generate a question if the answer is completely supported by the PDF excerpts. If the PDF lacks sufficient information for any level, omit that level completely rather than inventing content.
Every item MUST cite an exact sourcePage from: ${validPagesList.join(', ')}.`,
      input: `PDF Content:\n\n${context}\n\nGenerate up to 2 interview questions per supported level (Basic, Intermediate, Advanced, Technical, Practical) strictly from the PDF text above.`,
      generation_config: { thinking_level: 'low' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  level: { type: 'string' },
                  question: { type: 'string' },
                  answer: { type: 'string' },
                  sourcePage: { type: 'integer' },
                },
                required: ['level', 'question', 'answer', 'sourcePage'],
              },
            },
          },
          required: ['questions'],
        },
      },
      store: false,
    })
  );

  const parsed = JSON.parse(interaction.output_text ?? '{}') as {
    questions?: Array<{ level: string; question: string; answer: string; sourcePage: number }>;
  };

  return (parsed.questions ?? [])
    .filter((q) => {
      if (!q.question?.trim() || !q.answer?.trim()) return false;
      if (!allowedPages.has(q.sourcePage)) return false;
      return VALID_LEVELS.includes(q.level as InterviewLevel);
    })
    .map((q, idx) => ({
      id: `m${moduleNumber}-iq${idx + 1}`,
      level: q.level as InterviewLevel,
      question: q.question.trim(),
      answer: q.answer.trim(),
      sourcePage: q.sourcePage,
    }));
}
