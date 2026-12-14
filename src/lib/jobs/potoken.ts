import { Innertube } from "youtubei.js";
import {
    youtubePlayerParsing,
    youtubeVideoInfo,
} from "../helpers/youtubePlayerHandling.ts";
import type { Config } from "../helpers/config.ts";
import { Metrics } from "../helpers/metrics.ts";
let getFetchClientLocation = "getFetchClient";
if (Deno.env.get("GET_FETCH_CLIENT_LOCATION")) {
    if (Deno.env.has("DENO_COMPILED")) {
        getFetchClientLocation = Deno.mainModule.replace("src/main.ts", "") +
            Deno.env.get("GET_FETCH_CLIENT_LOCATION");
    } else {
        getFetchClientLocation = Deno.env.get(
            "GET_FETCH_CLIENT_LOCATION",
        ) as string;
    }
}
const { getFetchClient } = await import(getFetchClientLocation);

import { InputMessage, OutputMessageSchema } from "./worker.ts";
import { PLAYER_ID } from "../../constants.ts";

interface TokenGeneratorWorker extends Omit<Worker, "postMessage"> {
    postMessage(message: InputMessage): void;
}

const workers: TokenGeneratorWorker[] = [];

function createMinter(worker: TokenGeneratorWorker) {
    return (videoId: string): Promise<string> => {
        const { promise, resolve } = Promise.withResolvers<string>();
        // generate a UUID to identify the request as many minter calls
        // may be made within a timespan, and this function will be
        // informed about all of them until it's got its own
        const requestId = crypto.randomUUID();
        const listener = (message: MessageEvent) => {
            const parsedMessage = OutputMessageSchema.parse(message.data);
            if (
                parsedMessage.type === "content-token" &&
                parsedMessage.requestId === requestId
            ) {
                worker.removeEventListener("message", listener);
                resolve(parsedMessage.contentToken);
            }
        };
        worker.addEventListener("message", listener);
        worker.postMessage({
            type: "content-token-request",
            videoId,
            requestId,
        });

        return promise;
    };
}

export type TokenMinter = ReturnType<typeof createMinter>;

export interface PoTokenSession {
    innertubeClient: Innertube;
    tokenMinter: TokenMinter;
    // Epoch ms after which the integrity token behind the minter should
    // be considered expired and a new one generated.
    expiresAt: number;
}

// Used when GenerateIT doesn't report a TTL. Integrity tokens normally
// last ~12h; be conservative.
const DEFAULT_INTEGRITY_TOKEN_TTL_SECS = 6 * 60 * 60;
// Regenerate this long before the reported expiry.
const INTEGRITY_TOKEN_REFRESH_MARGIN_SECS = 15 * 60;

// Adapted from https://github.com/LuanRT/BgUtils/blob/main/examples/node/index.ts
export const poTokenGenerate = (
    config: Config,
    metrics: Metrics | undefined,
): Promise<PoTokenSession> => {
    const { promise, resolve, reject } = Promise.withResolvers<
        Awaited<ReturnType<typeof poTokenGenerate>>
    >();

    const worker: TokenGeneratorWorker = new Worker(
        new URL("./worker.ts", import.meta.url).href,
        {
            type: "module",
            name: "PO Token Generator",
        },
    );
    // take note of the worker so we can kill it once a new one takes its place
    workers.push(worker);
    worker.addEventListener("message", async (event) => {
        const parsedMessage = OutputMessageSchema.parse(event.data);

        // worker is listening for messages
        if (parsedMessage.type === "ready") {
            const untypedPostMessage = worker.postMessage.bind(worker);
            worker.postMessage = (message: InputMessage) =>
                untypedPostMessage(message);
            worker.postMessage({ type: "initialise", config });
        }

        if (parsedMessage.type === "error") {
            console.log({ errorFromWorker: parsedMessage.error });
            worker.terminate();
            reject(parsedMessage.error);
        }

        // worker is initialised and has passed back a session token and visitor data
        if (parsedMessage.type === "initialised") {
            try {
                const instantiatedInnertubeClient = await Innertube.create({
                    enable_session_cache: false,
                    po_token: parsedMessage.sessionPoToken,
                    visitor_data: parsedMessage.visitorData,
                    fetch: getFetchClient(config),
                    generate_session_locally: true,
                    cookie: config.youtube_session.cookies || undefined,
                    player_id: PLAYER_ID,
                });
                const minter = createMinter(worker);
                // check token from minter
                await checkToken({
                    instantiatedInnertubeClient,
                    config,
                    integrityTokenBasedMinter: minter,
                    metrics,
                });
                console.log("[INFO] Successfully generated PO token");
                const numberToKill = workers.length - 1;
                for (let i = 0; i < numberToKill; i++) {
                    const workerToKill = workers.shift();
                    workerToKill?.terminate();
                }
                const ttlSecs = parsedMessage.integrityTokenTtlSecs ??
                    DEFAULT_INTEGRITY_TOKEN_TTL_SECS;
                return resolve({
                    innertubeClient: instantiatedInnertubeClient,
                    tokenMinter: minter,
                    expiresAt: Date.now() +
                        Math.max(
                                ttlSecs - INTEGRITY_TOKEN_REFRESH_MARGIN_SECS,
                                60,
                            ) * 1000,
                });
            } catch (err) {
                console.log("[WARN] Failed to get valid PO token, will retry", {
                    err,
                });
                worker.terminate();
                reject(err);
            }
        }
    });

    return promise;
};

