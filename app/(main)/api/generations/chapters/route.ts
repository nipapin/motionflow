import { limitAiGeneration } from "@/lib/ai-generation-rate-limit";
import { aiAccountForUser } from "@/lib/ai-usage-shared";
import { trackedReplicateFetch } from "@/lib/replicate-usage-fetch";
import { getReplicateApiToken } from "@/lib/replicate-auth";
import { NextRequest, NextResponse } from "next/server";
import { withGenerationActivity } from "@/lib/user-activity";
import { withOdinAiOperation } from "@/lib/odin-ai-operations";
import { odinAiOperationContext } from "@/lib/odin-ai-context";
import Replicate from "replicate";
import { LANGUAGE_NAMES } from "@/lib/generation-languages";
import {
  bearerFromRequest,
  requireCaptionsAuth,
} from "@/lib/auth/resolve-captions-user";
import { GENERATION_LIMIT_REACHED_CODE } from "@/lib/ai-generation-gate";
import {
  consumeGenerationForResolvedUser,
  generationsStatusForResolvedUser,
  billableAccountRequiredResponse,
  isMeteredCaptionsUser,
} from "@/lib/cep-generations";
import {
  durationGenerationsCost,
  durationFromTimestampChunks,
  parseDurationSeconds,
  resolveMeterDuration,
} from "@/lib/generation-cost";
import { claimCaptionsChaptersReceipt } from "@/lib/captions-chapters-receipt";
import {
  VIRAL_CANDIDATE_COUNT,
  parseViralEditedTitles,
  parseViralTitleCandidates,
  viralTitleEditorInput,
  viralTitleEditorSystemPrompt,
  viralTitleGenerationBrief,
} from "@/lib/viral-titles";

export const runtime = "nodejs";
export const maxDuration = 120;

/** @see https://replicate.com/google/gemini-3-pro */
const CHAPTERS_MODEL = "google/gemini-3-pro" as const;

const MAX_CHUNKS = 500;
/** Cap on transcript size fed to the model (cost / abuse bound after auth). */
const MAX_TRANSCRIPT_CHARS = 40_000;
const TITLE_COUNT = 3;
const TITLE_JSON_OUTPUT_TOKENS = 8192;
const MIN_TAGS = 8;
const MAX_TAGS = 15;

/** Packaging style. Omitted requests use viral. */
type ChapterStyle = "balanced" | "viral" | "professional" | "search";
const CHAPTER_STYLES: ChapterStyle[] = ["balanced", "viral", "professional", "search"];

function titleJsonInput(
    input: { prompt: string; system_instruction: string },
    retry: boolean,
) {
    // Replicate's Gemini 3 Pro schema exposes thinking_level but no JSON mode.
    const instructions = [
        input.system_instruction,
        "Return a single complete JSON object. Start with { and finish with }.",
        "Use double quotes for keys and strings, escape quotes inside strings, and omit surrounding prose and code fences.",
    ];
    if (retry) {
        instructions.push("The previous response failed JSON validation. Regenerate the full result from the supplied data and include every required field before closing the JSON object.");
    }
    return {
        ...input,
        system_instruction: instructions.join("\n\n"),
        max_output_tokens: TITLE_JSON_OUTPUT_TOKENS,
        thinking_level: "low",
    };
}

const TRANSCRIPT_ANALYSIS = [
    "Before generating metadata, internally identify these from the transcript only.",
    "Do not include this analysis in the JSON:",
    "- Main topic",
    "- Main viewer benefit",
    "- Strongest hook",
    "- Most surprising or interesting detail",
    "- Primary search keyword",
    "- Target audience",
    "",
    "Then apply the style below using those findings.",
    "Do not skip the analysis and decorate a generic title.",
].join("\n");

type StyleBrief = {
    intro: string;
    titles: string;
    description: string;
    tags: string;
};

