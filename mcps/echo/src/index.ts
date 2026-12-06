import { defineMcp, defineTool } from "@mcp-market/sdk";
import { z } from "zod";

export default defineMcp({
  name: "echo",
  description: "最小示例",
  tools: [
    defineTool({
      name: "echo",
      description: "回显输入文本",
      inputSchema: z.object({ text: z.string() }),
      handler: async ({ text }) => ({ content: [{ type: "text", text }] }),
    }),
  ],
});
