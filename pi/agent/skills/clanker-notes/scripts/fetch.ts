#!/usr/bin/env node
/**
 * Extracts a Source's content for clanker-notes, without a model: YouTube captions through yt-dlp, articles through
 * the user's real browser (browse) and defuddle. Writes the content to a temporary Markdown file and prints one JSON
 * object with its path and the Source's metadata. On failure it prints `{ "error": ..., "message": ... }` and exits 1.
 *
 *   node fetch.ts <url>             a YouTube video or an article
 *   node fetch.ts tab               the tab the user lent to browse with its toolbar button
 *   node fetch.ts <url> --handoff   hand the page to the user first (a login wall), then read it
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";

/** What the script prints on success. */
export type Fetched = {
  readonly kind: "video" | "article";
  readonly url: string;
  readonly title: string;
  readonly author: string | null;
  readonly published: string | null;
  readonly durationSeconds: number | null;
  readonly words: number;
  /** The Chicago notes-and-bibliography entry, for the note's `[^1]`. */
  readonly citation: string;
  /** The extracted content: an article as Markdown, or a video's description, chapters and timestamped transcript. */
  readonly contentPath: string;
};

/** An expected failure, reported to the agent as JSON. */
export class FetchError extends Error {
  readonly tag: "BadUrl" | "Missing" | "CommandFailed" | "NoCaptions" | "TooShort" | "NoLentTab";

  constructor(tag: FetchError["tag"], message: string) {
    super(message);
    this.tag = tag;
  }
}

const MIN_ARTICLE_WORDS = 150;
const MARKER = "CLANKER_RESULT ";
const OUT_DIR = join(tmpdir(), "clanker-notes");

// ── Pure parts ──────────────────────────────────────────────────────────────

/**
 * The YouTube video id of a watch, youtu.be, shorts, live or embed URL.
 *
 * @param input - A URL.
 * @returns The 11-character id, or null for anything that isn't a YouTube video.
 */
