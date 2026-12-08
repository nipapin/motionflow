import { limitAiGeneration } from "@/lib/ai-generation-rate-limit";
import { trackedReplicateFetch } from "@/lib/replicate-usage-fetch";
import { getReplicateApiToken } from "@/lib/replicate-auth";
import { NextRequest, NextResponse } from "next/server";
import Replicate, { type FileOutput } from "replicate";
import { resolveRequestUser, requestHasCepBearer } from "@/lib/auth/resolve-request-user";
import {
    consumeGeneration,
    getGenerationsStatus,
} from "@/lib/generations";
import { GENERATION_LIMIT_REACHED_CODE } from "@/lib/ai-generation-gate";
import { requireCreatorAiForGeneration } from "@/lib/creator-ai-generation-access";
import { insertGenerationRecord } from "@/lib/generation-records";
import { mirrorReplicateUrlsToR2 } from "@/lib/replicate-mirror-output";

export const runtime = "nodejs";

const STYLE_HINTS: Record<string, string> = {
    realistic:
        "ultra realistic photograph, photorealistic, sharp focus, natural lighting, high detail, 8k",
    anime: "anime style, vibrant colors, cel shading, studio quality illustration",
    "3d": "3d render, octane render, cinema 4d, ray tracing, ultra detailed, volumetric lighting",
    "digital-art":
        "digital art, concept art, trending on artstation, highly detailed, vivid colors",
    "oil-painting":
        "oil painting, thick brush strokes, classical art, museum quality, rich textures",
    watercolor:
        "watercolor painting, soft washes, delicate brushwork, paper texture, pastel colors",
};

const ALLOWED_RATIOS = new Set([
    "1:1",
    "16:9",
    "9:16",
]);

const GENERIC_ERROR =
    "We couldn't generate the image right now. Please try again in a moment.";

function mapReplicateError(error: unknown): { status: number; message: string } {
    const raw = error instanceof Error ? error.message : String(error ?? "");
    const statusMatch = raw.match(/status\s+(\d{3})/i);
    const status = statusMatch ? Number(statusMatch[1]) : 500;

    if (status === 401 || status === 403) {
        return {
            status: 503,
            message:
                "The image service is temporarily unavailable. Please try again later.",
        };
    }

    if (status === 402 || /insufficient credit/i.test(raw)) {
        return {
            status: 503,
            message:
                "The image service is temporarily unavailable. Please try again later or contact support.",
        };
    }

    if (status === 429 || /rate.?limit/i.test(raw)) {
        return {
            status: 429,
            message: "Too many requests right now. Please wait a moment and try again.",
        };
    }

    if (status === 422 || /nsfw|safety|sensitive/i.test(raw)) {
        return {
            status: 400,
            message:
                "Your prompt couldn't be processed. Please rephrase it and try again.",
        };
    }

    if (status >= 500 && status < 600) {
        return {
            status: 503,
            message:
                "The image service is having issues right now. Please try again shortly.",
        };
    }

    return { status: 500, message: GENERIC_ERROR };
}

