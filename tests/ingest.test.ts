import { describe, expect, it } from "vitest";
import { LLM_MAX_ATTEMPTS } from "../src/constants.js";
import { runIngest, type IngestDeps } from "../src/ingest.js";
import { LabelerPolicyHold, LlmError } from "../src/llm.js";
import { emptyState, type ProfileState } from "../src/state.js";
import { CARD_NUMBER_REPLACEMENT } from "../src/card.js";
import { SSN_REPLACEMENT } from "../src/ssn.js";
import { FakeLabeler, FakeNotion, FakePlaud } from "./fakes.js";

function deps(over: Partial<IngestDeps> = {}): IngestDeps & { plaud: FakePlaud; notion: FakeNotion; labeler: FakeLabeler; state: ProfileState; logs: string[] } {
  const logs: string[] = [];
  const d = {
    profile: "example",
    owner: "Alex Example",
    startAfter: new Date("2026-09-26T00:00:00Z"),
    plaud: new FakePlaud(),
    notion: new FakeNotion(),
    labeler: new FakeLabeler(),
    state: emptyState(),
    save: () => undefined,
    log: (m: string) => logs.push(m),
    now: () => new Date("2026-09-26T15:01:00Z"),
    logs,
    ...over
  };
  return d as never;
}

describe("runIngest", () => {
  it("writes a Summary then a Transcript row with identical title/participants/Recorded", async () => {
    const d = deps();
    d.plaud.add({ id: "of_1" });
    const r = await runIngest(d);
    expect(r.written).toHaveLength(1);
    const [s, t] = d.notion.rows;
    expect(s.types).toEqual(["Summary"]);
    expect(t.types).toEqual(["Transcript"]);
    for (const row of [s, t]) {
      expect(row.title).toBe("Recording of_1");
      expect(row.participants).toEqual(["Sam"]);
      expect(row.recorded).toBe("2026-09-26T14:50:00.000Z");
    }
    expect(t.body).toBe("Speaker 1 00:00:00\nHello there.");
    expect(d.state.files.of_1.status).toBe("done");
  });

  it("ignores recordings uploaded before startAfter (the Zap already wrote them)", async () => {
    const d = deps();
    d.plaud.add({ id: "old", createdAt: new Date("2026-09-25T20:02:25Z"), startAt: new Date("2026-09-25T20:00:25Z") });
    d.plaud.add({ id: "new" });
    await runIngest(d);
    expect(d.notion.rows.map((r) => r.types[0])).toEqual(["Summary", "Transcript"]);
    expect(d.state.files.old.status).toBe("baseline");
  });

  it("waits while Plaud is still generating the summary, then writes once ready", async () => {
    const d = deps();
    d.plaud.add({ id: "of_1", summaryMarkdown: null });
    let r = await runIngest(d);
    expect(r.pending).toBe(1);
    expect(d.notion.rows).toHaveLength(0);
    d.plaud.recordings.get("of_1")!.summaryMarkdown = "## Core Synopsis\nDone now.";
    r = await runIngest(d);
    expect(r.written).toHaveLength(1);
    expect(d.notion.rows).toHaveLength(2);
    expect(d.labeler.calls).toHaveLength(1);
  });

  it("does not reprocess finished recordings on later polls", async () => {
    const d = deps();
    d.plaud.add({ id: "of_1" });
    await runIngest(d);
    await runIngest(d);
    expect(d.notion.rows).toHaveLength(2);
    expect(d.labeler.calls).toHaveLength(1);
  });

  it("redacts SSNs before the labeler or Notion ever see the text", async () => {
    const d = deps();
    d.plaud.add({
      id: "of_1",
      summaryMarkdown: "## Background\nIdentity verified (last four digits of SSN: 0000).",
      segments: [
        { speaker: "Speaker 2", startMs: 1000, text: "What are the last four digits of your social security number?" },
        { speaker: "Speaker 1", startMs: 5000, text: "zero zero zero zero." }
      ]
    });
    await runIngest(d);
    const everything = JSON.stringify([d.labeler.calls, d.notion.rows]);
    expect(everything).not.toContain("0000");
    expect(everything).not.toMatch(/zero zero zero zero/i);
    expect(d.notion.rows[1].body).toContain(`Speaker 1 00:00:05\n${SSN_REPLACEMENT}.`);
    expect(d.state.files.of_1.ssnRedactions).toBe(2);
  });

  it("redacts card numbers before the labeler or Notion ever see the text", async () => {
    const d = deps();
    d.plaud.add({
      id: "of_1",
      name: "09-30 Cash advance on Visa ending 1111",
      summaryMarkdown: "## Background\n- The customer's full credit card number is 4111 1111 1111 1111.",
      segments: [
        { speaker: "Speaker 2", startMs: 1000, text: "Do you have your credit card number?" },
        { speaker: "Speaker 1", startMs: 5000, text: "Yes, it is four one one one one one one one one one one one one one one one." }
      ]
    });
    await runIngest(d);
    const everything = JSON.stringify([d.labeler.calls, d.notion.rows]);
    expect(everything).not.toContain("1111");
    expect(everything).not.toMatch(/four one one one/i);
    expect(d.notion.rows[1].body).toContain(`Speaker 1 00:00:05\nYes, it is ${CARD_NUMBER_REPLACEMENT}.`);
    expect(d.state.files.of_1.cardRedactions).toBe(3);
    expect(d.state.files.of_1.ssnRedactions).toBe(0);
  });

  it("finishes a half-written recording without duplicating the Summary", async () => {
    const d = deps();
    d.plaud.add({ id: "of_1" });
    d.notion.failNextCreate = "transcript";
    let r = await runIngest(d);
    expect(r.errors).toHaveLength(1);
    expect(d.notion.rows.map((x) => x.types[0])).toEqual(["Summary"]);
    r = await runIngest(d);
    expect(d.notion.rows.map((x) => x.types[0])).toEqual(["Summary", "Transcript"]);
    expect(d.labeler.calls).toHaveLength(1);
  });

  it("recovers when a create secretly succeeded but state was lost (same minute+type+title)", async () => {
    const d = deps();
    d.plaud.add({ id: "of_1" });
    await runIngest(d);
    const f = d.state.files.of_1;
    f.status = "pending";
    delete f.summaryPageId;
    delete f.transcriptPageId;
    await runIngest(d);
    expect(d.notion.rows).toHaveLength(2);
  });

  it("writes two different recordings that start in the same minute", async () => {
    const d = deps();
    d.plaud.add({ id: "a", name: "09-26 Call One", startAt: new Date("2026-09-26T14:50:05Z"), createdAt: new Date("2026-09-26T15:00:00Z") });
    d.plaud.add({ id: "b", name: "09-26 Call Two", startAt: new Date("2026-09-26T14:50:40Z"), createdAt: new Date("2026-09-26T15:00:30Z") });
    await runIngest(d);
    expect(d.notion.rows.map((r) => `${r.types[0]}:${r.title}`)).toEqual([
      "Summary:Call One",
      "Transcript:Call One",
      "Summary:Call Two",
      "Transcript:Call Two"
    ]);
  });

  it("retries participant labeling, then writes with no participants so the recording is never lost", async () => {
    const d = deps();
    d.plaud.add({ id: "of_1", name: "09-26 Budget Review With Jim" });
    d.labeler.failures = 99;
    for (let i = 1; i < LLM_MAX_ATTEMPTS; i++) {
      const r = await runIngest(d);
      expect(r.pending).toBe(1);
      expect(d.notion.rows).toHaveLength(0);
    }
    await runIngest(d);
    expect(d.notion.rows.map((r) => r.title)).toEqual(["Budget Review With Jim", "Budget Review With Jim"]);
    expect(d.state.files.of_1.labelSource).toBe("fallback");
  });

  it("a Claude subscription usage limit leaves the note waiting without spending a labeling attempt", async () => {
    const d = deps();
    d.plaud.add({ id: "of_1", name: "09-26 Budget Review With Jim" });
    const limited = new LlmError("Claude subscription usage limit", true, true);
    let limitedCalls = 0;
    d.labeler.label = async () => {
      limitedCalls++;
      throw limited;
    };
    for (let i = 0; i < LLM_MAX_ATTEMPTS + 2; i++) {
      const r = await runIngest(d);
      expect(r.pending).toBe(1);
    }
    expect(limitedCalls).toBe(LLM_MAX_ATTEMPTS + 2);
    expect(d.notion.rows).toHaveLength(0);
    expect(d.state.files.of_1.llmAttempts).toBe(0);
    expect(d.state.files.of_1.status).toBe("pending");
    expect(d.logs.join("\n")).toMatch(/usage limit/);
    d.labeler.label = FakeLabeler.prototype.label.bind(d.labeler);
    await runIngest(d);
    expect(d.notion.rows.map((r) => r.title)).toEqual(["Budget Review With Jim", "Budget Review With Jim"]);
    expect(d.state.files.of_1.labelSource).toBe("llm");
  });

  it("one usage limit ends the cycle: the other waiting notes are not labeled until the next cycle", async () => {
    const d = deps();
    for (const id of ["of_1", "of_2", "of_3"]) d.plaud.add({ id, name: `09-26 Budget Review ${id}` });
    let calls = 0;
    d.labeler.label = async () => {
      calls++;
      throw new LlmError("Claude subscription usage limit", true, true);
    };
    const r = await runIngest(d);
    expect(calls).toBe(1);
    expect(r.pending).toBe(3);
    expect(r.errors).toEqual([]);
    expect(d.logs.filter((line) => /usage limit/.test(line))).toHaveLength(1);
    expect(Object.values(d.state.files).every((f) => f.status === "pending" && f.llmAttempts === 0)).toBe(true);
    d.labeler.label = FakeLabeler.prototype.label.bind(d.labeler);
    const next = await runIngest(d);
    expect(next.written).toHaveLength(3);
  });

  it("a policy hold before a label ends the cycle with every note pending and no label or attempt spent", async () => {
    const holds: string[] = [];
    const d = deps({ beforeLabel: () => { holds.push("checked"); throw new LabelerPolicyHold("Claude billing policy changed during the poll; notes wait for the next cycle"); } });
    for (const id of ["of_1", "of_2"]) d.plaud.add({ id, name: `09-26 Budget Review ${id}` });
    const r = await runIngest(d);
    expect(holds).toEqual(["checked"]);
    expect(d.labeler.calls).toHaveLength(0);
    expect(r.pending).toBe(2);
    expect(r.errors).toEqual([]);
    expect(Object.values(d.state.files).every((f) => f.status === "pending" && f.llmAttempts === 0)).toBe(true);
    expect(d.logs.join("\n")).toMatch(/billing policy changed during the poll/);
    expect(d.logs.join("\n")).not.toMatch(/usage limit/);
    expect(d.notion.rows).toHaveLength(0);
    d.beforeLabel = () => undefined;
    expect((await runIngest(d)).written).toHaveLength(2);
  });

  it("checks the policy before each label, not once per poll", async () => {
    let checks = 0;
    const d = deps({ beforeLabel: () => { checks++; if (checks === 2) throw new LabelerPolicyHold("changed"); } });
    for (const id of ["of_1", "of_2", "of_3"]) d.plaud.add({ id, name: `09-26 Budget Review ${id}` });
    const r = await runIngest(d);
    expect(checks).toBe(2);
    expect(d.labeler.calls).toHaveLength(1);
    expect(r.written).toHaveLength(1);
    expect(r.pending).toBe(2);
  });

  it("dry run writes nothing", async () => {
    const d = deps({ dryRun: true });
    d.plaud.add({ id: "of_1" });
    const r = await runIngest(d);
    expect(r.written).toHaveLength(1);
    expect(d.notion.rows).toHaveLength(0);
  });

  it("deep scan finds an offline recording uploaded late (old start, new upload)", async () => {
    const d = deps();
    for (let i = 0; i < 25; i++) {
      d.plaud.add({
        id: `recent${i}`,
        startAt: new Date(Date.parse("2026-09-26T14:00:00Z") - i * 60_000),
        createdAt: new Date("2026-09-25T10:00:00Z")
      });
    }
    d.plaud.add({ id: "late", startAt: new Date("2026-09-24T09:00:00Z"), createdAt: new Date("2026-09-26T14:59:00Z") });
    expect((await runIngest(d)).written).toHaveLength(0);
    expect((await runIngest(d, { deep: true })).written.map((w) => w.id)).toEqual(["late"]);
  });
});