export function youtubeId(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  const parts = url.pathname.split("/").filter((p) => p !== "");
  const id =
    host === "youtu.be"
      ? parts[0]
      : host === "youtube.com" || host === "youtube-nocookie.com"
        ? parts[0] === "watch"
          ? url.searchParams.get("v")
          : ["shorts", "live", "embed", "v"].includes(parts[0] ?? "")
            ? parts[1]
            : undefined
        : undefined;
  return id !== undefined && id !== null && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

/**
 * Pick the caption track closest to what was said: uploaded captions in the video's language, then its original
 * automatic track (YouTube also lists machine translations as automatic captions).
 *
 * @param language - The video's language, if known.
 * @param manual - Languages with uploaded captions.
 * @param auto - Languages with automatic captions.
 * @returns The language and kind to download, or null when there are none.
 */
export function chooseTrack(
  language: string | null,
  manual: ReadonlyArray<string>,
  auto: ReadonlyArray<string>,
): { readonly language: string; readonly auto: boolean } | null {
  const uploaded = manual.filter((l) => l !== "live_chat");
  const base = (l: string) => l.toLowerCase().split(/[-_]/)[0] ?? l;
  const original = language === null ? null : base(language);
  const manualPick =
    (original === null ? undefined : uploaded.find((l) => base(l) === original)) ??
    (uploaded.length === 1 ? uploaded[0] : undefined) ??
    uploaded.find((l) => base(l) === "en");
  if (manualPick !== undefined) return { language: manualPick, auto: false };
  const autoPick =
    (original === null ? undefined : (auto.find((l) => l === `${original}-orig`) ?? auto.find((l) => l === original))) ??
    auto.find((l) => l.endsWith("-orig")) ??
    auto.find((l) => l === "en") ??
    auto[0];
  if (autoPick !== undefined) return { language: autoPick, auto: true };
  return uploaded[0] === undefined ? null : { language: uploaded[0], auto: false };
}

/**
 * Turn a YouTube json3 caption file into a transcript: `### m:ss Chapter` headings and one `[m:ss] text` line per
 * `windowSeconds` of speech.
 *
 * @param json3 - The caption file's contents.
 * @param chapters - The video's chapters, possibly none.
 * @param windowSeconds - How much speech one line holds.
 * @returns The transcript, empty when the file has no text.
 */
export function renderTranscript(
  json3: string,
  chapters: ReadonlyArray<{ readonly start: number; readonly title: string }>,
  windowSeconds: number,
): string {
  const data: unknown = JSON.parse(json3);
  const events = typeof data === "object" && data !== null && "events" in data && Array.isArray(data.events) ? data.events : [];
  const cues: Array<{ start: number; text: string }> = [];
  for (const e of events) {
    if (typeof e !== "object" || e === null || !("tStartMs" in e) || typeof e.tStartMs !== "number" || !("segs" in e) || !Array.isArray(e.segs)) continue;
    const text = e.segs
      .map((s: unknown) => (typeof s === "object" && s !== null && "utf8" in s && typeof s.utf8 === "string" ? s.utf8 : ""))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
    if (text !== "") cues.push({ start: Math.floor(e.tStartMs / 1000), text });
  }
  cues.sort((a, b) => a.start - b.start);

  const pending = [...chapters].sort((a, b) => a.start - b.start);
  const lines: string[] = [];
  let lineStart: number | null = null;
  let words: string[] = [];
  const flush = () => {
    if (lineStart !== null && words.length > 0) lines.push(`[${timestamp(lineStart)}] ${words.join(" ")}`);
    lineStart = null;
    words = [];
  };
  for (const cue of cues) {
    if (pending[0] !== undefined && cue.start >= pending[0].start) {
      flush();
      while (pending[0] !== undefined && cue.start >= pending[0].start) {
        const chapter = pending.shift();
        if (chapter !== undefined) lines.push("", `### ${timestamp(chapter.start)} ${chapter.title}`, "");
      }
    }
    if (lineStart !== null && cue.start - lineStart >= windowSeconds) flush();
    lineStart ??= cue.start;
    words.push(cue.text);
  }
  flush();
  return lines.join("\n").trim();
}

/**
 * Seconds as YouTube writes them: `m:ss`, or `h:mm:ss` from an hour.
 *
 * @param totalSeconds - Seconds.
 * @returns The timestamp.
 */
export function timestamp(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * Turn yt-dlp's `YYYYMMDD` or an ISO timestamp into `YYYY-MM-DD`.
 *
 * @param input - The date text, or null.
 * @returns The ISO date, or null when there is none.
 */
export function isoDate(input: string | null): string | null {
  if (input === null) return null;
  const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(input.trim());
  return m === null ? null : `${m[1]}-${m[2]}-${m[3]}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
const ORGANIZATION_WORDS = new Set(["inc", "llc", "ltd", "co", "corp", "labs", "lab", "news", "tv", "channel", "podcast", "show", "studio", "studios", "university", "institute", "foundation", "academy", "media", "group", "official", "network", "club", "school", "team", "the", "blog", "magazine", "times", "press"]);

/** What a Chicago bibliography entry needs. */
export type CitationInput = {
  readonly kind: "video" | "article";
  readonly title: string;
  /** The author, or a video's channel. */
  readonly author: string | null;
  /** An article's site; ignored for videos. */
  readonly site: string | null;
  /** `YYYY-MM-DD`, or null. */
  readonly published: string | null;
  readonly durationSeconds: number | null;
  /** `YYYY-MM-DD`, used when there is no publication date. */
  readonly accessed: string;
  readonly url: string;
};

/**
 * A Chicago notes-and-bibliography entry. A name is inverted ("Maganti, Lalit") only when it looks like a person's;
 * channel and organization names stay as they are. The URL is an autolink so it stays clickable in Obsidian.
 *
 * @param input - The Source's details.
 * @returns The entry in Markdown.
 */
export function chicago(input: CitationInput): string {
  const parts: string[] = [];
  const names = input.author === null ? [] : input.author.split(/\s*(?:,|;|\band\b|&)\s*/i).filter((n) => n.trim() !== "");
  if (names.length > 0) parts.push(sentence(joinNames(names)));
  parts.push(`"${sentence(input.title.trim())}"`);
  const date = longDate(input.published);
  if (input.kind === "video") {
    parts.push(`YouTube video${input.durationSeconds === null ? "" : `, ${timestamp(input.durationSeconds)}`}.`);
    if (date !== null) parts.push(`${date}.`);
  } else {
    // A personal blog often names itself after its author; Chicago doesn't repeat the name.
    const site = input.site === null || input.site.trim() === "" || input.site.trim().toLowerCase() === input.author?.trim().toLowerCase() ? null : `*${input.site.trim()}*`;
    if (site !== null) parts.push(date === null ? `${site}.` : `${site}, ${date}.`);
    else if (date !== null) parts.push(`${date}.`);
  }
  if (date === null) parts.push(`Accessed ${longDate(input.accessed) ?? input.accessed}.`);
  parts.push(`<${input.url}>.`);
  return parts.join(" ");
}

function joinNames(names: ReadonlyArray<string>): string {
  const [first, ...rest] = names.map((n) => n.trim());
  if (first === undefined) return "";
  const tokens = first.split(/\s+/);
  const personal =
    tokens.length >= 2 &&
    tokens.length <= 3 &&
    tokens.every((t) => /^\p{Lu}[\p{L}'’.-]*$/u.test(t) && t !== t.toUpperCase()) &&
    !tokens.some((t) => ORGANIZATION_WORDS.has(t.toLowerCase()));
  const lead = personal ? `${tokens[tokens.length - 1]}, ${tokens.slice(0, -1).join(" ")}` : first;
  if (rest.length === 0) return lead;
  if (rest.length === 1) return `${lead}, and ${rest[0]}`;
  return `${lead}, ${rest.slice(0, -1).join(", ")}, and ${rest[rest.length - 1]}`;
}

function longDate(iso: string | null): string | null {
  const m = iso === null ? null : /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (m === null) return null;
  return `${MONTHS[Number(m[2]) - 1] ?? "?"} ${Number(m[3])}, ${m[1]}`;
}

function sentence(text: string): string {
  return /[.?!]["”’)]?$/.test(text) ? text : `${text}.`;
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ── Commands ────────────────────────────────────────────────────────────────

function run(program: string, args: ReadonlyArray<string>, install: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(program, [...args], { timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error === null) return resolve(stdout);
      if ("code" in error && error.code === "ENOENT") return reject(new FetchError("Missing", `${program} isn't installed. Install it with: ${install}`));
      reject(new FetchError("CommandFailed", `${program} failed: ${`${stdout}\n${stderr}`.trim().slice(-1500)}`));
    });
  });
}