export async function POST(req: NextRequest) {
    try {
        const user = await resolveRequestUser(req);
        if (!user) {
            return NextResponse.json(
                { error: "Please sign in to generate images." },
                { status: 401 },
            );
        }

        const rateLimited = await limitAiGeneration(user.id);
        if (rateLimited) return rateLimited;

        const creatorAi = await requireCreatorAiForGeneration(user.id, user.cepClient);
        if (!creatorAi.ok) {
            return creatorAi.response;
        }

        const replicateApiToken = getReplicateApiToken(user);
        if (!replicateApiToken) {
            console.error(
                "[image generation] Replicate API token is not configured for this client",
            );
            return NextResponse.json(
                {
                    error:
                        "Image generation isn't available right now. Please try again later.",
                },
                { status: 503 },
            );
        }
        const replicate = new Replicate({ auth: replicateApiToken, fetch: trackedReplicateFetch(user, "image") });

        const body = (await req.json().catch(() => ({}))) as {
            prompt?: string;
            style?: string;
            aspect_ratio?: string;
        };

        const prompt = body.prompt?.trim();
        const style = body.style ?? "realistic";
        const aspect_ratio = body.aspect_ratio ?? "1:1";

        if (!prompt) {
            return NextResponse.json(
                { error: "Please enter a prompt to generate an image." },
                { status: 400 },
            );
        }

        if (!ALLOWED_RATIOS.has(aspect_ratio)) {
            return NextResponse.json(
                { error: "Please choose a supported aspect ratio." },
                { status: 400 },
            );
        }

        const preStatus = await getGenerationsStatus(user.id);
        if (preStatus.total_generations_left <= 0) {
            return NextResponse.json(
                {
                    code: GENERATION_LIMIT_REACHED_CODE,
                    ...preStatus,
                },
                { status: 402 },
            );
        }

        const styleHint = STYLE_HINTS[style] ?? STYLE_HINTS.realistic;
        const finalPrompt = `${prompt}. Style: ${styleHint}.`;

        const input = {
            prompt: finalPrompt,
            aspect_ratio,
        };

        let output: FileOutput[] | FileOutput;
        try {
            output = (await replicate.run("bytedance/seedream-5-lite", {
                input,
            })) as FileOutput[] | FileOutput;
        } catch (err) {
            console.error("[image generation] replicate error:", err);
            const { status, message } = mapReplicateError(err);
            await insertGenerationRecord({
                userId: user.id, source: requestHasCepBearer(req) ? "extension" : "web",
                tool: "image",
                status: "failed",
                settings: { prompt, style, aspect_ratio },
                errorMessage: message,
            });
            return NextResponse.json({ error: message }, { status });
        }

        const items = Array.isArray(output) ? output : [output];

        if (!items.length) {
            console.error("[image generation] empty output from replicate");
            await insertGenerationRecord({
                userId: user.id, source: requestHasCepBearer(req) ? "extension" : "web",
                tool: "image",
                status: "failed",
                settings: { prompt, style, aspect_ratio },
                errorMessage: GENERIC_ERROR,
            });
            return NextResponse.json(
                { error: GENERIC_ERROR },
                { status: 502 },
            );
        }

        const images = items
            .map((item) => {
                try {
                    const url = item?.url?.();
                    return typeof url === "string" ? url : url?.toString() ?? null;
                } catch {
                    return null;
                }
            })
            .filter((url): url is string => Boolean(url));

        if (!images.length) {
            console.error("[image generation] no image urls in output");
            await insertGenerationRecord({
                userId: user.id, source: requestHasCepBearer(req) ? "extension" : "web",
                tool: "image",
                status: "failed",
                settings: { prompt, style, aspect_ratio },
                errorMessage: GENERIC_ERROR,
            });
            return NextResponse.json(
                { error: GENERIC_ERROR },
                { status: 502 },
            );
        }

        let persistedImages: string[];
        try {
            persistedImages = await mirrorReplicateUrlsToR2(images, {
                apiToken: replicateApiToken,
                keyPrefix: `image/${user.id}`,
                defaultContentType: "image/png",
            });
        } catch (mirrorErr) {
            console.error("[image generation] mirror to R2 failed:", mirrorErr);
            const msg =
                mirrorErr instanceof Error
                    ? mirrorErr.message
                    : "Could not save generated images. Please try again.";
            await insertGenerationRecord({
                userId: user.id, source: requestHasCepBearer(req) ? "extension" : "web",
                tool: "image",
                status: "failed",
                settings: { prompt, style, aspect_ratio },
                errorMessage: msg,
            });
            return NextResponse.json(
                { error: msg },
                { status: 502 },
            );
        }

        const consumed = await consumeGeneration(user.id, "image");
        if (!consumed.ok) {
            return NextResponse.json(
                {
                    code: GENERATION_LIMIT_REACHED_CODE,
                    ...consumed.status,
                },
                { status: 402 },
            );
        }

        const recordId = await insertGenerationRecord({
            userId: user.id, source: requestHasCepBearer(req) ? "extension" : "web",
            tool: "image",
            status: "ok",
            settings: { prompt, style, aspect_ratio },
            result: { images: persistedImages },
        });

        return NextResponse.json({
            images: persistedImages,
            prompt,
            style,
            aspect_ratio,
            generations: consumed.status,
            record_id: recordId > 0 ? String(recordId) : undefined,
        });
    } catch (error) {
        console.error("[image generation] unexpected error:", error);
        return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
    }
}