const STYLE_BRIEFS: Record<ChapterStyle, StyleBrief> = {
    balanced: {
        intro: [
            "STYLE: BALANCED",
            "Analyze the transcript and identify the video's main topic, strongest value proposition, and most interesting takeaway.",
            "Generate YouTube metadata in a balanced, natural style.",
        ].join("\n"),
        titles: [
            "TITLE RULES:",
            `- Create ${TITLE_COUNT} distinctly different title options.`,
            "- Titles should be clear, engaging, and easy to understand.",
            "- Communicate the main topic or benefit of the video.",
            "- Use natural YouTube-style language without excessive clickbait.",
            "- Prefer concise titles, usually under 70 characters when possible.",
            "- You may use strong wording, but do not exaggerate or make claims unsupported by the transcript.",
            "- Avoid unnecessary ALL CAPS.",
            "- Avoid generic phrases when a more specific angle from the transcript is available.",
            "- Each title should use a different angle or structure.",
            "",
            "The 3 titles must use different approaches:",
            "1. Clear topic and main benefit",
            "2. Outcome, workflow, or how the viewer uses it",
            "3. A specific feature, number, or takeaway from the transcript",
            "Do not simply paraphrase the same title three times.",
        ].join("\n"),
        description: [
            "DESCRIPTION:",
            "- Clearly summarize what the viewer will learn or see.",
            "- Mention the most important topics naturally.",
            "- Keep the tone engaging but informative.",
            "- Do not invent information that is not present in the transcript.",
            "- 2-4 sentences, no hashtags, no timestamps, no markdown. Max ~700 characters.",
        ].join("\n"),
        tags: [
            "HASHTAGS:",
            "- Generate relevant hashtags based on the main topic, software, product, niche, and content discussed.",
            "- Prefer specific and useful hashtags over generic ones.",
            `Return them as "tags": ${MIN_TAGS}-${MAX_TAGS} search tags, no "#" prefix, no duplicates.`,
        ].join("\n"),
    },
    viral: {
        intro: [
            "STYLE: VIRAL",
            "Analyze the transcript and identify the most surprising, impressive, useful, controversial, or transformative part of the video.",
            "Generate highly clickable YouTube metadata while remaining truthful to the transcript.",
        ].join("\n"),
        // Bundled research rules and references are added only when titles are requested.
        titles: "",
        description: [
            "DESCRIPTION:",
            "- Start with a strong hook based on the most interesting part of the video.",
            "- Explain why the viewer should care before giving details.",
            "- Use energetic language while staying accurate.",
            "- Highlight the strongest features, discoveries, or results from the transcript.",
            "- 2-4 sentences, no hashtags, no timestamps, no markdown. Max ~700 characters.",
        ].join("\n"),
        tags: [
            "HASHTAGS:",
            "- Combine highly relevant niche hashtags with broader discovery hashtags.",
            "- Prioritize topics that are central to the video.",
            `Return them as "tags": ${MIN_TAGS}-${MAX_TAGS} search tags, no "#" prefix, no duplicates.`,
        ].join("\n"),
    },
    professional: {
        intro: [
            "STYLE: PROFESSIONAL",
            "Analyze the transcript and determine the exact subject, purpose, and key value of the video.",
            "Generate professional and authoritative YouTube metadata.",
        ].join("\n"),
        titles: [
            "TITLE RULES:",
            `- Create ${TITLE_COUNT} distinct title options.`,
            "- Prioritize clarity, credibility, and accuracy.",
            "- Clearly state what the video is about.",
            "- Use professional, polished language.",
            "- Include important product, software, company, or technical names when relevant.",
            "- Avoid clickbait, exaggerated claims, sensational wording, emojis, and unnecessary ALL CAPS.",
            "- Focus on the actual subject, functionality, workflow, tutorial, analysis, or result.",
            "- Titles should feel suitable for educational channels, companies, professionals, and technical creators.",
            "- Keep titles concise while preserving useful context.",
            "",
            "The 3 titles must use different approaches:",
            "1. Subject introduction, with the product, software, or topic named",
            "2. Overview of what the video covers",
            "3. Workflow, tutorial focus, or concrete result",
            "Do not simply paraphrase the same title three times.",
        ].join("\n"),
        description: [
            "DESCRIPTION:",
            "- Provide a structured and informative summary.",
            "- Clearly explain what the video covers.",
            "- Mention important features, concepts, products, and workflows discussed in the transcript.",
            "- Use professional and concise language.",
            "- Avoid promotional exaggeration.",
            "- 2-4 sentences, no hashtags, no timestamps, no markdown. Max ~700 characters.",
        ].join("\n"),
        tags: [
            "HASHTAGS:",
            "- Use precise industry, software, product, and topic-specific hashtags.",
            "- Avoid vague or overly broad hashtags unless highly relevant.",
            `Return them as "tags": ${MIN_TAGS}-${MAX_TAGS} search tags, no "#" prefix, no duplicates.`,
        ].join("\n"),
    },
    search: {
        intro: [
            "STYLE: SEARCH / SEO",
            "Analyze the transcript and determine what a user would most likely search for in order to find this video.",
            "Identify:",
            "1. The primary search topic.",
            "2. Important software, products, tools, or entities.",
            "3. The main problem being solved or result being demonstrated.",
            "4. Relevant secondary keywords.",
            "Generate search-optimized YouTube metadata.",
        ].join("\n"),
        titles: [
            "TITLE RULES:",
            `- Create ${TITLE_COUNT} distinct SEO-focused title options.`,
            "- Put the primary search topic or keyword near the beginning of the title whenever natural.",
            "- Clearly communicate the video's subject and search intent.",
            "- Include important software/product names when relevant.",
            "- Prefer phrases users would realistically type into YouTube search.",
            "- Combine the main keyword with a useful benefit, tutorial topic, comparison, feature, or result.",
            "- Avoid vague curiosity-based titles.",
            "- Avoid keyword stuffing.",
            "- Titles must sound natural to humans, not like lists of keywords.",
            "- Keep the topic immediately understandable.",
            "",
            "The 3 titles must use different approaches:",
            "1. Primary keyword first, plus what the video is",
            "2. Primary keyword plus a benefit, tutorial, comparison, or feature",
            "3. Primary keyword plus the product or software name and content category",
            "Do not simply paraphrase the same title three times.",
            "Do not write three titles that only reorder the same keywords.",
        ].join("\n"),
        description: [
            "DESCRIPTION:",
            "- Naturally include the main keyword and related terms in the first sentences.",
            "- Clearly explain the content of the video.",
            "- Include relevant secondary topics mentioned in the transcript.",
            "- Never repeat keywords unnaturally or stuff search terms.",
            "- 2-4 sentences, no hashtags, no timestamps, no markdown. Max ~700 characters.",
        ].join("\n"),
        tags: [
            "HASHTAGS:",
            "- Prioritize highly relevant searchable keywords.",
            "- Include product/software names and the main content category.",
            `Return them as "tags": ${MIN_TAGS}-${MAX_TAGS} search tags, no "#" prefix, no duplicates.`,
        ].join("\n"),
    },
};