describe("cutover snapshot and late summaries", () => {
  it("never writes recordings finished before cutover, but writes an old one whose summary arrives later", async () => {
    const d = deps();
    d.plaud.add({ id: "zap-era", createdAt: new Date("2026-09-20T10:00:00Z"), startAt: new Date("2026-09-20T09:00:00Z") });
    d.plaud.add({ id: "old-no-summary", createdAt: new Date("2026-09-15T21:20:00Z"), startAt: new Date("2026-09-15T21:13:00Z"), summaryMarkdown: null });
    await runIngest(d);
    expect(d.state.files["zap-era"].status).toBe("baseline");
    expect(d.state.files["old-no-summary"]).toMatchObject({ status: "pending", slow: true });
    expect(d.notion.rows).toHaveLength(0);
    d.plaud.recordings.get("old-no-summary")!.summaryMarkdown = "## Core Synopsis\nGenerated later.";
    expect((await runIngest(d)).written).toHaveLength(0);
    expect((await runIngest(d, { deep: true })).written.map((w) => w.id)).toEqual(["old-no-summary"]);
    expect(d.notion.rows.map((r) => r.recorded)).toEqual(["2026-09-15T21:13:00.000Z", "2026-09-15T21:13:00.000Z"]);
  });

  it("keeps watching a new recording past 48h instead of giving up", async () => {
    let now = new Date("2026-09-26T15:01:00Z");
    const d = deps({ now: () => now });
    d.plaud.add({ id: "slow", summaryMarkdown: null });
    await runIngest(d);
    now = new Date("2026-09-29T15:01:00Z");
    await runIngest(d);
    expect(d.state.files.slow).toMatchObject({ status: "pending", slow: true });
    d.plaud.recordings.get("slow")!.summaryMarkdown = "## Core Synopsis\nFinally.";
    expect((await runIngest(d, { deep: true })).written).toHaveLength(1);
  });
});
