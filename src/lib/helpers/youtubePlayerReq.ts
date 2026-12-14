import { ApiResponse, Innertube } from "youtubei.js";
import NavigationEndpoint from "youtubei.js/NavigationEndpoint";
import type { TokenMinter } from "../jobs/potoken.ts";

import type { Config } from "./config.ts";

function callWatchEndpoint(
    videoId: string,
    innertubeClient: Innertube,
    innertubeClientType: string,
    contentPoToken: string,
) {
    const watch_endpoint = new NavigationEndpoint({
        watchEndpoint: {
            videoId: videoId,
            // Allow companion to gather sensitive content videos like
            // `VuSU7PcEKpU`
            racyCheckOk: true,
            contentCheckOk: true,
        },
    });

    return watch_endpoint.call(
        innertubeClient.actions,
        {
            playbackContext: {
                contentPlaybackContext: {
                    vis: 0,
                    splay: false,
                    lactMilliseconds: "-1",
                    signatureTimestamp: innertubeClient.session.player
                        ?.signature_timestamp,
                },
            },
            serviceIntegrityDimensions: {
                poToken: contentPoToken,
            },
            client: innertubeClientType,
        },
    );
}

export const youtubePlayerReq = async (
    innertubeClient: Innertube,
    videoId: string,
    config: Config,
    tokenMinter: TokenMinter,
): Promise<ApiResponse> => {
    const innertubeClientOauthEnabled = config.youtube_session.oauth_enabled;

    let innertubeClientUsed = "WEB";
    if (innertubeClientOauthEnabled) {
        innertubeClientUsed = "TV";
    }

    const contentPoToken = await tokenMinter(videoId);

    const youtubePlayerResponse = await callWatchEndpoint(
        videoId,
        innertubeClient,
        innertubeClientUsed,
        contentPoToken,
    );

    // Check if the first adaptive format URL is undefined, if it is then fallback to multiple YT clients

    if (
        !innertubeClientOauthEnabled &&
        youtubePlayerResponse.data.streamingData &&
        youtubePlayerResponse.data.streamingData.adaptiveFormats?.[0]?.url ===
            undefined
    ) {
        console.log(
            "[WARNING] No URLs found for adaptive formats. Falling back to other YT clients.",
        );
        // VISIONOS first: since 2026-12-07 googlevideo may answer 403 after
        // the first ~1 MB of TV_SIMPLY, ANDROID_VR and IOS URLs (with or
        // without a `pot`), while VISIONOS URLs are served in full.
        const innertubeClientsTypeFallback = [
            "VISIONOS",
            "TV_SIMPLY",
            "ANDROID_VR",
            "MWEB",
        ];

        // deno-lint-ignore no-explicit-any
        const hasUrl = (format: any) =>
            Boolean(format?.url || format?.signatureCipher);
        const streamingData = youtubePlayerResponse.data.streamingData;
        let adaptiveFormatsFound = false;
        let formatsFound = false;

        // Take adaptive formats from the first client that has them. VISIONOS
        // has no muxed formats (itag 18), which Invidious still uses for
        // downloads and non-DASH playback via /latest_version, so keep
        // going until some client provides those too.
        for (const innertubeClientType of innertubeClientsTypeFallback) {
            console.log(
                `[WARNING] Trying fallback YT client ${innertubeClientType}`,
            );
            const fallbackStreamingData = (await callWatchEndpoint(
                videoId,
                innertubeClient,
                innertubeClientType,
                contentPoToken,
            )).data.streamingData;

            if (
                !adaptiveFormatsFound &&
                hasUrl(fallbackStreamingData?.adaptiveFormats?.[0])
            ) {
                streamingData.adaptiveFormats =
                    fallbackStreamingData.adaptiveFormats;
                adaptiveFormatsFound = true;
            }
            if (
                !formatsFound && hasUrl(fallbackStreamingData?.formats?.[0])
            ) {
                streamingData.formats = fallbackStreamingData.formats;
                formatsFound = true;
            }
            if (adaptiveFormatsFound && formatsFound) break;
        }

        // The original client's muxed formats have no URLs and would make
        // deciphering fail, so drop them if no fallback client had any.
        if (!formatsFound) {
            streamingData.formats = [];
        }
    }

    return youtubePlayerResponse;
};
