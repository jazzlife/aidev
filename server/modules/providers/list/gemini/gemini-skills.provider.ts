import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import {
  addUniqueProviderSkillSource,
  findTopmostGitRoot,
} from '@/shared/utils.js';

/**
 * Skill folders the Antigravity CLI reads (docs: antigravity.google/docs/skills):
 * `.agents/skills` in the workspace and every parent up to the repository root,
 * the shared `~/.gemini/config/skills`, and the CLI-only `~/.gemini/antigravity-cli/skills`
 * and `~/.gemini/skills`.
 */
export class GeminiSkillsProvider extends SkillsProvider {
  constructor() {
    super('gemini');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();
    const repoRoot = await findTopmostGitRoot(workspacePath);

    let currentPath = path.resolve(workspacePath);
    const stopAt = repoRoot ? path.resolve(repoRoot) : currentPath;
    while (true) {
      addUniqueProviderSkillSource(sources, seenRootDirs, {
        scope: 'project',
        rootDir: path.join(currentPath, '.agents', 'skills'),
        commandPrefix: '/',
      });
      const parentPath = path.dirname(currentPath);
      if (currentPath === stopAt || parentPath === currentPath) {
        break;
      }
      currentPath = parentPath;
    }

    for (const userDir of [
      ['.gemini', 'config', 'skills'],
      ['.gemini', 'antigravity-cli', 'skills'],
      ['.gemini', 'skills'],
    ]) {
      addUniqueProviderSkillSource(sources, seenRootDirs, {
        scope: 'user',
        rootDir: path.join(os.homedir(), ...userDir),
        commandPrefix: '/',
      });
    }

    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(os.homedir(), '.gemini', 'config', 'skills'),
      commandPrefix: '/',
    };
  }
}
