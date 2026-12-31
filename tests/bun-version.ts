// Loaded before every test (bunfig.toml). In older versions a connection now and then never says
// that it closed, and a test waits forever.
if (!Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
  console.error(`Runvo's tests need Bun 1.5 or newer, this is ${Bun.version}. Run "bun upgrade".`);
  process.exit(1);
}
