import { describe, expect, it } from "vitest";
import { inspectComposerInput, readInputBox, readSeatBeforePaste } from "../src/domain/session-transport.js";

describe("Codex 0.174.0 bordered composer at 80 columns", () => {
  const rule = "─".repeat(80);
  const pane = (text: string, top = rule) => [
    "  Worked for 1s • 1:55 PM", "", top, "› " + text, rule,
    "  11111111-1111-4111-8111-111111111111 · ~/Project/openrig-foundation-workspace/",
    "  teams/relay/lead · GPT-6.2-Sol high · Context 4% used · weekly 97% left",
    "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view",
  ].join("\n");
  const inspect = (screen: string, x = 2) => inspectComposerInput({
    screen, cursor: { x, y: 3, width: 80, height: 8 }, inMode: false,
  }, "codex");
  it("keeps the staged, submitted and busy states distinct", () => {
    const idle = pane("Ask Codex to do anything");
    expect(readSeatBeforePaste(idle, "codex")).toBe("idle");
    expect(readInputBox(pane("hello"), "codex", "hello")).toBe("exact");
    expect(readInputBox(idle, "codex", "hello", pane("hello"))).toBe("empty");
    expect(readSeatBeforePaste(idle.replace("  Worked for 1s • 1:55 PM", "• Working (1s • esc to interrupt)"), "codex")).not.toBe("idle");
  });
  it("allows shutdown only with a dim placeholder and preserves a literal draft", () => {
    expect(inspect(pane("\x1b[2mAsk Codex to do anything\x1b[0m")).state).toBe("empty");
    expect(inspect(pane("Ask Codex to do anything")).state).toBe("text");
    expect(inspect(pane("/exit"), 7)).toMatchObject({ state: "text", rows: ["/exit"] });
  });
  it.each(["", "───", rule.slice(1), "› quoted"])("rejects mismatched upper edge %s", top => {
    expect(inspect(pane("", top)).state).toBe("unknown");
    expect(readInputBox(pane("", top), "codex", "hello")).toBe("unrecognized");
  });
});
