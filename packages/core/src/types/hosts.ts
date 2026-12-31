export const httpsHostname =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function gitLabHost(input: string): string | undefined {
  if (input !== input.trim()) return;
  const [name, port, ...extra] = input.toLowerCase().split(":");
  if (!name || !httpsHostname.test(name) || !name.includes(".") || extra.length) return;
  if (
    /\.(?:localhost|local|localdomain|internal|lan|home|test|invalid|onion|[0-9]+|0x[0-9a-f]+)$/.test(
      name,
    ) ||
    name.endsWith(".home.arpa")
  )
    return;
  if (port !== undefined && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)) return;
  return port && port !== "443" ? `${name}:${port}` : name;
}