function isChapterStyle(value: unknown): value is ChapterStyle {
    return typeof value === "string" && (CHAPTER_STYLES as string[]).includes(value);
}

const GENERIC_ERROR =
    "We couldn't generate chapters for this transcript right now. Please try again in a moment.";

type InputChunk = { text: string; timestamp: [number, number] };
type Section = { topic: string; time: number };
type ChapterRange = { min: number; max: number };

function isChapterRange(value: unknown): value is ChapterRange {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const { min, max } = value as Partial<ChapterRange>;
    return typeof min === "number" && Number.isInteger(min) &&
        typeof max === "number" && Number.isInteger(max) &&
        min >= 1 && min <= max && max <= 20;
}

function chapterCountRule(range: ChapterRange): string {
    return range.min === range.max
        ? `Return exactly ${range.min} entries in "sections".`
        : `Return at least ${range.min} and at most ${range.max} entries in "sections".`;
}

/** Что генерировать за этот вызов — "all" на первой генерации, остальное на точечный Regenerate. */
type Target = "all" | "titles" | "chapters" | "description" | "tags";
const TARGETS: Target[] = ["all", "titles", "chapters", "description", "tags"];

type ChaptersResponse = {
    titles?: string[];
    sections?: Section[];
    description?: string;
    tags?: string[];
};

function isTarget(value: unknown): value is Target {
    return typeof value === "string" && (TARGETS as string[]).includes(value);
}

