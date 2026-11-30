import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chicago, chooseTrack, isoDate, renderTranscript, timestamp, youtubeId } from "./fetch.ts";

describe("fetch", () => {
  it("recognizes every YouTube link form", () => {
    for (const url of [
      "https://www.youtube.com/watch?v=zjkBMFhNj_g&t=754s",
      "https://youtu.be/zjkBMFhNj_g?si=abc",
      "https://m.youtube.com/watch?v=zjkBMFhNj_g",
      "https://www.youtube.com/shorts/zjkBMFhNj_g",
      "https://www.youtube.com/live/zjkBMFhNj_g",
    ]) assert.equal(youtubeId(url), "zjkBMFhNj_g", url);
    assert.equal(youtubeId("https://lalitm.com/post/git-history/"), null);
  });

  it("prefers uploaded captions in the video's language, then its original automatic track", () => {
    assert.deepEqual(chooseTrack("ko", ["en", "ko"], ["ko-orig"]), { language: "ko", auto: false });
    assert.deepEqual(chooseTrack("en", [], ["fr", "en", "en-orig"]), { language: "en-orig", auto: true });
    assert.equal(chooseTrack("en", ["live_chat"], []), null);
  });

  it("renders windows of speech under chapter headings", () => {
    const json3 = JSON.stringify({
      events: [
        { tStartMs: 0, segs: [{ utf8: "hello" }, { utf8: " everyone" }] },
        { tStartMs: 2000, aAppend: 1, segs: [{ utf8: "\n" }] },
        { tStartMs: 10_000, segs: [{ utf8: "welcome" }] },
        { tStartMs: 65_000, segs: [{ utf8: "first topic" }] },
        { tStartMs: 99_000, segs: [{ utf8: "more" }] },
      ],
    });
    assert.equal(
      renderTranscript(json3, [{ start: 60, title: "Topic" }], 30),
      "[0:00] hello everyone welcome\n\n### 1:00 Topic\n\n[1:05] first topic\n[1:39] more",
    );
  });

  it("writes Chicago entries with a clickable URL", () => {
    const base = { durationSeconds: null, accessed: "2026-11-30" };
    assert.equal(
      chicago({ ...base, kind: "article", title: "The git history command deserves more attention", author: "Lalit Maganti", site: "Lalit's Blog", published: "2026-03-05", url: "https://lalitm.com/post/git-history/" }),
      `Maganti, Lalit. "The git history command deserves more attention." *Lalit's Blog*, March 5, 2026. <https://lalitm.com/post/git-history/>.`,
    );
    assert.equal(
      chicago({ ...base, kind: "video", title: "But what is a neural network?", author: "3Blue1Brown", site: null, published: "2017-10-05", durationSeconds: 1131, url: "https://www.youtube.com/watch?v=aircAruvnKk" }),
      `3Blue1Brown. "But what is a neural network?" YouTube video, 18:51. October 5, 2017. <https://www.youtube.com/watch?v=aircAruvnKk>.`,
    );
    assert.equal(
      chicago({ ...base, kind: "article", title: "Notes", author: "Fernando Borretti", site: "Fernando Borretti", published: null, url: "https://x.test/n" }),
      `Borretti, Fernando. "Notes." Accessed November 30, 2026. <https://x.test/n>.`,
    );
  });

  it("formats timestamps and dates", () => {
    assert.equal(timestamp(754), "12:34");
    assert.equal(timestamp(3723), "1:02:03");
    assert.equal(isoDate("20231123"), "2023-11-23");
    assert.equal(isoDate("2023-04-10T00:00:00+10:00"), "2023-04-10");
  });
});
