import { buildRegistry } from "@mcp-market/compiler";

interface BuildOptions {
  filter?: string;
  serviceBaseUrl?: string;
}

function parseArgs(argv: string[]): BuildOptions {
  const options: BuildOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--filter") {
      const value = argv[index + 1];
      if (!value) throw new Error("--filter requires an MCP id");
      options.filter = value;
      index += 1;
    } else if (argument === "--service-base-url") {
      const value = argv[index + 1];
      if (!value) throw new Error("--service-base-url requires a URL");
      options.serviceBaseUrl = value;
      index += 1;
    } else if (argument === "--help" || argument === "-h") {
      console.log(
        "Usage: tsx scripts/build-registry.ts [--filter <id>] [--service-base-url <url>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

try {
  const options = parseArgs(process.argv.slice(2));
  // Netlify injects the deployment origin at build time. Baking it into the
  // skill clients keeps them working without any runtime URL variable.
  // Production must use the canonical site URL: DEPLOY_PRIME_URL is the
  // branch alias there. Previews and branch deploys need their own origin.
  const preview =
    process.env.CONTEXT === "deploy-preview" ||
    process.env.CONTEXT === "branch-deploy";
  const deployUrl =
    process.env.MCP_REGISTRY_PUBLIC_BASE_URL ??
    (preview
      ? process.env.DEPLOY_PRIME_URL ?? process.env.URL
      : process.env.URL ?? process.env.DEPLOY_PRIME_URL);
  const serviceBaseUrl = options.serviceBaseUrl ?? deployUrl;
  const result = await buildRegistry({
    rootDir: process.cwd(),
    ...(options.filter ? { filter: options.filter } : {}),
    ...(serviceBaseUrl ? { serviceBaseUrl } : {}),
  });
  console.log(`service base: ${result.serviceBaseUrl}`);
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
