import { memo, useMemo, useState } from 'react';
import type { DirectedGraph } from 'graphology';
import { groupColor } from '../lib/color-palette';

/**
 * The vault's folder structure, as a tree.
 *
 * The graph is built from an Obsidian vault whose directories carry meaning -- concepts/ and
 * terms/ against technologies/ and hardware/, sources/ nested one level per translation --
 * and `file_path` already rides along on every published node, so the structure can be shown
 * without asking anything new of the pipeline. Grouping by node type is the other view
 * (NodeList); it answers "what kinds of thing are there", not "how is this organised".
 *
 * Only notes appear. A stub -- a subject something links to that nobody has written -- has no
 * file, so it has no place in a file tree; the graph query already drops stubs.
 */

interface FileEntry {
  id: string;
  label: string;
  group: string;
}

interface Dir {
  name: string;
  path: string;
  dirs: Map<string, Dir>;
  files: FileEntry[];
  /** Files in this directory and every directory below it. */
  total: number;
}

type Matcher = (file: FileEntry, path: string) => boolean;

function emptyDir(name: string, path: string): Dir {
  return { name, path, dirs: new Map(), files: [], total: 0 };
}

/** Walk the graph once and bucket every note by its path. */
function buildTree(graph: DirectedGraph | null, visibleTypes: Set<string>): Dir {
  const root = emptyDir('', '');
  if (!graph) return root;

  graph.forEachNode((id, data) => {
    const group = (data.nodeType as string) || 'Other';
    if (visibleTypes.size && !visibleTypes.has(group)) return;
    const path = (data.filePath as string | null) ?? '';
    const label = (data.label as string) || id;
    // A note with no path cannot be placed; bucket it rather than drop it silently.
    const parts = path ? path.split('/') : ['(no file path)', label];
    const file = parts.pop() as string;

    let dir = root;
    const walked: string[] = [];
    for (const part of parts) {
      walked.push(part);
      let next = dir.dirs.get(part);
      if (!next) {
        next = emptyDir(part, walked.join('/'));
        dir.dirs.set(part, next);
      }
      dir = next;
    }
    dir.files.push({ id, label: label || file, group });
  });

  // Totals bottom-up, and a stable alphabetical order at every level.
  const finish = (d: Dir): number => {
    let n = d.files.length;
    for (const child of d.dirs.values()) n += finish(child);
    d.total = n;
    d.files.sort((a, b) => a.label.localeCompare(b.label));
    return n;
  };
  finish(root);
  return root;
}

/** Directory paths that lead to a match, so a search opens exactly those branches. */
function branchesWithMatches(root: Dir, matches: Matcher): Set<string> {
  const open = new Set<string>();
  const walk = (d: Dir): boolean => {
    let hit = d.files.some((f) => matches(f, d.path));
    for (const child of d.dirs.values()) {
      if (walk(child)) hit = true;
    }
    if (hit && d.path) open.add(d.path);
    return hit;
  };
  walk(root);
  return open;
}

function countMatches(dir: Dir, matches: Matcher): number {
  let n = dir.files.filter((f) => matches(f, dir.path)).length;
  for (const child of dir.dirs.values()) n += countMatches(child, matches);
  return n;
}

interface DirectoryTreeProps {
  graph: DirectedGraph | null;
  searchQuery: string;
  onSearchChange?: (q: string) => void;
  visibleTypes: Set<string>;
  selectedNode?: { id: string } | null;
  onNodeClick?: ({ node }: { node: string }) => void;
  /** Bumps when the graph is replaced, so the tree rebuilds then and not on every frame. */
  revision?: number;
}

