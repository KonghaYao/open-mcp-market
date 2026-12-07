import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineMcp, defineTool } from "@mcp-market/sdk";

const tool = defineTool({
  name: "ping",
  description: "ping",
  inputSchema: z.object({ text: z.string() }),
  handler: async ({ text }) => ({ content: [{ type: "text", text }] }),
});

const skills = {
  async list() {
    return { skills: [] };
  },
  async get() {
    return undefined;
  },
  async read() {
    return undefined;
  },
};

describe("sdk definition validation", () => {
  it("accepts a valid definition and keeps the tool schema", () => {
    const definition = defineMcp({
      name: "sample",
      description: "sample",
      requiredEnv: ["SAMPLE_TOKEN"],
      tools: [tool],
    });
    expect(definition.name).toBe("sample");
    expect(definition.requiredEnv).toEqual(["SAMPLE_TOKEN"]);
    expect(definition.tools[0]?.inputSchema).toBe(tool.inputSchema);
  });

  it("rejects an empty name", () => {
    expect(() =>
      defineMcp({
        name: "  ",
        tools: [tool],
      }),
    ).toThrow(/name must be a non-empty string/);
  });

  it("rejects a definition with neither tools nor skills", () => {
    expect(() => defineMcp({ name: "empty", tools: [] })).toThrow(
      /at least one tool or a skills source/,
    );
  });

  it("accepts a skills-only definition", () => {
    const definition = defineMcp({
      name: "skills-only",
      tools: [],
      skills,
    });
    expect(definition.tools).toEqual([]);
    expect(definition.skills).toBeDefined();
  });

  it("accepts a remote skills definition without a URL environment", () => {
    const definition = defineMcp({
      name: "remote-skills",
      tools: [],
      skills,
      skillsRemote: true,
    });
    expect(definition.skillsRemote).toBe(true);
    expect(definition.requiredEnv).toBeUndefined();
  });

  it("rejects a non-boolean skillsRemote", () => {
    expect(() =>
      defineMcp({
        name: "bad-remote",
        tools: [tool],
        skillsRemote: "yes" as never,
      }),
    ).toThrow(/skillsRemote/);
  });

  it("rejects duplicate tool names", () => {
    expect(() =>
      defineMcp({ name: "dupes", tools: [tool, tool] }),
    ).toThrow(/duplicate tool name/);
  });

  it("rejects a missing handler or schema", () => {
    expect(() =>
      defineMcp({
        name: "bad-handler",
        tools: [{ name: "x", inputSchema: z.object({}) } as any],
      }),
    ).toThrow(/handler function/);
    expect(() =>
      defineMcp({
        name: "bad-schema",
        tools: [{ name: "x", handler: async () => ({ content: [] }) } as any],
      }),
    ).toThrow(/inputSchema/);
  });

  it("rejects invalid requiredEnv entries", () => {
    expect(() =>
      defineMcp({
        name: "env",
        tools: [tool],
        requiredEnv: [""],
      }),
    ).toThrow(/requiredEnv/);
  });
});
