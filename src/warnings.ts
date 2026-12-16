/**
 * Imported first by the CLI. Silences one harmless deprecation from a
 * dependency (node-fetch → whatwg-url → node:punycode, DEP0040) that Node 22
 * would otherwise print on every run. Every other warning is left alone.
 */
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const opt = rest[0];
  const code = typeof opt === "object" && opt ? (opt as { code?: string }).code : rest[1];
  if (code === "DEP0040") return;
  return (emitWarning as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;
