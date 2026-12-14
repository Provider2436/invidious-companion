/// <reference lib="webworker" />

import { z } from "zod";
import { Config, ConfigSchema } from "../helpers/config.ts";
import { BG, buildURL, GOOG_API_KEY, USER_AGENT } from "bgutils";
import type { WebPoSignalOutput } from "bgutils";
import { JSDOM, ResourceLoader, VirtualConsole } from "jsdom";
import { Innertube } from "youtubei.js";
import { PLAYER_ID } from "../../constants.ts";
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

type FetchFunction = typeof fetch;
const { getFetchClient }: {
    getFetchClient: (config: Config) => Promise<FetchFunction>;
} = await import(getFetchClientLocation);

// ---- Messages to send to the webworker ----
const InputInitialiseSchema = z.object({
    type: z.literal("initialise"),
    config: ConfigSchema,
}).strict();

const InputContentTokenSchema = z.object({
    type: z.literal("content-token-request"),
    videoId: z.string(),
    requestId: z.string().uuid(),
}).strict();
export type InputInitialise = z.infer<typeof InputInitialiseSchema>;
export type InputContentToken = z.infer<typeof InputContentTokenSchema>;
const InputMessageSchema = z.union([
    InputInitialiseSchema,
    InputContentTokenSchema,
]);
export type InputMessage = z.infer<typeof InputMessageSchema>;

// ---- Messages that the webworker sends to the parent ----
const OutputReadySchema = z.object({
    type: z.literal("ready"),
}).strict();

const OutputInitialiseSchema = z.object({
    type: z.literal("initialised"),
    sessionPoToken: z.string(),
    visitorData: z.string(),
    // Lifetime of the integrity token reported by GenerateIT, if any
    integrityTokenTtlSecs: z.number().optional(),
}).strict();

const OutputContentTokenSchema = z.object({
    type: z.literal("content-token"),
    contentToken: z.string(),
    requestId: InputContentTokenSchema.shape.requestId,
}).strict();

const OutputErrorSchema = z.object({
    type: z.literal("error"),
    error: z.any(),
}).strict();
export const OutputMessageSchema = z.union([
    OutputReadySchema,
    OutputInitialiseSchema,
    OutputContentTokenSchema,
    OutputErrorSchema,
]);
type OutputMessage = z.infer<typeof OutputMessageSchema>;

const IntegrityTokenResponse = z.tuple([z.string()]).rest(z.any());

const isWorker = typeof WorkerGlobalScope !== "undefined" &&
    self instanceof WorkerGlobalScope;
if (isWorker) {
    // helper function to force type-checking
    const untypedPostmessage = self.postMessage.bind(self);
    const postMessage = (message: OutputMessage) => {
        untypedPostmessage(message);
    };

    let minter: BG.WebPoMinter;

    onmessage = async (event) => {
        const message = InputMessageSchema.parse(event.data);
        if (message.type === "initialise") {
            const fetchImpl: typeof fetch = await getFetchClient(
                message.config,
            );
            try {
                const {
                    sessionPoToken,
                    visitorData,
                    generatedMinter,
                    integrityTokenTtlSecs,
                } = await setup({
                    fetchImpl,
                    innertubeClientCookies:
                        message.config.youtube_session.cookies,
                });
                minter = generatedMinter;
                postMessage({
                    type: "initialised",
                    sessionPoToken,
                    visitorData,
                    integrityTokenTtlSecs,
                });
            } catch (err) {
                postMessage({ type: "error", error: err });
            }
        }
        // this is called every time a video needs a content token
        if (message.type === "content-token-request") {
            if (!minter) {
                throw new Error(
                    "Minter not yet ready, must initialise first",
                );
            }
            const contentToken = await minter.mintAsWebsafeString(
                message.videoId,
            );
            postMessage({
                type: "content-token",
                contentToken,
                requestId: message.requestId,
            });
        }
    };

    postMessage({ type: "ready" });
}

