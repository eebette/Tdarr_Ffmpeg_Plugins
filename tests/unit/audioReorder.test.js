"use strict";
// Plugin decisions on handmade layouts. No ffmpeg: command recorded, not run.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fileObjFromProbe, runChain, assertNoError } = require("../lib/harness");
const { V, A, layout } = require("../lib/probes");
const { resolve } = require("../lib/cmd");

const STEPS = [
  { sourceRepo: "Community", pluginName: "ffmpegCommandStart" },
  { sourceRepo: "Local", pluginName: "audioReorder" },
  { sourceRepo: "Local", pluginName: "ffmpegCommandExecute" },
];

// :return: audio outputs in file order as "<input idx>[*]" (* = default). No command = source as is.
const audioOrder = async (...audio) => {
  const probe = layout(V(), ...audio);
  const result = await runChain(STEPS, fileObjFromProbe(probe), { execute: "fake" });
  assertNoError(result);
  const isDefault = (i) => probe.streams[i].disposition.default === 1;
  if (result.commands.length === 0) return probe.streams.slice(1).map((s) => `${s.index}${isDefault(s.index) ? "*" : ""}`);
  return resolve(result.commands[0], probe.streams).outputs.filter((o) => o.kind === "a")
    .map((o) => `${o.input}${(o.disposition === null ? isDefault(o.input) : o.disposition === "default") ? "*" : ""}`);
};

test("source default goes first, whatever codec, channel count or codec order say", async () => {
  assert.deepEqual(await audioOrder(A("dts"), A("flac", { ch: 2, default: true })), ["2*", "1"]);
  assert.deepEqual(await audioOrder(A("eac3"), A("ac3", { default: true })), ["2*", "1"]);
  assert.deepEqual(await audioOrder(A("dts", { ch: 8 }), A("dts", { default: true })), ["2*", "1"]);
  assert.deepEqual(await audioOrder(A("flac", { ch: 2, default: true }), A("dts")), ["1*", "2"]);
});

test("TrueHD/DTS default: next compatible track in same language goes first", async () => {
  assert.deepEqual(await audioOrder(A("truehd", { ch: 8, default: true }), A("ac3")), ["2*", "1"]);
  assert.deepEqual(await audioOrder(A("dts", { default: true }), A("eac3")), ["2*", "1"]);
  // other language in between is skipped
  assert.deepEqual(
    await audioOrder(A("truehd", { lang: "jpn", default: true }), A("ac3", { lang: "eng" }), A("ac3", { lang: "jpn" })),
    ["3*", "2", "1"],
  );
});

test("TrueHD/DTS default without such a track stays first", async () => {
  // stereo cannot stand in for surround
  assert.deepEqual(await audioOrder(A("truehd", { ch: 8, default: true }), A("ac3", { ch: 2 })), ["1*", "2"]);
  // other language only
  assert.deepEqual(await audioOrder(A("dts", { lang: "eng", default: true }), A("ac3", { lang: "fra" })), ["1*", "2"]);
  // next track is another HD mix: compatible track after that one belongs to it
  assert.deepEqual(await audioOrder(A("dts", { default: true }), A("truehd", { ch: 8 }), A("ac3")), ["1*", "3", "2"]);
});

test("no default flagged: first track counts as default", async () => {
  assert.deepEqual(await audioOrder(A("truehd", { ch: 8 }), A("ac3")), ["2*", "1"]);
  assert.deepEqual(await audioOrder(A("flac", { ch: 2 }), A("dts")), ["1*", "2"]);
});

test("commentary never first; rest keeps codec order", async () => {
  assert.deepEqual(
    await audioOrder(A("flac", { ch: 2, default: true }), A("dts"), A("ac3"), A("ac3", { ch: 2, title: "Commentary" })),
    ["1*", "3", "2", "4"],
  );
  assert.deepEqual(await audioOrder(A("ac3", { ch: 2, title: "Commentary", default: true }), A("flac", { ch: 2 }), A("dts")), ["2*", "3", "1"]);
});
