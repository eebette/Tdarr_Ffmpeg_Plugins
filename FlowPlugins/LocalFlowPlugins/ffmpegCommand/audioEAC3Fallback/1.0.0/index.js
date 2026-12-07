"use strict";
var path = require("path");
var flowUtils = require("../../../../FlowHelpers/1.0.0/interfaces/flowUtils");
// Side tracks: commentary, audio description. Title is only signal next to disposition flags.
// No bare "director"/"producer"/"writer": "Director's Cut 5.1" is a main track.
var commentaryRegex = /commentary|narration|descriptive|audio description/i;
var codecTypeSelector = {
    video: "v",
    audio: "a",
    subtitle: "s",
    data: "d",
    attachment: "t",
};
var hdAudioCodecs = [
    "truehd",
    "thd",
    "dts",
    "dtshd",
    "dtsma",
    "dts-hd",
];
var details = function () { return ({
    name: "Audio: Ensure EAC3 Fallback",
    description: "Creates an EAC3 copy for TrueHD/DTS tracks when missing.",
    style: {
        borderColor: "orange",
    },
    tags: "audio",
    isStartPlugin: false,
    pType: "",
    requiresVersion: "2.11.01",
    sidebarPosition: 1,
    icon: "faVolumeUp",
    inputs: [
        {
            name: "EAC3 Placement",
            type: "string",
            defaultValue: "First audio track",
            inputUI: {
                type: "dropdown",
                options: ["First audio track", "Before HD track", "After HD track", "Last audio track"],
            },
            tooltip: "Where new EAC3 track goes. Existing audio tracks never move. "
                + "First/Last audio track: ahead of / behind all audio. "
                + "Before/After HD track: next to track it was made from.",
        },
        {
            label: "Include Commentary Tracks",
            name: "includeCommentary",
            type: "boolean",
            defaultValue: "false",
            inputUI: {
                type: "switch",
            },
            tooltip: "Off: commentary and audio description tracks are ignored, never converted, never a fallback. "
                + "On: HD commentary track gets EAC3 too, unless a commentary fallback exists.",
        },
    ],
    outputs: [
        {
            number: 1,
            tooltip: "Continue to next plugin",
        },
    ],
}); };
exports.details = details;
var normalize = function (value) {
    return (value || "").toString().toLowerCase().replace(/[\s_-]/g, "");
};
var normalizeInputs = function (inputs) {
    if (Array.isArray(inputs)) {
        return inputs;
    }
    if (inputs && typeof inputs === "object") {
        return Object.keys(inputs).map(function (key) { return ({ name: key, value: inputs[key] }); });
    }
    return [];
};
var getStreams = function (fileObj) {
    var ffprobe = fileObj.ffprobeData
        || fileObj.ffProbeData
        || (fileObj.meta && fileObj.meta.ffProbeData)
        || { streams: [] };
    var typeCounters = {};
    return (ffprobe.streams || []).map(function (stream, idx) {
        var codecType = stream.codec_type || stream.type || "";
        var typeIndex = typeCounters[codecType] || 0;
        typeCounters[codecType] = typeIndex + 1;
        return Object.assign({}, stream, {
            index: typeof stream.index === "number" ? stream.index : idx,
            codec_type: codecType,
            typeIndex: typeIndex,
        });
    });
};
var isHdAudio = function (stream) {
    return stream.codec_type === "audio" && hdAudioCodecs.includes(normalize(stream.codec_name));
};
var isFallbackAudio = function (stream) {
    var codec = normalize(stream.codec_name);
    return stream.codec_type === "audio" && (codec === "eac3" || codec === "ac3" || codec === "aac" || codec === "flac");
};
var getTitleText = function (stream) {
    var tags = stream.tags || {};
    return (stream.title
        || tags.title
        || tags.handler_name
        || tags.language
        || "").toString();
};
var isCommentary = function (stream) {
    var disposition = stream.disposition || {};
    if (disposition.comment === 1 || disposition.comment === "1"
        || disposition.visual_impaired === 1 || disposition.visual_impaired === "1") {
        return true;
    }
    var title = getTitleText(stream);
    return commentaryRegex.test(title);
};
var isCompatibilityTrack = function (stream) {
    var title = getTitleText(stream).toLowerCase();
    return /\bcompat(ibility|ible)?\b/.test(title);
};
var streamsLikelyMatch = function (hdStream, candidate) {
    // Commentary pairs with commentary only
    if (isCommentary(candidate) !== isCommentary(hdStream)) {
        return false;
    }
    var compat = isCompatibilityTrack(candidate);
    var hdLang = (hdStream.tags && normalize(hdStream.tags.language)) || "";
    var candLang = (candidate.tags && normalize(candidate.tags.language)) || "";
    if (hdLang && candLang && hdLang !== candLang) {
        return false;
    }
    // Fallback must carry HD track's channels, capped at 5.1: stereo never stands in for surround.
    // Title match alone used to decide this (untitled DTS 5.1 + FLAC 2.0 = "fallback present").
    if (hdStream.channels && candidate.channels && candidate.channels < Math.min(hdStream.channels, 6)) {
        return false;
    }
    if (!compat) {
        // More channels than HD track = different mix, not its fallback
        if (hdStream.channels && candidate.channels && candidate.channels > hdStream.channels) {
            return false;
        }
        // 5.1 fallback for 7.1 track has other layout by nature: compare layouts only at equal channels
        // (same channel count with different layout suggests they're different tracks)
        var hdLayout = normalize(hdStream.channel_layout || "");
        var candLayout = normalize(candidate.channel_layout || "");
        if (hdLayout && candLayout && hdLayout !== candLayout && hdStream.channels === candidate.channels) {
            return false;
        }
    }
    // Titles not compared: they name codec or bitrate ("TrueHD 5.1" vs "AC-3 5.1"), not the mix
    return true;
};
// Absolute input index: exact for every stream type, nothing to recount downstream.
var getMapArgs = function (stream) {
    return ["-map", "0:".concat(stream.index)];
};
var pickBitrate = function (stream) {
    var channels = stream.channels || 2;
    if (channels >= 8) {
        return "896k";
    }
    if (channels >= 6) {
        return "640k";
    }
    if (channels >= 2) {
        return "320k";
    }
    return "192k";
};
var makeCopyArgs = function (stream, makeDefault) {
    var selector = codecTypeSelector[stream.codec_type] || stream.codec_type || "a";
    var disposition = makeDefault ? "default" : "0";
    if (stream.codec_type === "audio") {
        return ["-c:".concat(selector), "copy", "-disposition:a:{outputTypeIndex}", disposition];
    }
    return ["-c:".concat(selector), "copy"];
};
var makeEac3Args = function (sourceAudio, makeDefault) {
    var disposition = makeDefault ? "default" : "0";
    var bitrate = pickBitrate(sourceAudio);
    // {outputIndex}: bitrate for this stream only ("-b:a" would hit every audio encode)
    return [
        "-c:a",
        "eac3",
        "-b:{outputIndex}",
        bitrate,
        "-disposition:a:{outputTypeIndex}",
        disposition,
    ];
};
/**
 * Existing audio keeps input order. Only new EAC3 tracks get placed.
 *
 * :param audioStreams: audio streams, input order
 * :param conversions: HD streams that get new EAC3
 * :param placement: "first" | "before" | "after" | "last"
 * :return: [{id, action, source, makeDefault}] in output order
 */