const YT_DLP = "brew install yt-dlp";
const BROWSE = "curl -fsSL https://opencode.ai/browse/install | bash, then add the browse extension to Chrome";

async function fetchVideo(id: string): Promise<Fetched> {
  const url = `https://www.youtube.com/watch?v=${id}`;
  const info: Record<string, unknown> = JSON.parse(await run("yt-dlp", ["-J", "--skip-download", "--no-playlist", "--no-warnings", url], YT_DLP, 120_000));
  const text = (key: string) => (typeof info[key] === "string" && info[key] !== "" ? info[key] : null);
  const keys = (key: string) => (typeof info[key] === "object" && info[key] !== null ? Object.keys(info[key]) : []);
  const track = chooseTrack(text("language"), keys("subtitles"), keys("automatic_captions"));
  if (track === null) throw new FetchError("NoCaptions", `${url} has no captions, so there's no transcript to work from.`);

  const dir = await mkdtemp(join(tmpdir(), "clanker-captions-"));
  let json3: string;
  try {
    await run(
      "yt-dlp",
      ["--skip-download", "--no-playlist", "--no-warnings", track.auto ? "--write-auto-subs" : "--write-subs", "--sub-langs", track.language, "--sub-format", "json3", "-o", join(dir, "%(id)s.%(ext)s"), url],
      YT_DLP,
      180_000,
    );
    const file = (await readdir(dir)).find((f) => f.endsWith(".json3"));
    if (file === undefined) throw new FetchError("NoCaptions", `yt-dlp found no ${track.language} captions for ${url}.`);
    json3 = await readFile(join(dir, file), "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const chapters = Array.isArray(info["chapters"])
    ? info["chapters"].flatMap((c: unknown) =>
        typeof c === "object" && c !== null && "start_time" in c && typeof c.start_time === "number" && "title" in c && typeof c.title === "string" ? [{ start: c.start_time, title: c.title }] : [],
      )
    : [];
  const transcript = renderTranscript(json3, chapters, 30);
  if (transcript === "") throw new FetchError("NoCaptions", `The ${track.language} captions for ${url} are empty.`);

  const title = text("title") ?? url;
  const author = text("channel") ?? text("uploader");
  const duration = typeof info["duration"] === "number" ? info["duration"] : null;
  const header = [
    `# ${title}`,
    "",
    `Channel: ${author ?? "unknown"} · Published: ${isoDate(text("upload_date")) ?? "unknown"} · Length: ${duration === null ? "unknown" : timestamp(duration)} · Captions: ${track.language} (${track.auto ? "automatic" : "uploaded"})`,
    "",
    "## Chapters",
    "",
    chapters.length === 0 ? "(none)" : chapters.map((c) => `- ${timestamp(c.start)} ${c.title}`).join("\n"),
    "",
    "## Description",
    "",
    text("description") ?? "(none)",
    "",
    "## Transcript",
    "",
    transcript,
  ].join("\n");
  const published = isoDate(text("upload_date"));
  return {
    kind: "video",
    url,
    title,
    author,
    published,
    durationSeconds: duration,
    words: transcript.split(/\s+/).length,
    citation: chicago({ kind: "video", title, author, site: null, published, durationSeconds: duration, accessed: today(), url }),
    contentPath: await save(`youtube-${id}`, header),
  };
}

/** Runs a browse `execute` script and returns the tab it ended in and the value it returned after MARKER. */
async function browse(code: string, tab: number | null): Promise<{ tab: number | null; value: unknown }> {
  const args = { code, timeoutMs: 120_000, ...(tab === null ? {} : { tab }) };
  // A handoff pauses execute's own timeout while the user acts, so allow the process much longer.
  const out = await run("browse", ["execute", "--json", JSON.stringify(args)], BROWSE, 30 * 60_000);
  const line = out.split("\n").find((l) => l.startsWith(MARKER));
  if (line === undefined) throw new FetchError("CommandFailed", `browse returned no result: ${out.trim().slice(-1500)}`);
  const tabLine = /^tab: (\d+)/m.exec(out);
  return { tab: tabLine === null ? tab : Number(tabLine[1]), value: JSON.parse(line.slice(MARKER.length)) };
}

async function readTab(tab: number | null, url: string | null, handoff: boolean): Promise<{ tab: number; url: string; html: string }> {
  const code = [
    url === null ? "" : `await browse.navigate({ url: ${JSON.stringify(url)}, group: "clanker-notes", waitUntil: "load", timeout: 45000 });\nawait page.waitForTimeout(1500);`,
    handoff ? `await handoff("The agent can't read the full article. Log in, dismiss any wall or expand the text, then click Continue.");` : "",
    `const path = await files.write("clanker-page-" + Date.now() + ".html", await page.content());`,
    `return ${JSON.stringify(MARKER)} + JSON.stringify({ url: page.url(), path });`,
  ].join("\n");
  const result = await browse(code, tab);
  const value = result.value;
  if (result.tab === null || typeof value !== "object" || value === null || !("path" in value) || typeof value.path !== "string" || !("url" in value) || typeof value.url !== "string") {
    throw new FetchError("CommandFailed", `browse returned an unexpected result: ${JSON.stringify(value)}`);
  }
  const html = await readFile(value.path, "utf8");
  await rm(value.path, { force: true });
  return { tab: result.tab, url: value.url, html };
}

async function lentTab(): Promise<{ tab: number; url: string }> {
  const listed: unknown = JSON.parse(await run("browse", ["tabs"], BROWSE, 30_000));
  const tabs = typeof listed === "object" && listed !== null && "tabs" in listed && Array.isArray(listed.tabs) ? listed.tabs : [];
  const lent = tabs.filter(
    (t: unknown): t is { tab: number; url: string } =>
      typeof t === "object" && t !== null && "lent" in t && t.lent === true && "tab" in t && typeof t.tab === "number" && "url" in t && typeof t.url === "string",
  );
  if (lent.length !== 1 || lent[0] === undefined) {
    throw new FetchError("NoLentTab", lent.length === 0 ? "No tab is lent to browse. Click browse's toolbar button on the tab (the badge shows ON)." : `${lent.length} tabs are lent to browse; take back all but one.`);
  }
  return lent[0];
}

async function fetchArticle(url: string | null, lent: number | null, handoff: boolean): Promise<Fetched> {
  let page = await readTab(lent, url, handoff);
  try {
    let article = await extract(page.html, page.url);
    if (article.wordCount < MIN_ARTICLE_WORDS && !handoff) {
      page = await readTab(page.tab, null, true);
      article = await extract(page.html, page.url);
    }
    if (article.wordCount < MIN_ARTICLE_WORDS) {
      throw new FetchError("TooShort", `Only ${article.wordCount} words could be read from ${page.url}; it looks blocked or isn't an article.`);
    }
    const nonEmpty = (v: string | undefined) => (v === undefined || v.trim() === "" ? null : v.trim());
    const title = nonEmpty(article.title) ?? page.url;
    const author = nonEmpty(article.author);
    const published = isoDate(nonEmpty(article.published));
    const site = nonEmpty(article.site) ?? nonEmpty(article.domain);
    const body = [`# ${title}`, "", `Author: ${author ?? "unknown"} · Site: ${site ?? "unknown"} · Published: ${published ?? "unknown"}`, "", article.content.trim()].join("\n");
    const citation = chicago({ kind: "article", title, author, site, published, durationSeconds: null, accessed: today(), url: page.url });
    return { kind: "article", url: page.url, title, author, published, durationSeconds: null, words: article.wordCount, citation, contentPath: await save(`article-${Date.now()}`, body) };
  } finally {
    // A tab the script opened is closed; a lent tab stays with the user.
    if (lent === null) await run("browse", ["tabs", "close", "--tab", String(page.tab)], BROWSE, 30_000).catch(() => undefined);
  }
}

async function extract(html: string, url: string) {
  const { document } = parseHTML(html);
  const result = await Defuddle(document, url, { markdown: true });
  const words = result.wordCount > 0 ? result.wordCount : result.content.split(/\s+/).filter((w) => w !== "").length;
  return { ...result, wordCount: words };
}

async function save(name: string, content: string): Promise<string> {
  await mkdir(OUT_DIR, { recursive: true });
  const path = join(OUT_DIR, `${name}.md`);
  await writeFile(path, `${content}\n`);
  return path;
}

async function main(args: ReadonlyArray<string>): Promise<number> {
  const handoff = args.includes("--handoff");
  const target = args.find((a) => !a.startsWith("--"));
  if (target === undefined) {
    process.stderr.write("usage: node fetch.ts <url | tab> [--handoff]\n");
    return 2;
  }
  try {
    let fetched: Fetched;
    if (target === "tab") {
      const lent = await lentTab();
      const id = youtubeId(lent.url);
      fetched = id === null ? await fetchArticle(null, lent.tab, handoff) : await fetchVideo(id);
    } else {
      if (!/^https?:\/\//i.test(target)) throw new FetchError("BadUrl", `Not an http(s) URL: ${target}`);
      const id = youtubeId(target);
      fetched = id === null ? await fetchArticle(target, null, handoff) : await fetchVideo(id);
    }
    process.stdout.write(`${JSON.stringify(fetched, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof FetchError)) throw error;
    process.stdout.write(`${JSON.stringify({ error: error.tag, message: error.message }, null, 2)}\n`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
