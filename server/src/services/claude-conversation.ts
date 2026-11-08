// ADR-0235 · apakah percakapan claude `<uuid>` masih ada di disk? `claude --resume <uuid>` pada
// percakapan yang tak pernah menulis satu pesan pun (sesi dibuka lalu tak diketik) keluar dengan
// "No conversation found" dan pane langsung mati. Auto-resume memeriksanya dulu dan turun ke
// `--session-id` (UUID yang sama, percakapan baru) alih-alih melahirkan pane mati.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function claudeConversationExists(uuid: string, configDir?: string): boolean {
  if (!/^[0-9a-f-]{36}$/i.test(uuid)) return false;
  const projects = join(configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  try {
    return readdirSync(projects).some((slug) => existsSync(join(projects, slug, `${uuid}.jsonl`)));
  } catch {
    return false;
  }
}
