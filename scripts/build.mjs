/** Transpile src/**\/*.ts to dist/ without bundling, plus declarations. */
const entrypoints = [...new Bun.Glob("src/**/*.ts").scanSync(".")]
  .filter((file) => !file.endsWith(".test.ts"))
  .map((file) => `./${file.replaceAll("\\", "/")}`);

function run(args) {
  const result = Bun.spawnSync(["bun", "build", ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    process.stderr.write(result.stderr);
    process.exit(result.exitCode);
  }
}

if (process.argv.includes("--watch")) {
  const child = Bun.spawn(
    ["bun", "build", "--no-bundle", "--dts", "--watch", "--target", "bun", "--outdir", "dist", "--root", "src", ...entrypoints],
    { stdout: "inherit", stderr: "inherit" },
  );
  process.exit(await child.exited);
}

run(["--no-bundle", "--dts", "--target", "bun", "--outdir", "dist", "--root", "src", ...entrypoints]);
const result = await Bun.build({
  entrypoints,
  outdir: "dist",
  root: "src",
  target: "bun",
  noBundle: true,
  sourcemap: "linked",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