// A token has to work on this many different videos before it is accepted.
// A single pass turned out to be too weak: bad tokens occasionally pass one
// check and then break playback for everyone (see #413).
const REQUIRED_PASSES = 2;
// Stop after this many googlevideo rejections. Tokens are either good or bad
// as a whole, so repeated 403s mean this token is bad and retrying other
// videos only wastes time.
const MAX_REJECTIONS = 2;
// Upper bound on videos tried per validation (rejections + other errors).
const MAX_VIDEOS = 6;

/**
 * Ask googlevideo for a small chunk from the middle of the stream.
 *
 * With a bad PO token googlevideo still serves roughly the first 60s of each
 * adaptive stream and answers 403 for anything past that, so a HEAD request
 * or a read from the start of the file can't tell a good token from a bad
 * one. A HEAD on TV_SIMPLY adaptive URLs is also refused even when the token
 * is fine. A Range GET that ends well past 60s of media is reliable on both
 * counts.
 */
export async function probeMidStream(
    fetchImpl: typeof fetch,
    url: string,
    contentLength: number,
): Promise<number> {
    // 75% into a 3-20 minute video is always past the ~60s free window
    const start = Math.floor(contentLength * 0.75);
    const end = Math.min(start + 1023, contentLength - 1);
    const response = await fetchImpl(url, {
        method: "GET",
        headers: { range: `bytes=${start}-${end}` },
    });
    // We only care about the status, don't download anything else
    await response.body?.cancel().catch(() => {});
    return response.status;
}

export async function checkToken({
    instantiatedInnertubeClient,
    config,
    integrityTokenBasedMinter,
    metrics,
}: {
    instantiatedInnertubeClient: Innertube;
    config: Config;
    integrityTokenBasedMinter: TokenMinter;
    metrics: Metrics | undefined;
}) {
    const fetchImpl = getFetchClient(config);

    try {
        console.log("[INFO] Searching for videos to validate PO token");
        const searchResults = await instantiatedInnertubeClient.search("news", {
            type: "video",
            upload_date: "week",
            duration: "three_to_twenty_mins",
        });

        // Get all videos that have an id property and shuffle them randomly
        const videoIds = searchResults.videos
            .filter((video) =>
                video.type === "Video" && "id" in video && video.id
            )
            .map((video) => ("id" in video ? video.id : "") as string)
            .filter((id) => id)
            .map((value) => ({ value, sort: Math.random() }))
            .sort((a, b) => a.sort - b.sort)
            .map(({ value }) => value);

        if (videoIds.length === 0) {
            throw new Error("No videos with valid IDs found in search results");
        }

        let passes = 0;
        let rejections = 0;
        const maxAttempts = Math.min(MAX_VIDEOS, videoIds.length);
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const videoId = videoIds[attempt];
            try {
                console.log(
                    `[INFO] Validating PO token with video: ${videoId}`,
                );

                const youtubePlayerResponseJson = await youtubePlayerParsing({
                    innertubeClient: instantiatedInnertubeClient,
                    videoId,
                    config,
                    tokenMinter: integrityTokenBasedMinter,
                    metrics,
                    overrideCache: true,
                });

                const videoInfo = youtubeVideoInfo(
                    instantiatedInnertubeClient,
                    youtubePlayerResponseJson,
                );

                const validFormat = videoInfo.streaming_data
                    ?.adaptive_formats.find((format) =>
                        format.url && format.content_length
                    );
                if (!validFormat?.url || !validFormat.content_length) {
                    console.log(
                        `[WARN] No usable adaptive format for video ${videoId}, trying next video`,
                    );
                    continue;
                }

                const status = await probeMidStream(
                    fetchImpl,
                    validFormat.url,
                    validFormat.content_length,
                );

                if (status === 206 || status === 200) {
                    passes++;
                    console.log(
                        `[INFO] PO token passed with video ${videoId} (${passes}/${REQUIRED_PASSES})`,
                    );
                    if (passes >= REQUIRED_PASSES) {
                        console.log(
                            "[INFO] Successfully validated PO token",
                        );
                        return; // Success
                    }
                } else {
                    rejections++;
                    console.log(
                        `[WARN] Got status ${status} for mid-stream read of video ${videoId} (${rejections}/${MAX_REJECTIONS} rejections)`,
                    );
                    if (rejections >= MAX_REJECTIONS) break;
                }
            } catch (err) {
                console.log(
                    `[WARN] Failed to validate with video ${videoId}:`,
                    { err },
                );
            }
        }
        throw new Error(
            `Failed to validate PO token: ${passes}/${REQUIRED_PASSES} videos passed, ${rejections} rejected by googlevideo`,
        );
    } catch (err) {
        console.log("Failed to validate PO token using search method", { err });
        throw err;
    }
}