function mapReplicateError(error: unknown): { status: number; message: string } {
    const raw = error instanceof Error ? error.message : String(error ?? "");
    const statusMatch = raw.match(/status\s+(\d{3})/i);
    const responseStatus = (error as { response?: { status?: number } } | undefined)?.response?.status;
    const status = responseStatus ?? (statusMatch ? Number(statusMatch[1]) : 500);

    if (status === 401 || status === 403 || status === 410) {
        return {
            status: 503,
            message: "The chapters service is temporarily unavailable. Please try again later.",
        };
    }

    if (status === 402 || /insufficient credit/i.test(raw)) {
        return {
            status: 503,
            message:
                "The chapters service is temporarily unavailable. Please try again later or contact support.",
        };
    }

    if (status === 429 || /rate.?limit/i.test(raw)) {
        return {
            status: 429,
            message: "Too many requests right now. Please wait a moment and try again.",
        };
    }

    if (status === 422 || /unprocessable|validation failed|invalid_fields/i.test(raw)) {
        return {
            status: 503,
            message: "The chapters service rejected the request. Please try again shortly.",
        };
    }

    if (status >= 500 && status < 600) {
        return {
            status: 503,
            message: "The chapters service is having issues right now. Please try again shortly.",
        };
    }

    return { status: 500, message: GENERIC_ERROR };
}

function isInputChunk(value: unknown): value is InputChunk {
    if (!value || typeof value !== "object") return false;
    const c = value as Record<string, unknown>;
    return (
        typeof c.text === "string" &&
        c.text.trim().length > 0 &&
        Array.isArray(c.timestamp) &&
        c.timestamp.length === 2 &&
        typeof c.timestamp[0] === "number" &&
        typeof c.timestamp[1] === "number"
    );
}

// system prompt собираем по запрошенным полям — точечный Regenerate не должен
// тратить токены/контекст модели на части, которые всё равно отбросим
function systemPromptFor(target: Target, languageName?: string, style: ChapterStyle = "viral", range?: ChapterRange): string {
    const wantTitles = target === "all" || target === "titles";
    const wantChapters = target === "all" || target === "chapters";
    const wantDescription = target === "all" || target === "description";
    const wantTags = target === "all" || target === "tags";
    const wantPackaging = wantTitles || wantDescription || wantTags;
    const viralTitles = wantTitles && style === "viral";
    const brief = STYLE_BRIEFS[style];

    const shapeParts: string[] = [];
    if (wantChapters) shapeParts.push('"sections": [{"topic": string, "start_index": number}, ...]');
    if (wantDescription) shapeParts.push('"description": string');
    if (wantTags) shapeParts.push('"tags": string[]');

    const titleCount = viralTitles ? VIRAL_CANDIDATE_COUNT : TITLE_COUNT;
    const outputShape = wantTitles
        ? `JSON syntax example (replace every placeholder with real content): ${JSON.stringify({
            titles: Array.from({ length: titleCount }, (_, index) => `Title ${index + 1}`),
            ...(target === "all" ? {
                sections: [{ topic: "Topic", start_index: 0 }],
                description: "Description",
                tags: Array.from({ length: MIN_TAGS }, (_, index) => `Tag ${index + 1}`),
            } : {}),
        })}`
        : `Shape: {${shapeParts.join(", ")}}.`;
    const lines = [
        "You analyze video transcripts to produce YouTube metadata.",
        "Respond with ONLY a single JSON object, no prose, no markdown code fences.",
        outputShape,
        "Do not include the internal analysis, drafts, or explanations in the JSON.",
        "",
    ];

    // язык вывода — независимо от языка транскрипта; относится ко ВСЕМ
    // запрошенным полям разом, чтобы title/description/tags/главы не разъезжались
    if (languageName) {
        lines.push(
            `Write every requested field of your response in ${languageName}, regardless of what`,
            "language the transcript below is written in. Keep this consistent across all fields.",
            "",
        );
    }

    if (wantPackaging) {
        lines.push(TRANSCRIPT_ANALYSIS, "");
        if (viralTitles) {
            lines.push(
                "Use the transcript for the underlying subject and capabilities. Viral titles may use the bold marketing exaggeration specified below.",
                "Descriptions, tags and chapter topics must remain accurate to the transcript; title exaggeration does not apply to those fields.",
                "STYLE: VIRAL — generate compelling title candidates for a separate creative editor.",
                "",
            );
        } else {
            lines.push(
                "The transcript is the only source of facts. Never invent numbers, results, names, or claims.",
                "", brief.intro, "",
            );
        }
    }

    if (wantTitles) {
        lines.push(
            `"titles": exactly ${titleCount} YouTube title strings.`,
            viralTitles ? viralTitleGenerationBrief() : brief.titles,
            "",
        );
    }

    if (wantChapters) {
        lines.push(
            '"sections": split the transcript into topical chapters for chapter markers.',
            '"topic" is a short section title, 2-6 words, no trailing punctuation.',
            '"start_index" is the index (from the numbered transcript) of the first sentence of that section.',
            "The first item must have start_index 0. Indices must strictly increase and stay within range.",
            range ? chapterCountRule(range) : "Use as many sections as the content naturally calls for — usually 2 to 10 for a typical video.",
            range ? "Cover the full transcript. Group related topics together or split them into meaningful subtopics to meet the count."
                : "Never create a section for every sentence; group by subject, not by sentence.",
            "",
        );
    }

    if (wantDescription) {
        lines.push('"description": a YouTube video description.', brief.description, "");
    }

    if (wantTags) {
        lines.push(brief.tags);
    }

    return lines.join("\n").trimEnd();
}

