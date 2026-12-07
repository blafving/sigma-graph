import { useState } from 'react';
import type { DirectedGraph } from 'graphology';
import { DirectoryTree } from './DirectoryTree';
import { NodeList } from './NodeList';

/**
 * The left panel, in one of two views.
 *
 * Folders is the default: the vault's own directory structure, which is how the notes are
 * actually organised and the fastest way to see what the graph is made of. Types is the
 * older view, grouped by node type -- still useful for "show me every Person", and it keeps
 * the per-type visibility toggles close at hand even though the top FilterBar has them too.
 */

type View = 'folders' | 'types';

interface LeftSidebarProps {
  graph: DirectedGraph | null;
  searchQuery: string;
  onSearchChange?: (q: string) => void;
  allTypes: Set<string>;
  visibleTypes: Set<string>;
  visibleTypeCounts: Map<string, number>;
  onToggleType: (type: string) => void;
  selectedNode?: { id: string } | null;
  onNodeClick?: ({ node }: { node: string }) => void;
  revision?: number;
}

export function LeftSidebar(props: LeftSidebarProps) {
  const [view, setView] = useState<View>('folders');

  return (
    <div style={styles.wrap}>
      <div style={styles.switcher}>
        {(['folders', 'types'] as View[]).map((v) => (
          <button
            key={v}
            type="button"
            onClick={() => setView(v)}
            style={{
              ...styles.tab,
              ...(view === v ? styles.tabActive : null),
            }}
          >
            {v === 'folders' ? 'Folders' : 'Types'}
          </button>
        ))}
      </div>
      <div style={styles.viewport}>
        {view === 'folders' ? (
          <DirectoryTree
            graph={props.graph}
            searchQuery={props.searchQuery}
            onSearchChange={props.onSearchChange}
            visibleTypes={props.visibleTypes}
            selectedNode={props.selectedNode}
            onNodeClick={props.onNodeClick}
            revision={props.revision}
          />
        ) : (
          <NodeList
            graph={props.graph}
            searchQuery={props.searchQuery}
            onSearchChange={props.onSearchChange}
            allTypes={props.allTypes}
            visibleTypes={props.visibleTypes}
            visibleTypeCounts={props.visibleTypeCounts}
            onToggleType={props.onToggleType}
            selectedNode={props.selectedNode}
            onNodeClick={props.onNodeClick}
          />
        )}
      </div>
    </div>
  );
}

const styles = {
  wrap: {
    display: 'flex',
    flexDirection: 'column' as const,
    height: '100%',
    minHeight: 0,
  },
  switcher: {
    display: 'flex',
    flexShrink: 0,
    borderBottom: '1px solid #1e2a3d',
    background: '#0b0f18',
  },
  tab: {
    flex: 1,
    padding: '7px 0',
    background: 'transparent',
    border: 'none',
    borderBottom: '2px solid transparent',
    color: '#64758f',
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: 0.4,
    textTransform: 'uppercase' as const,
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  tabActive: {
    color: '#fff',
    borderBottom: '2px solid #3d6ea8',
  },
  viewport: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' as const },
};