var buildAudioPlan = function (audioStreams, conversions, placement) {
    var isConverted = function (stream) {
        return conversions.some(function (s) { return s.index === stream.index; });
    };
    var newEntry = function (stream) {
        return { id: "new-eac3-".concat(stream.index), action: "transcode", source: stream, makeDefault: false };
    };
    var fresh = audioStreams.filter(isConverted).map(newEntry);
    var plan = placement === "first" ? fresh.slice() : [];
    audioStreams.forEach(function (stream) {
        if (placement === "before" && isConverted(stream)) {
            plan.push(newEntry(stream));
        }
        plan.push({ id: stream.index, action: "copy", source: stream, makeDefault: false });
        if (placement === "after" && isConverted(stream)) {
            plan.push(newEntry(stream));
        }
    });
    return placement === "last" ? plan.concat(fresh) : plan;
};
var plugin = function (args) {
    var lib = require("../../../../../methods/lib")();
    var inputs = lib.loadDefaultValues(normalizeInputs(args.inputs), details);
    args.inputs = inputs;
    flowUtils.checkFfmpegCommandInit(args);

    // Check if we have existing flow state from previous plugins
    var useFlowState = args.variables.ffmpegCommand.streams
        && Array.isArray(args.variables.ffmpegCommand.streams)
        && args.variables.ffmpegCommand.streams.length > 0;

    // Get original metadata for all streams (needed for codec detection)
    var allMetaStreams = getStreams(args.inputFileObj);
    var metaByIndex = new Map();
    allMetaStreams.forEach(function (stream) {
        metaByIndex.set(stream.index, stream);
    });

    var videoStreams, audioStreams, subtitleStreams, attachmentStreams;

    if (useFlowState) {
        // Read from flow state - this respects previous plugin modifications
        var flowStreams = args.variables.ffmpegCommand.streams;
        videoStreams = flowStreams.filter(function (s) { return s.codec_type === "video" && !s.removed; });
        audioStreams = flowStreams.filter(function (s) { return s.codec_type === "audio" && !s.removed; });
        subtitleStreams = flowStreams.filter(function (s) { return s.codec_type === "subtitle" && !s.removed; });
        attachmentStreams = flowStreams.filter(function (s) {
            return (s.codec_type === "attachment" || s.codec_type === "data") && !s.removed;
        });
    } else {
        // Fall back to reading from original file
        videoStreams = allMetaStreams.filter(function (s) { return s.codec_type === "video"; });
        audioStreams = allMetaStreams.filter(function (s) { return s.codec_type === "audio"; });
        subtitleStreams = allMetaStreams.filter(function (s) { return s.codec_type === "subtitle"; });
        attachmentStreams = allMetaStreams.filter(function (s) {
            return s.codec_type === "attachment" || s.codec_type === "data";
        });
    }

    if (audioStreams.length === 0) {
        args.jobLog("File has no audio streams; skipping.");
        return {
            outputFileObj: args.inputFileObj,
            outputNumber: 1,
            variables: args.variables,
        };
    }

    // inputs: array of {name, value} or plain object, depending on caller
    var readInput = function (name) {
        var entry = (Array.isArray(inputs) ? inputs : []).find(function (i) { return i.name === name; });
        return entry ? entry.value : inputs[name];
    };
    var includeCommentary = String(readInput("includeCommentary")) === "true";

    // Identify HD audio streams - use original metadata for codec detection
    var hdStreams = audioStreams.filter(function (stream) {
        var meta = metaByIndex.get(stream.index) || stream;
        return isHdAudio(meta) && (includeCommentary || !isCommentary(meta));
    });

    var fallbackStreams = audioStreams.filter(function (stream) {
        var meta = metaByIndex.get(stream.index) || stream;
        return isFallbackAudio(meta);
    });

    // Match HD streams with existing fallbacks
    var matches = new Map();
    var usedEac3 = new Set();
    hdStreams.forEach(function (stream) {
        var hdMeta = metaByIndex.get(stream.index) || stream;
        var match = fallbackStreams.find(function (candidate) {
            if (usedEac3.has(candidate.index)) {
                return false;
            }
            var candidateMeta = metaByIndex.get(candidate.index) || candidate;
            return streamsLikelyMatch(hdMeta, candidateMeta);
        });
        if (match) {
            matches.set(stream.index, match);
            usedEac3.add(match.index);
        }
    });

    var conversions = hdStreams.filter(function (stream) { return !matches.has(stream.index); });
    var shouldProcess = conversions.length > 0;

    if (!shouldProcess) {
        args.jobLog("Audio already has suitable fallback; no changes needed.");
        console.log("audioEAC3Fallback: no-change (existing fallback present)");
        return {
            outputFileObj: args.inputFileObj,
            outputNumber: 1,
            variables: args.variables,
        };
    }

    var outputStreams = [];

    // Preserve video streams from flow state (or original file)
    videoStreams.forEach(function (stream) {
        if (useFlowState) {
            // Keep existing stream with all modifications
            outputStreams.push(stream);
        } else {
            // Build new stream entry
            outputStreams.push({
                index: stream.index,
                codec_type: "video",
                mapArgs: getMapArgs(stream),
                outputArgs: makeCopyArgs(stream, false),
                inputArgs: [],
                typeIndex: typeof stream.typeIndex === "number" ? stream.typeIndex : undefined,
                removed: false,
            });
        }
    });

    // Build audio plan based on HD streams and needed conversions
    var placementValue = normalize(readInput("EAC3 Placement"));
    // Unknown value = default
    var placement = { beforehdtrack: "before", afterhdtrack: "after", lastaudiotrack: "last" }[placementValue] || "first";
    var audioPlan = buildAudioPlan(audioStreams, conversions, placement);

    // Track which HD streams are getting a new EAC3 so we can move the default flag
    var convertedHdIds = new Set(conversions.map(function (s) { return s.index; }));

    audioPlan.forEach(function (entry) {
        var sourceMeta = metaByIndex.get(entry.source.index) || entry.source;
        var sourceDisposition = (sourceMeta.disposition || {});
        var sourceIsDefault = sourceDisposition.default === 1 || sourceDisposition.default === "1";

        if (entry.action === "transcode") {
            // Create new EAC3 stream — inherit default flag from the HD source
            var tags = sourceMeta.tags || {};
            outputStreams.push({
                index: entry.id,
                codec_type: "audio",
                codec_name: "eac3",
                channels: sourceMeta.channels,
                channel_layout: sourceMeta.channel_layout,
                tags: {
                    language: tags.language,
                },
                mapArgs: getMapArgs(sourceMeta),
                outputArgs: makeEac3Args(sourceMeta, sourceIsDefault),
                inputArgs: [],
                sourceTypeIndex: typeof sourceMeta.typeIndex === "number" ? sourceMeta.typeIndex : undefined,
                typeIndex: typeof sourceMeta.typeIndex === "number" ? sourceMeta.typeIndex : undefined,
                removed: false,
            });
        } else {
            // Copy existing stream
            // Clear default flag if this HD stream just got a new EAC3 fallback
            var clearDefault = convertedHdIds.has(entry.source.index) && sourceIsDefault;
            if (useFlowState) {
                // Keep existing stream with all modifications from previous plugins
                if (clearDefault) {
                    entry.source.outputArgs = (entry.source.outputArgs || []).concat([
                        "-disposition:a:{outputTypeIndex}", "0"
                    ]);
                }
                outputStreams.push(entry.source);
            } else {
                // Build new stream entry
                var tags = sourceMeta.tags || {};
                var copyArgs = entry.source.outputArgs || makeCopyArgs(entry.source, false);
                if (clearDefault && !copyArgs.some(function (a) { return a.startsWith("-disposition"); })) {
                    copyArgs = copyArgs.concat(["-disposition:a:{outputTypeIndex}", "0"]);
                }
                outputStreams.push({
                    index: entry.source.index,
                    codec_type: "audio",
                    codec_name: sourceMeta.codec_name,
                    channels: sourceMeta.channels,
                    channel_layout: sourceMeta.channel_layout,
                    tags: {
                        language: tags.language,
                        title: tags.title,
                        handler_name: tags.handler_name,
                        BPS: tags.BPS,
                    },
                    mapArgs: entry.source.mapArgs || getMapArgs(sourceMeta),
                    outputArgs: copyArgs,
                    inputArgs: [],
                    sourceTypeIndex: typeof entry.source.sourceTypeIndex === "number"
                        ? entry.source.sourceTypeIndex
                        : (typeof sourceMeta.typeIndex === "number" ? sourceMeta.typeIndex : undefined),
                    typeIndex: typeof sourceMeta.typeIndex === "number" ? sourceMeta.typeIndex : undefined,
                    removed: false,
                });
            }
        }
    });

    // Preserve subtitle streams from flow state (or original file)
    subtitleStreams.forEach(function (stream) {
        if (useFlowState) {
            // Keep existing stream with all modifications
            outputStreams.push(stream);
        } else {
            // Build new stream entry
            outputStreams.push({
                index: stream.index,
                codec_type: "subtitle",
                mapArgs: getMapArgs(stream),
                outputArgs: makeCopyArgs(stream, false),
                inputArgs: [],
                typeIndex: typeof stream.typeIndex === "number" ? stream.typeIndex : undefined,
                removed: false,
            });
        }
    });

    // Preserve attachment streams from flow state (or original file)
    attachmentStreams.forEach(function (stream) {
        if (useFlowState) {
            // Keep existing stream with all modifications
            outputStreams.push(stream);
        } else {
            // Build new stream entry
            outputStreams.push({
                index: stream.index,
                codec_type: stream.codec_type,
                mapArgs: getMapArgs(stream),
                outputArgs: makeCopyArgs(stream, false),
                inputArgs: [],
                typeIndex: typeof stream.typeIndex === "number" ? stream.typeIndex : undefined,
                removed: false,
            });
        }
    });

    var extension = path.extname(args.inputFileObj._id || "").replace(".", "");
    // Respect an already chosen container; otherwise fall back to the input's container/extension.
    var container = args.variables.ffmpegCommand.container
        || args.inputFileObj.container
        || extension
        || "mkv";


    console.log("audioEAC3Fallback: setting streams/args", {
        useFlowState: useFlowState,
        streams: outputStreams,
    });

    args.variables.ffmpegCommand.streams = outputStreams;
    args.variables.ffmpegCommand.shouldProcess = true;
    args.variables.ffmpegCommand.container = container;
    args.variables.ffmpegCommand.init = true;

    args.jobLog(JSON.stringify({
        matches: Array.from(matches.values()).map(function (stream) { return stream.index; }),
        conversions: conversions.map(function (stream) { return stream.index; }),
    }));

    return {
        outputFileObj: args.inputFileObj,
        outputNumber: 1,
        variables: args.variables,
    };
};
exports.plugin = plugin;