function buildPrompt(chunks: InputChunk[]): string {
    const numbered = chunks.map((c, i) => `${i}: ${c.text.trim()}`).join("\n");
    return `Transcript (one sentence per line, "index: sentence"):\n\n${numbered}`;
}

// модель иногда оборачивает ответ в ```json ... ``` несмотря на system prompt — снимаем обёртку
function extractJsonObject(text: string): unknown {
    const fenced = text.match(/```(?:json)?([\s\S]*?)```/i);
    const raw = (fenced ? fenced[1] : text).trim();
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end === -1 || end < start) {
        throw new Error("Model did not return a JSON object");
    }
    return JSON.parse(raw.slice(start, end + 1));
}

function toTitles(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const titles: string[] = [];
    for (const item of raw) {
        let text = "";
        if (typeof item === "string") {
            text = item.trim();
        } else if (item && typeof item === "object") {
            // Claude sometimes returns [{title: "..."}] instead of string[]
            const row = item as Record<string, unknown>;
            if (typeof row.title === "string") text = row.title.trim();
            else if (typeof row.text === "string") text = row.text.trim();
            else if (typeof row.name === "string") text = row.name.trim();
        }
        if (text) titles.push(text);
        if (titles.length >= TITLE_COUNT) break;
    }
    return titles;
}

// index -> реальный таймкод из транскрипта; не доверяем модели точные секунды напрямую
function toSections(raw: unknown, chunks: InputChunk[]): Section[] {
    if (!Array.isArray(raw)) throw new Error("Model output has no sections array");

    const seen = new Set<number>();
    const sections: Section[] = [];

    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const topic = (item as Record<string, unknown>).topic;
        const startIndex = (item as Record<string, unknown>).start_index;
        if (typeof topic !== "string" || !topic.trim()) continue;
        if (typeof startIndex !== "number" || !Number.isInteger(startIndex)) continue;
        if (startIndex < 0 || startIndex >= chunks.length) continue;
        if (seen.has(startIndex)) continue;
        seen.add(startIndex);
        sections.push({ topic: topic.trim(), time: chunks[startIndex].timestamp[0] });
    }

    sections.sort((a, b) => a.time - b.time);
    return sections;
}

function toDescription(raw: unknown): string {
    return typeof raw === "string" ? raw.trim() : "";
}

function toTags(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const item of raw) {
        if (typeof item !== "string") continue;
        const tag = item.trim().replace(/^#/, "");
        if (!tag) continue;
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        tags.push(tag);
        if (tags.length >= MAX_TAGS) break;
    }
    return tags;
}

