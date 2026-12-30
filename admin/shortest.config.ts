import type { ShortestConfig } from "@antiwork/shortest";

export default {
  headless: true,
  baseUrl: "https://admin.waaiio.com",
  testPattern: "**/__shortest__/**/*.test.ts",
  ai: {
    provider: "anthropic",
    model: "claude-sonnet-5-6" as any,
  },
} satisfies ShortestConfig;