async function setup(
    { fetchImpl, innertubeClientCookies }: {
        fetchImpl: FetchFunction;
        innertubeClientCookies: string;
    },
) {
    const innertubeClient = await Innertube.create({
        enable_session_cache: false,
        fetch: fetchImpl,
        user_agent: USER_AGENT,
        retrieve_player: false,
        cookie: innertubeClientCookies || undefined,
        player_id: PLAYER_ID,
    });

    const visitorData = innertubeClient.session.context.client.visitorData;

    if (!visitorData) {
        throw new Error("Could not get visitor data");
    }

    // jsdom has no Canvas API without the native `canvas` npm package, so
    // `HTMLCanvasElement.prototype.getContext()` returns null and jsdom
    // reports a "Not implemented" error to the console every time BotGuard
    // probes it. This is harmless (the canvas check isn't enforced), so we
    // filter that one message out and still forward every other jsdom error.
    const virtualConsole = new VirtualConsole();
    virtualConsole.sendTo(console, { omitJSDOMErrors: true });
    virtualConsole.on("jsdomError", (error: Error & { detail?: unknown }) => {
        if (
            error.message.startsWith(
                "Not implemented: HTMLCanvasElement.prototype.getContext",
            )
        ) {
            return;
        }
        console.error(error.stack, error.detail);
    });

    // jsdom ignores the top-level `userAgent` option (it moved to
    // ResourceLoader), which left navigator.userAgent as
    // "Mozilla/5.0 (linux) ... jsdom/26.1.0" for BotGuard to see. Set it
    // through a ResourceLoader that never fetches anything, so jsdom keeps
    // not loading subresources, as with the default loader.
    const resourceLoader = new ResourceLoader({ userAgent: USER_AGENT });
    resourceLoader.fetch = () => null;

    const dom = new JSDOM(
        '<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>',
        {
            url: "https://www.youtube.com/",
            referrer: "https://www.youtube.com/",
            resources: resourceLoader,
            virtualConsole,
        },
    );

    Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        // location: dom.window.location, // --- doesn't seem to be necessary and the Web Worker doesn't like it
        origin: dom.window.origin,
    });

    // Always replace the navigator. Recent Deno versions expose a native
    // `navigator` in workers, so the old `if (!Reflect.has(globalThis,
    // "navigator"))` guard never ran and BotGuard fingerprinted Deno's
    // navigator ("Deno/x.y.z") instead of the browser-like one from JSDOM.
    // This is the most likely cause of PO tokens that googlevideo only
    // honours for the first ~60s of each adaptive stream
    // (iv-org/invidious-companion#413).
    // Defining an own property on globalThis shadows Deno's getter.
    Object.defineProperty(globalThis, "navigator", {
        value: dom.window.navigator,
        configurable: true,
        writable: true,
    });

    const challengeResponse = await innertubeClient.getAttestationChallenge(
        "ENGAGEMENT_TYPE_UNBOUND",
    );
    if (!challengeResponse.bg_challenge) {
        throw new Error("Could not get challenge");
    }

    const interpreterUrl = challengeResponse.bg_challenge.interpreter_url
        .private_do_not_access_or_else_trusted_resource_url_wrapped_value;
    const bgScriptResponse = await fetchImpl(
        `https:${interpreterUrl}`,
    );
    const interpreterJavascript = await bgScriptResponse.text();

    if (interpreterJavascript) {
        new Function(interpreterJavascript)();
    } else throw new Error("Could not load VM");

    const botguard = await BG.BotGuardClient.create({
        program: challengeResponse.bg_challenge.program,
        globalName: challengeResponse.bg_challenge.global_name,
        globalObj: globalThis,
    });

    const webPoSignalOutput: WebPoSignalOutput = [];
    const botguardResponse = await botguard.snapshot({ webPoSignalOutput });
    const requestKey = "O43z0dpjhgX20SCx4KAo";

    const integrityTokenResponse = await fetchImpl(
        buildURL("GenerateIT", true),
        {
            method: "POST",
            headers: {
                "content-type": "application/json+protobuf",
                "x-goog-api-key": GOOG_API_KEY,
                "x-user-agent": "grpc-web-javascript/0.1",
                "user-agent": USER_AGENT,
            },
            body: JSON.stringify([requestKey, botguardResponse]),
        },
    );
    const integrityTokenBody = IntegrityTokenResponse.parse(
        await integrityTokenResponse.json(),
    );

    const integrityTokenBasedMinter = await BG.WebPoMinter.create({
        integrityToken: integrityTokenBody[0],
    }, webPoSignalOutput);

    const sessionPoToken = await integrityTokenBasedMinter.mintAsWebsafeString(
        visitorData,
    );

    // GenerateIT answers [integrityToken, estimatedTtlSecs, ...]
    const integrityTokenTtlSecs = typeof integrityTokenBody[1] === "number"
        ? integrityTokenBody[1]
        : undefined;

    return {
        sessionPoToken,
        visitorData,
        generatedMinter: integrityTokenBasedMinter,
        integrityTokenTtlSecs,
    };
}
