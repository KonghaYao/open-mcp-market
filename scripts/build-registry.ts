import { buildRegistry } from "@mcp-market/compiler";

function parseArgs(argv: string[]): { filter?: string } {
  const options: { filter?: string } = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--filter") {
      const value = argv[index + 1];
      if (!value) throw new Error("--filter requires an MCP id");
      options.filter = value;
      index += 1;
    } else if (argument === "--help" || argument === "-h") {
      console.log("Usage: tsx scripts/build-registry.ts [--filter <id>]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

try {
  const options = parseArgs(process.argv.slice(2));
  const result = await buildRegistry({
    rootDir: process.cwd(),
    ...(options.filter ? { filter: options.filter } : {}),
  });
  for (const build of result.builds) {
    console.log(`built ${build.packageName}@${build.version}`);
    console.log(`  tarball:   ${build.tarballPath}`);
    console.log(`  packument: ${build.packumentPath}`);
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`build:registry failed: ${message}`);
  process.exit(1);
}
