import fs from "node:fs";
import { describe, expect, it } from "vitest";
import {
  cleanParticipants,
  cleanSummaryMarkdown,
  meetingTitle,
  formatTranscript
} from "../src/format.js";
import { transcriptBlocks } from "../src/notion.js";

const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("cleanSummaryMarkdown (Zap steps 3–5)", () => {
  it("matches the Zap's summary layout block-for-block, with paired quotes", () => {
    const out = cleanSummaryMarkdown(fixture("sales-call-summary.raw.md"));
    expect(out.split("\n")).toEqual([
      "## Core Synopsis",
      expect.stringContaining("offering its “example tier” program ended quickly"),
      "## Call Deconstruction: A Synthetic Training Pitch",
      "### 1. The Opening",
      expect.stringContaining("Speaker 1, a relationship banker named Example Banker"),
      "### 2. The Rejection",
      expect.stringContaining("said, “I will use the example service later, thanks,” and"),
      "### 3. The Exit",
      "The fictional banker offered example contact details.",
      "## Next Move",
      "**@Example Banker (Speaker 1):**",
      "- [ ] Send a fictional example email - [TBD]"
    ]);
  });

  it("splits quoted speaker labels like the Zap's JavaScript step and keeps every quote", () => {
    const out = cleanSummaryMarkdown(fixture("catch-up-summary.raw.md"));
    expect(out).toContain("**Speaker 3:**\n> “The example session starts on Monday.”");
    expect(out).toContain("> “The exercise was, and I mean this, 'a useful fictional conversation.'”");
    expect(out).not.toMatch(/\n\s*\n/);
    expect(out.match(/\*\*Speaker 3:\*\*\n> /g)).toHaveLength(3);
  });

  it("drops the PLAUD NOTE banner, Plaud image embeds and dividers", () => {
    const raw = "PLAUD NOTE\n## Title\n![mind map](\n permanent/abc/img.png)\n\nText\n\n---\n\nMore (\"yes\") —\"no\"\n> **Label:**";
    expect(cleanSummaryMarkdown(raw)).toBe("## Title\nText\nMore (“yes”) —“no”\n**Label:**");
  });

  it("merges consecutive quote lines like the Zap, with list lines as the quote's children", () => {
    const raw = "> Date & Time: 2026-09-25 16:31:45\n> Location: [Insert Location]\n## Next\n- [ ] Follow up\n> AI Suggestions\n> The AI found:\n> 1. One\n> 2. Two";
    expect(cleanSummaryMarkdown(raw)).toBe(
      "> Date & Time: 2026-09-25 16:31:45<br>Location: [Insert Location]\n## Next\n- [ ] Follow up\n> AI Suggestions<br>The AI found:\n\t1. One\n\t2. Two"
    );
  });
});

describe("formatTranscript", () => {
  it("matches the Zap's `Speaker N HH:MM:SS` layout without merging turns", () => {
    const text = formatTranscript([
      { speaker: "Speaker 1", startMs: 1270, text: "Hello. Hey, how they going?" },
      { speaker: "Speaker 3", startMs: 50890, text: "Yeah, I'm, but uh," },
      { speaker: "Speaker 3", startMs: 60060, text: "In in my" },
      { speaker: "Sam", startMs: 3_725_000, text: "Bye." }
    ]);
    expect(text).toBe(
      "Speaker 1 00:00:01\nHello. Hey, how they going?\nSpeaker 3 00:00:51\nYeah, I'm, but uh,\nSpeaker 3 00:01:00\nIn in my\nSam 01:02:05\nBye."
    );
  });
});

describe("cleanParticipants / meetingTitle", () => {
  it("removes the owner, generic labels, commas and duplicates", () => {
    expect(cleanParticipants(["Alex Example", "Speaker 3", "Example Banker - Bank", "example banker - bank", "Smith, John", "alex example"], "Alex Example")).toEqual([
      "Example Banker - Bank",
      "Smith John"
    ]);
  });
  it("is Plaud's title with only the leading date removed (Alex Example, 2026-09-26)", () => {
    expect(meetingTitle("09-25 Casual Chat: Scheduling a Meet-Up with Alex Example")).toBe("Casual Chat: Scheduling a Meet-Up with Alex Example");
    expect(meetingTitle("Example Mentoring at Example Company")).toBe("Example Mentoring at Example Company");
    expect(meetingTitle("T1U2 CGM")).toBe("T1U2 CGM");
  });
});

describe("transcript page", () => {
  it("gives each speaker turn its own paragraph with a bold speaker line, and the words stay the same", () => {
    const text = "Ann 00:00:01\nHello there.\nBen Lee 00:00:05\nHi.";
    const blocks = transcriptBlocks(text, new Map([[0, "Ann 00:00:01"], [2, "Ben Lee 00:00:05"]])) as Array<{ paragraph: { rich_text: Array<{ text: { content: string }; annotations?: { bold?: boolean } }> } }>;
    expect(blocks).toHaveLength(2);
    expect(blocks[1].paragraph.rich_text.map((r) => [r.text.content, !!r.annotations?.bold])).toEqual([["Ben Lee 00:00:05", true], ["\nHi.", false]]);
    expect(blocks.map((b) => b.paragraph.rich_text.map((r) => r.text.content).join("")).join("\n")).toBe(text);
  });

  it("bolds only the recording's own speaker lines, and a long one still goes in a single request", () => {
    const names = Array.from({ length: 250 }, (_, i) => `Ann ${i}`);
    const text = names.map((h, i) => `${h}\nmeet at\n${names[i + 1] ?? "10:30:00"}`).join("\n");
    const headers = new Map(names.map((h, i) => [i * 3, h]));
    const blocks = transcriptBlocks(text, headers) as Array<{ paragraph: { rich_text: Array<{ text: { content: string }; annotations?: { bold?: boolean } }> } }>;
    expect(blocks.length).toBeLessThanOrEqual(100);
    expect(blocks.flatMap((b) => b.paragraph.rich_text).filter((r) => r.annotations?.bold)).toHaveLength(250);
  });
});
