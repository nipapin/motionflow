import { limitAiGeneration } from "@/lib/ai-generation-rate-limit";
import { trackedReplicateFetch } from "@/lib/replicate-usage-fetch";
import { getReplicateApiToken } from "@/lib/replicate-auth";
import { NextRequest, NextResponse } from "next/server";
import Replicate from "replicate";
import { resolveRequestUser, requestHasCepBearer } from "@/lib/auth/resolve-request-user";
import {
    consumeGeneration,
    getGenerationsStatus,
} from "@/lib/generations";
import { GENERATION_LIMIT_REACHED_CODE } from "@/lib/ai-generation-gate";
import { requireCreatorAiForGeneration } from "@/lib/creator-ai-generation-access";
import { insertGenerationRecord } from "@/lib/generation-records";
import { mirrorReplicateUrlsToR2 } from "@/lib/replicate-mirror-output";
import {
    extractUrlsFromReplicateOutput,
    isAllowedSourceImageUrl,
    mapReplicateModelError,
    normalizeImageUrlForReplicate,
} from "@/lib/replicate-image-model-io";

export const runtime = "nodejs";

const MODEL = "bria/remove-background" as const;

const GENERIC_ERROR =
    "We couldn't remove the background right now. Please try again in a moment.";

export async function POST(req: NextRequest) {
    try {
        const user = await resolveRequestUser(req);
        if (!user) {
            return NextResponse.json(
                { error: "Please sign in to use this tool." },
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
                "[image-remove-background] Replicate API token is not configured for this client",
            );
            return NextResponse.json(
                {
                    error:
                        "This tool isn't available right now. Please try again later.",
                },
                { status: 503 },
            );
        }
        const replicate = new Replicate({ auth: replicateApiToken, fetch: trackedReplicateFetch(user, "image_remove_background") });

        const body = (await req.json().catch(() => ({}))) as {
            image?: string;
            content_moderation?: boolean;
        };

        const raw = body.image?.trim();
        if (!raw) {
            return NextResponse.json(
                { error: "Please upload an image to remove its background." },
                { status: 400 },
            );
        }

        if (!isAllowedSourceImageUrl(raw)) {
            return NextResponse.json(
                { error: "This image URL is not allowed." },
                { status: 400 },
            );
        }

        const preserve_alpha = true;
        const content_moderation = body.content_moderation === true;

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

        const imageForReplicate = normalizeImageUrlForReplicate(raw);

        const input = {
            image: imageForReplicate,
            preserve_alpha,
            content_moderation,
        };

        let output: unknown;
        try {
            output = await replicate.run(MODEL, { input });
        } catch (err) {
            console.error("[image-remove-background] replicate error:", err);
            const { status, message } = mapReplicateModelError(err, GENERIC_ERROR);
            await insertGenerationRecord({
                userId: user.id, source: requestHasCepBearer(req) ? "extension" : "web",
                tool: "image_remove_bg",
                status: "failed",
                settings: {
                    prompt: "Remove background",
                    suite_tool: "remove_bg",
                    style: "image_remove_bg",
                    source_images: [raw],
                    preserve_alpha,
                    content_moderation,
                },
                errorMessage: message,
            });
            return NextResponse.json({ error: message }, { status });
        }

        const deliveryUrls = extractUrlsFromReplicateOutput(output);

        if (!deliveryUrls.length) {
            console.error(
                "[image-remove-background] empty or unrecognized output:",
                output,
            );
            await insertGenerationRecord({
                userId: user.id, source: requestHasCepBearer(req) ? "extension" : "web",
                tool: "image_remove_bg",
                status: "failed",
                settings: {
                    prompt: "Remove background",
                    suite_tool: "remove_bg",
                    style: "image_remove_bg",
                    source_images: [raw],
                    preserve_alpha,
                    content_moderation,
                },
                errorMessage: GENERIC_ERROR,
            });
            return NextResponse.json(
                { error: GENERIC_ERROR },
                { status: 502 },
            );
        }

        let persistedImages: string[];
        try {
            persistedImages = await mirrorReplicateUrlsToR2(deliveryUrls, {
                apiToken: replicateApiToken,
                keyPrefix: `image-remove-bg/${user.id}`,
                defaultContentType: "image/png",
            });
        } catch (mirrorErr) {
            console.error(
                "[image-remove-background] mirror to R2 failed:",
                mirrorErr,
            );
            const msg =
                mirrorErr instanceof Error
                    ? mirrorErr.message
                    : "Could not save the result. Please try again.";
            await insertGenerationRecord({
                userId: user.id, source: requestHasCepBearer(req) ? "extension" : "web",
                tool: "image_remove_bg",
                status: "failed",
                settings: {
                    prompt: "Remove background",
                    suite_tool: "remove_bg",
                    style: "image_remove_bg",
                    source_images: [raw],
                    preserve_alpha,
                    content_moderation,
                },
                errorMessage: msg,
            });
            return NextResponse.json(
                { error: msg },
                { status: 502 },
            );
        }

        const consumed = await consumeGeneration(user.id, "image_remove_bg");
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
            tool: "image_remove_bg",
            status: "ok",
            settings: {
                prompt: "Remove background",
                suite_tool: "remove_bg",
                style: "image_remove_bg",
                source_images: [raw],
                preserve_alpha,
                content_moderation,
            },
            result: { images: persistedImages },
        });

        return NextResponse.json({
            images: persistedImages,
            generations: consumed.status,
            record_id: recordId > 0 ? String(recordId) : undefined,
        });
    } catch (error) {
        console.error("[image-remove-background] unexpected error:", error);
        return NextResponse.json({ error: GENERIC_ERROR }, { status: 500 });
    }
}
