import { homedir } from "node:os";

function normalizeHomePrefix(home: string): string | undefined {
  const trimmed = home.replace(/[\\/]+$/u, "");
  return trimmed.length === 0 || /^[A-Za-z]:$/u.test(trimmed) ? undefined : trimmed;
}

export function shortenCwd(cwd: string | undefined, home: string = homedir()): string {
  if (cwd === undefined || cwd.length === 0) {
    return "";
  }
  const prefix = normalizeHomePrefix(home);
  if (prefix === undefined) {
    return cwd;
  }
  if (cwd === prefix) {
    return "~";
  }
  const tail = cwd.startsWith(prefix) ? cwd.slice(prefix.length) : "";
  return tail.startsWith("/") || tail.startsWith("\\") ? `~${tail}` : cwd;
}