export async function POST(req: NextRequest) {
    try {
        const access = await requireCaptionsAuth({ bearer: bearerFromRequest(req) });
        if (!access.ok) return access.response;
        const rateLimited = await limitAiGeneration(access.user.id);
        if (rateLimited) return rateLimited;

        const body = await req.json().catch(() => null);
        const user = access.user;
        return await withOdinAiOperation(req, user, "chapters", body, () => withGenerationActivity(user, "chapters", async () => {
          if (!isMeteredCaptionsUser(user)) return billableAccountRequiredResponse();

          const replicateApiToken = getReplicateApiToken(user);
          if (!replicateApiToken) {
              console.error("[chapters generation] Replicate API token is not configured for this client");
              return NextResponse.json(
                  { error: "Chapters generation isn't available right now. Please try again later." },
                  { status: 503 },
              );
          }

          const rawChunks =
              body && Array.isArray((body as { chunks?: unknown }).chunks)
                  ? (body as { chunks: unknown[] }).chunks
                  : null;

          if (!rawChunks) {
              return NextResponse.json(
                  { error: 'Expected a JSON body with a "chunks" array.' },
                  { status: 400 },
              );
          }

          const rawTarget = (body as { target?: unknown } | null)?.target;
          if (rawTarget !== undefined && !isTarget(rawTarget)) {
              return NextResponse.json(
                  { error: `Invalid "target". Expected one of: ${TARGETS.join(", ")}.` },
                  { status: 400 },
              );
          }
          const target: Target = isTarget(rawTarget) ? rawTarget : "all";
          const wantChapters = target === "all" || target === "chapters";
          const requestedRange = wantChapters ? (body as { chapterRange?: unknown }).chapterRange : undefined;
          if (requestedRange !== undefined && !isChapterRange(requestedRange)) {
              return NextResponse.json(
                  { error: "chapterRange requires integer bounds with 1 <= min <= max <= 20." },
                  { status: 400 },
              );
          }

          const rawLanguage = (body as { language?: unknown } | null)?.language;
          if (rawLanguage !== undefined && (typeof rawLanguage !== "string" || !LANGUAGE_NAMES[rawLanguage])) {
              return NextResponse.json(
                  { error: `Invalid "language". Expected one of: ${Object.keys(LANGUAGE_NAMES).join(", ")}.` },
                  { status: 400 },
              );
          }
          const languageName = typeof rawLanguage === "string" ? LANGUAGE_NAMES[rawLanguage] : undefined;

          const rawStyle = (body as { style?: unknown } | null)?.style;
          if (rawStyle !== undefined && !isChapterStyle(rawStyle)) {
              return NextResponse.json(
                  { error: `Invalid "style". Expected one of: ${CHAPTER_STYLES.join(", ")}.` },
                  { status: 400 },
              );
          }
          const style: ChapterStyle = isChapterStyle(rawStyle) ? rawStyle : "viral";

          const chunks = rawChunks.filter(isInputChunk);
          if (!chunks.length) {
              return NextResponse.json(
                  { error: "No valid transcript chunks were provided." },
                  { status: 400 },
              );
          }
          if (chunks.length > MAX_CHUNKS) {
              return NextResponse.json(
                  { error: `Transcript is too long for chapter generation (max ${MAX_CHUNKS} sentences).` },
                  { status: 400 },
              );
          }

          // Each chapter needs a distinct transcript start. Short clips may have fewer than the requested minimum.
          const available = new Set(chunks.map(chunk => chunk.timestamp[0])).size;
          const chapterRange = requestedRange && {
              min: Math.min(requestedRange.min, available),
              max: Math.min(requestedRange.max, available),
          };
          const prompt = buildPrompt(chunks);
          if (prompt.length > MAX_TRANSCRIPT_CHARS) {
              return NextResponse.json(
                  { error: "Transcript is too long for chapter generation." },
                  { status: 400 },
              );
          }

          // Captions+Chapters one-shot: free only with a signed server receipt
          // from /api/generations/captions (client flag is ignored).
          // Standalone "all" → ceil(min/5). Section regenerate → 1.
          const receiptToken = (body as { chaptersReceipt?: unknown } | null)
              ?.chaptersReceipt;
          const receipt = target === "all"
              ? await claimCaptionsChaptersReceipt(receiptToken, user.id, odinAiOperationContext.getStore()?.operationId)
              : null;
          const receiptOk = receipt?.ok === true;
          const usage = receipt?.ok ? receipt.payload : undefined;
          const account = aiAccountForUser(user);
          const legacyRun = account === "spunkram" && usage?.usageAccount === undefined &&
              usage?.usageRunId?.startsWith("captions-chapters-");
          const usageRunId = usage?.usageAccount === account || legacyRun ? usage?.usageRunId : undefined;
          const replicate = new Replicate({ auth: replicateApiToken, fetch: trackedReplicateFetch(user, "chapters", usageRunId) });
          const clientDuration = parseDurationSeconds(
              (body as { durationSeconds?: unknown } | null)?.durationSeconds,
          );
          const chunkDuration = durationFromTimestampChunks(chunks);
          const meterSeconds = resolveMeterDuration({
              clientSeconds: clientDuration,
              fromTimestamps: chunkDuration,
          });

          let cost: number;
          if (receiptOk && target === "all") {
              cost = 0;
          } else if (target === "all") {
              cost = durationGenerationsCost(meterSeconds);
          } else {
              cost = 1;
          }

          const preStatus = await generationsStatusForResolvedUser(user);
          if (cost > 0 && preStatus.total_generations_left < cost) {
              return NextResponse.json(
                  {
                      code: GENERATION_LIMIT_REACHED_CODE,
                      error: "GENERATION_LIMIT_REACHED",
                      ...preStatus,
                      cost,
                  },
                  { status: 402 },
              );
          }

          const wantTitles = target === "all" || target === "titles";
          const wantDescription = target === "all" || target === "description";
          const wantTags = target === "all" || target === "tags";
          const useViralEditor = style === "viral" && wantTitles;
          const draftInput = {
              prompt,
              system_instruction: systemPromptFor(target, languageName, style, chapterRange),
          };

          const runOnce = async (retry: boolean): Promise<ChaptersResponse> => {
              let output: unknown;
              const input = retry && chapterRange ? {
                  ...draftInput,
                  system_instruction: draftInput.system_instruction +
                      "\nCheck the number of distinct valid start indices before returning JSON. " + chapterCountRule(chapterRange),
              } : draftInput;
              try {
                  output = await replicate.run(CHAPTERS_MODEL, {
                      signal: req.signal,
                      input: wantTitles
                          ? titleJsonInput(input, retry)
                          : { ...input, max_output_tokens: wantChapters ? 3072 : 1024 },
                  });
              } catch (err) {
                  console.error("[chapters generation] replicate error:", err);
                  const mapped = mapReplicateError(err);
                  const e = new Error(mapped.message) as Error & {
                      status?: number;
                      code?: string;
                  };
                  e.status = mapped.status;
                  e.code = "CHAPTERS_REPLICATE_FAILED";
                  throw e;
              }

              const text = Array.isArray(output) ? output.join("") : String(output ?? "");
              try {
                  const parsed = extractJsonObject(text) as Record<string, unknown>;
                  const result: ChaptersResponse = {};
                  if (wantTitles) {
                      result.titles = useViralEditor
                          ? parseViralTitleCandidates(parsed.titles)
                          : toTitles(parsed.titles);
                      if (!result.titles.length) {
                          throw new Error("empty titles output");
                      }
                  }
                  if (wantChapters) {
                      const sections = toSections(parsed.sections, chunks);
                      if (!sections.length) throw new Error("empty sections output");
                      if (chapterRange && (sections.length < chapterRange.min || sections.length > chapterRange.max ||
                          new Set(sections.map(section => section.time)).size !== sections.length)) {
                          throw new Error("Chapter count outside the requested range or repeated timestamps");
                      }
                      result.sections = sections;
                  }
                  if (wantDescription) result.description = toDescription(parsed.description);
                  if (wantTags) result.tags = toTags(parsed.tags);
                  return result;
              } catch (parseErr) {
                  console.error(
                      "[chapters generation] failed to parse model output:",
                      parseErr,
                      text.slice(0, 2000),
                  );
                  const e = new Error(
                      parseErr instanceof Error ? parseErr.message : "parse failed",
                  ) as Error & { status?: number; code?: string };
                  e.status = 502;
                  e.code = "CHAPTERS_PARSE_FAILED";
                  throw e;
              }
          };

          // Retry once if the model's response fails validation.
          let result: ChaptersResponse | null = null;
          let lastErr: (Error & { status?: number; code?: string }) | null = null;
          for (let attempt = 0; attempt < 2; attempt++) {
              try {
                  result = await runOnce(attempt > 0);
                  break;
              } catch (err) {
                  lastErr = err as Error & { status?: number; code?: string };
                  if (lastErr.code === "CHAPTERS_REPLICATE_FAILED" || req.signal.aborted) break;
                  console.warn(
                      `[chapters generation] attempt ${attempt + 1} failed:`,
                      lastErr.message,
                  );
              }
          }

          if (!result) {
              const status = lastErr?.status ?? 502;
              const message =
                  lastErr?.code === "CHAPTERS_REPLICATE_FAILED"
                      ? lastErr.message
                      : GENERIC_ERROR;
              return NextResponse.json(
                  {
                      error: message,
                      code: lastErr?.code ?? "CHAPTERS_FAILED",
                  },
                  { status },
              );
          }

          // Reuse the validated draft when the editor needs another attempt.
          if (useViralEditor) {
              const candidates = result.titles!;
              const editorSystemPrompt = viralTitleEditorSystemPrompt(languageName);
              const editorInput = {
                  prompt: viralTitleEditorInput(
                      chunks.map((chunk) => chunk.text.trim()).join("\n"),
                      candidates,
                      languageName,
                  ),
                  system_instruction: editorSystemPrompt + "\n\n" +
                      'Check every final title against its source before returning JSON. An action of "keep" requires a verbatim copy, including capitalization and punctuation. Mark any changed source title as "rewrite".',
              };
              const editorAttempts = 2;
              for (let attempt = 0; attempt < editorAttempts; attempt++) {
                  let editorOutput: unknown;
                  try {
                      editorOutput = await replicate.run(CHAPTERS_MODEL, {
                          signal: req.signal,
                          input: titleJsonInput(editorInput, attempt > 0),
                      });
                  } catch (err) {
                      console.error("[chapters generation] Viral editor provider error:", err);
                      const mapped = mapReplicateError(err);
                      return NextResponse.json(
                          { error: mapped.message, code: "CHAPTERS_EDITOR_FAILED" },
                          { status: mapped.status },
                      );
                  }
                  try {
                      const editorText = Array.isArray(editorOutput)
                          ? editorOutput.join("") : String(editorOutput ?? "");
                      result.titles = parseViralEditedTitles(extractJsonObject(editorText), candidates);
                      break;
                  } catch (err) {
                      if (!req.signal.aborted && attempt + 1 < editorAttempts) {
                          console.warn("[chapters generation] Invalid Viral editor response, retrying:", err);
                          continue;
                      }
                      // The full draft already has nine distinct, validated title candidates.
                      if (!req.signal.aborted && target === "all") {
                          console.warn("[chapters generation] Invalid Viral editor retry, using draft titles:", err);
                          result.titles = candidates.slice(0, TITLE_COUNT);
                          break;
                      }
                      console.error("[chapters generation] Invalid Viral editor response:", err);
                      return NextResponse.json(
                          { error: GENERIC_ERROR, code: "CHAPTERS_EDITOR_PARSE_FAILED" },
                          { status: 502 },
                      );
                  }
              }
          }

          let consumed;
          try {
              consumed = await consumeGenerationForResolvedUser(user, "chapters", cost);
          } catch (consumeErr) {
              console.error("[chapters generation] consume failed:", consumeErr);
              return NextResponse.json(
                  {
                      error: GENERIC_ERROR,
                      code: "CHAPTERS_CONSUME_FAILED",
                  },
                  { status: 500 },
              );
          }
          if (!consumed.ok) {
              return NextResponse.json(
                  {
                      code: GENERATION_LIMIT_REACHED_CODE,
                      error: "GENERATION_LIMIT_REACHED",
                      ...consumed.status,
                      cost,
                  },
                  { status: 402 },
              );
          }

          return NextResponse.json({
              ...result,
              generations: consumed.status,
              cost,
              durationSeconds: meterSeconds || undefined,
          });
        }));
    } catch (error) {
        console.error("[chapters generation] unexpected error:", error);
        return NextResponse.json(
            { error: GENERIC_ERROR, code: "CHAPTERS_UNEXPECTED" },
            { status: 500 },
        );
    }
}