function DirectoryTreeBase({
  graph,
  searchQuery,
  onSearchChange,
  visibleTypes,
  selectedNode,
  onNodeClick,
  revision,
}: DirectoryTreeProps) {
  // What the user has explicitly opened or closed. Absent means "no opinion", which lets a
  // folder fall back to being opened because it holds the selected note -- and lets an
  // explicit collapse still win over that, which a plain Set of open paths could not express.
  const [choice, setChoice] = useState<Map<string, boolean>>(new Map());

  // `revision` stands in for the graph's contents: graphology mutates in place, so object
  // identity alone would not tell us a reload happened. The linter cannot see that, hence:
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tree = useMemo(() => buildTree(graph, visibleTypes), [graph, revision, visibleTypes]);

  const matches = useMemo<Matcher | null>(() => {
    const tokens = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;
    // The folder is part of the haystack, so "being_and_time" finds a branch by name.
    return (file, path) => {
      const haystack = `${file.label} ${path}`.toLowerCase();
      return tokens.every((t) => haystack.includes(t));
    };
  }, [searchQuery]);

  // While a search runs, matching branches are open whatever the user collapsed; their own
  // expansion state is kept and returns when the query is cleared.
  const searchOpen = useMemo(
    () => (matches ? branchesWithMatches(tree, matches) : null),
    [tree, matches],
  );

  // Reveal the selected node wherever it was selected -- a click on the map included.
  // Derived, not synchronised in an effect: the ancestors of the selected path are simply
  // open by default, so there is no cascading render and no stale expansion to clean up.
  const selectedId = selectedNode?.id;
  const revealed = useMemo(() => {
    const open = new Set<string>();
    if (!selectedId || !graph || !graph.hasNode(selectedId)) return open;
    const path = (graph.getNodeAttribute(selectedId, 'filePath') as string | null) ?? '';
    if (!path.includes('/')) return open;
    const walked: string[] = [];
    for (const part of path.split('/').slice(0, -1)) {
      walked.push(part);
      open.add(walked.join('/'));
    }
    return open;
  }, [selectedId, graph]);

  const isOpen = (path: string) => {
    if (searchOpen) return searchOpen.has(path);
    const explicit = choice.get(path);
    return explicit === undefined ? revealed.has(path) : explicit;
  };

  const toggle = (path: string) => {
    const next = !isOpen(path);
    setChoice((prev) => new Map(prev).set(path, next));
  };

  const renderLevel = (dir: Dir, depth: number) => {
    const children = Array.from(dir.dirs.values()).sort((a, b) => a.name.localeCompare(b.name));
    const files = matches ? dir.files.filter((f) => matches(f, dir.path)) : dir.files;
    return (
      <div key={dir.path || 'root'}>
        {children.map((child) => {
          // A branch with no match is not drawn at all while a search runs.
          if (matches && !searchOpen?.has(child.path)) return null;
          const open = isOpen(child.path);
          return (
            <div key={child.path}>
              <div
                style={{ ...styles.dirRow, paddingLeft: 10 + depth * 12 }}
                onClick={() => toggle(child.path)}
                title={child.path}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggle(child.path);
                  }
                }}
              >
                <span style={styles.caret}>{open ? '▾' : '▸'}</span>
                <span style={styles.dirName}>{child.name}</span>
                {/* While filtering, the count is what the filter left, not the folder's
                    size: a folder reading 412 above a single visible note is a lie. */}
                <span style={styles.count}>
                  {matches ? countMatches(child, matches) : child.total}
                </span>
              </div>
              {open && renderLevel(child, depth + 1)}
            </div>
          );
        })}
        {files.map((f) => (
          <div
            key={f.id}
            onClick={() => onNodeClick?.({ node: f.id })}
            title={f.label}
            style={{
              ...styles.fileRow,
              paddingLeft: 24 + depth * 12,
              background: selectedId === f.id ? '#1b2740' : 'transparent',
              color: selectedId === f.id ? '#fff' : '#9fb0c8',
            }}
          >
            <span style={{ ...styles.dot, background: groupColor(f.group) }} />
            <span style={styles.fileName}>{f.label}</span>
          </div>
        ))}
      </div>
    );
  };

  const shown = matches ? countMatches(tree, matches) : tree.total;

  return (
    <div style={styles.panel}>
      <div style={styles.header}>
        <div style={styles.title}>VAULT</div>
        <input
          type="text"
          placeholder="Filter by name or folder…"
          value={searchQuery}
          onChange={(e) => onSearchChange?.(e.target.value)}
          style={styles.search}
        />
        <div style={styles.subtitle}>
          {shown} note{shown === 1 ? '' : 's'}
          {matches ? ' matching' : ''}
        </div>
      </div>
      <div style={styles.body}>
        {tree.total === 0 ? (
          <div style={styles.emptyNote}>No notes loaded.</div>
        ) : shown === 0 ? (
          <div style={styles.emptyNote}>Nothing matches “{searchQuery.trim()}”.</div>
        ) : (
          renderLevel(tree, 0)
        )}
      </div>
    </div>
  );
}

const styles = {
  panel: {
    display: 'flex',
    flexDirection: 'column' as const,
    height: '100%',
    fontSize: 13,
  },
  header: {
    padding: '10px 12px',
    borderBottom: '1px solid #1e2a3d',
    flexShrink: 0,
  },
  title: { fontWeight: 600, color: '#fff', fontSize: 12, letterSpacing: 0.4, marginBottom: 8 },
  search: {
    width: '100%',
    boxSizing: 'border-box' as const,
    padding: '4px 8px',
    background: '#0d131f',
    border: '1px solid #223047',
    borderRadius: 4,
    color: '#fff',
    fontSize: 12,
  },
  subtitle: { marginTop: 6, color: '#64758f', fontSize: 11 },
  body: { padding: '6px 0', overflowY: 'auto' as const, flex: 1, minHeight: 0 },
  dirRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    padding: '3px 10px 3px 0',
    cursor: 'pointer',
    userSelect: 'none' as const,
    color: '#cfe0f5',
    fontSize: 12,
  },
  caret: { width: 10, color: '#5b6d88', fontSize: 9, flexShrink: 0 },
  dirName: {
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
  },
  count: { color: '#5b6d88', fontSize: 10, marginLeft: 'auto', flexShrink: 0, paddingLeft: 6 },
  fileRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '2px 10px 2px 0',
    cursor: 'pointer',
    fontSize: 11,
  },
  dot: { width: 6, height: 6, borderRadius: '50%', flexShrink: 0 },
  fileName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
  },
  emptyNote: { padding: '10px 12px', color: '#64758f', fontSize: 11 },
};

/** Memoised for the same reason NodeList is: a camera tick must not re-walk the graph. */
export const DirectoryTree = memo(DirectoryTreeBase);
