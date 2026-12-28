import * as nodePath from 'node:path';

const posix = nodePath.posix;

export interface Mapping {
  /** Folder relative to the project root; "/" is the project root itself. */
  local: string;
  /** Folder relative to the server root; "/" is the server root itself. */
  remote: string;
}

export interface Target {
  /** Project root, relative to the workspace folder. */
  localRoot: string;
  /** Absolute path on the server. */
  remoteRoot: string;
  mappings: Mapping[];
}

export interface PathPair {
  local: string;
  remote: string;
}

/** Translates between local and server paths. The most specific mapping wins. */
export class PathMapper {
  readonly pairs: PathPair[];
  readonly projectRoot: string;
  private readonly path: nodePath.PlatformPath;

  constructor(workspaceDir: string, target: Target, path: nodePath.PlatformPath = nodePath) {
    this.path = path;
    if (!target.remoteRoot.startsWith('/')) {
      throw new Error(`Server root must be an absolute path, got "${target.remoteRoot}"`);
    }
    const remoteRoot = posix.normalize(target.remoteRoot);
    this.projectRoot = this.inside(workspaceDir, target.localRoot, 'Project root');
    const mappings = target.mappings.length ? target.mappings : [{ local: '/', remote: '/' }];
    this.pairs = mappings.map((m) => {
      const remote = trimSlash(posix.join(remoteRoot, m.remote || '/'));
      if (!within(posix, remoteRoot, remote)) {
        throw new Error(`Server path "${m.remote}" is outside the server root`);
      }
      return { local: this.inside(this.projectRoot, m.local, 'Local path'), remote };
    });
  }

  private inside(base: string, relative: string, label: string): string {
    const full = this.path.join(base, relative || '.');
    if (!within(this.path, base, full)) throw new Error(`${label} "${relative}" is outside ${base}`);
    return this.path.resolve(full);
  }

  /** Server path for a local path, or undefined when no mapping covers it. */
  toRemote(local: string): string | undefined {
    let best: PathPair | undefined;
    for (const pair of this.pairs) {
      if (within(this.path, pair.local, local) && (!best || pair.local.length > best.local.length)) best = pair;
    }
    if (!best) return undefined;
    const rel = this.path.relative(best.local, local).split(this.path.sep).join('/');
    return posix.join(best.remote, rel);
  }

  /** Local path that is uploaded to a server path, or undefined when there is none. */
  toLocal(remote: string): string | undefined {
    let best: string | undefined;
    let depth = -1;
    for (const pair of this.pairs) {
      if (!within(posix, pair.remote, remote) || pair.remote.length <= depth) continue;
      const local = this.path.join(pair.local, ...posix.relative(pair.remote, remote).split('/'));
      // A more specific mapping can send that local path somewhere else.
      if (this.toRemote(local) !== remote) continue;
      best = local;
      depth = pair.remote.length;
    }
    return best;
  }

  /** Folders to walk on the server to download `local`, including mapped folders nested in it. */
  downloadRoots(local: string): PathPair[] {
    const roots: PathPair[] = [];
    const own = this.toRemote(local);
    if (own) roots.push({ local, remote: own });
    for (const pair of this.pairs) {
      if (within(this.path, local, pair.local) && this.path.relative(local, pair.local) !== '') roots.push(pair);
    }
    return roots;
  }

  /** Path relative to the project root, with forward slashes. */
  relative(local: string): string {
    return this.path.relative(this.projectRoot, local).split(this.path.sep).join('/');
  }
}

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

export function within(path: nodePath.PlatformPath, parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Builds a test for excluded paths. A pattern without "/" matches a file or folder name at any
 * depth; a pattern with "/" matches from the project root. "*" and "?" are wildcards.
 */
export function excludeFilter(patterns: string[]): (relative: string) => boolean {
  const names: RegExp[] = [];
  const paths: RegExp[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim().replace(/\/+$/, '');
    if (!pattern) continue;
    const source = pattern.replace(/^\//, '').split('/').map(segmentSource).join('/');
    if (pattern.includes('/')) paths.push(new RegExp(`^${source}(/|$)`));
    else names.push(new RegExp(`^${source}$`));
  }
  return (relative) =>
    paths.some((r) => r.test(relative)) || relative.split('/').some((part) => names.some((r) => r.test(part)));
}

function segmentSource(segment: string): string {
  return segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '[^/]*').replace(/\?/g, '[^/]');
}
