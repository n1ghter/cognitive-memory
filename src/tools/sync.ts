import { describeOtherNotes } from '../notes_folder.js';
import { executeMemoryExport } from './export.js';
import { executeMemoryImport } from './import.js';
import { type CheckRefDriftResult, executeCheckRefDrift } from './obsidian_bridge.js';

interface SyncArgs {
  vaultPath?: string;
  /** Optional root directory for resolving zero-copy `metadata.ref` pointers during drift check. */
  vaultRoot?: string;
  /** When true, also runs deterministic SHA-256 drift detection on zero-copy `ref` pointers. */
  checkRefs?: boolean;
}

export async function executeMemorySync(args: SyncArgs = {}): Promise<{
  success: true;
  vault_path: string;
  imported: number;
  exported: number;
  /** The memories that were switched off because the user had deleted their notes, if there are any. */
  removed?: string[];
  errors: string[];
  warning?: string;
  ref_drift?: CheckRefDriftResult['summary'];
}> {
  // 1. Pull changes from Obsidian into SQLite
  const importResult = await executeMemoryImport(args);

  // 2. Push changes from SQLite out to Obsidian
  const exportResult = await executeMemoryExport(args);

  // 3. Optional zero-copy SHA-256 ref drift check
  const refDrift = args.checkRefs
    ? executeCheckRefDrift({ vaultRoot: args.vaultRoot ?? args.vaultPath }).summary
    : undefined;

  const warning = args.vaultPath ? undefined : describeOtherNotes();

  return {
    success: true,
    vault_path: exportResult.vault_path,
    imported: importResult.total_imported,
    exported: exportResult.total_exported,
    ...(importResult.removed.length > 0 ? { removed: importResult.removed } : {}),
    errors: [...importResult.errors, ...exportResult.errors],
    ...(warning ? { warning } : {}),
    ...(refDrift ? { ref_drift: refDrift } : {}),
  };
}
