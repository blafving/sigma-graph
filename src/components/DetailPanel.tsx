import { memo, useCallback, useState } from 'react';
import { NoteEditor, type SaveResult } from './NoteEditor';
import { useVaultStatus } from '../hooks/useVaultStatus';

interface DetailPanelProps {
  node: {
    id: string;
    label: string;
    name: string;
    properties: Record<string, unknown>;
    relationships: Array<{
      type: string;
      source: string;
      target: string;
      targetLabel?: string;
    }>;
  } | null;
  onClose: () => void;
  /** Every note name in the graph, so the editor's link pickers only offer real notes. */
  noteNames?: string[];
}

function DetailPanelBase({ node, onClose, noteNames = [] }: DetailPanelProps) {
  const hasNode = node !== null;
  const { status } = useVaultStatus();
  const [editing, setEditing] = useState(false);
  const [result, setResult] = useState<SaveResult | null>(null);

  // A node can be backed by several files, and a stub by none. Only a node that names one
  // file is editable, and the editor shows which file that is.
  const filePath = typeof node?.properties?.file_path === 'string' ? node.properties.file_path : '';
  const canEdit = status.editable && !!filePath;

  // The map does not refresh from here. A save is on disk in milliseconds but the graph it
  // belongs to takes about seven seconds to rebuild, so GraphView listens for the server's
  // `graph` event instead and reloads when a new build actually exists.
  const handleSaved = useCallback((r: SaveResult) => setResult(r), []);

  if (editing && filePath) {
    // Not styles.container: that scrolls, and inside a scrolling box the editor's height:100%
    // has nothing to resolve against, so its footer -- the save status and the commit
    // controls -- lands below the viewport with no way to reach it.
    return (
      <div style={styles.editorContainer}>
        <NoteEditor
          key={filePath}
          filePath={filePath}
          noteNames={noteNames}
          onClose={() => setEditing(false)}
          onSaved={handleSaved}
        />
      </div>
    );
  }

  return (
    <div style={styles.container}>
      <div style={styles.header}>
        <div>
          {hasNode ? (
            <>
              <div style={styles.nodeName}>{node.name}</div>
              <div style={styles.nodeLabel}>{node.label}</div>
            </>
          ) : (
            <div style={styles.nodeName}>Select a node</div>
          )}
        </div>
        {hasNode && (
          <button style={styles.closeBtn} onClick={onClose} title="Close">
            ✕
          </button>
        )}
      </div>

      {hasNode && (
        <div style={styles.editBar}>
          {canEdit ? (
            <>
              <button style={styles.editBtn} onClick={() => { setResult(null); setEditing(true); }}>
                Edit note
              </button>
              <span style={styles.filePath} title={filePath}>{filePath}</span>
            </>
          ) : (
            <span style={styles.readOnly}>
              {!status.editable
                ? 'read-only'
                : 'no file behind this node'}
            </span>
          )}
        </div>
      )}

      {result && (
        <div style={styles.result}>
          {!result.ok ? (
            <span style={styles.bad}>{result.error}</span>
          ) : (
            <>
              <div style={styles.good}>Saved: {(result.changes || []).join(', ') || 'no change'}</div>
              {result.source === 'overlay' ? (
                <div style={styles.note}>saved on the site; reaches the vault and the graph after a sync and publish</div>
              ) : result.commit?.committed ? (
                <div style={styles.note}>committed {result.commit.sha}</div>
              ) : result.commit ? (
                <div style={styles.warn}>not committed — {result.commit.reason}</div>
              ) : null}
              {(result.warnings || []).map((w) => (
                <div key={w} style={styles.warn}>{w}</div>
              ))}
            </>
          )}
        </div>
      )}

      {/* Properties */}
      <div style={styles.section}>
        {hasNode ? (
          <>
            <div style={styles.sectionTitle}>Properties</div>
            {Object.keys(node.properties).length === 0 ? (
              <div style={styles.empty}>No properties</div>
            ) : (
              <div style={styles.propsTable}>
                {Object.entries(node.properties).map(([key, value]) => (
                  <div key={key} style={styles.propRow}>
                    <span style={styles.propKey}>{key}</span>
                    <span style={styles.propValue}>
                      {typeof value === 'string' ? value : JSON.stringify(value)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div style={{ padding: '20px 12px', color: '#666', fontSize: 12, textAlign: 'center' }}>
            Click a node to see details
          </div>
        )}
      </div>

      {/* Relationships */}
      {hasNode && node.relationships.length > 0 && (
        <div style={styles.section}>
          <div style={styles.sectionTitle}>
            Relationships ({node.relationships.length})
          </div>
          <div style={styles.relList}>
            {node.relationships.map((rel, i) => (
              <div key={i} style={styles.relItem}>
                <span style={styles.relType}>{rel.type}</span>
                <span style={styles.relTarget}>→ {rel.target}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    width: 300,
    background: '#070b14',
    borderLeft: '2px solid #1e3a5f',
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    overflowY: 'auto',
  },
  editorContainer: {
    width: 300,
    background: '#070b14',
    borderLeft: '2px solid #1e3a5f',
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    overflow: 'hidden',
    minHeight: 0,
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    padding: '12px',
    borderBottom: '1px solid #333',
  },
  nodeName: {
    fontSize: 16,
    fontWeight: 700,
    color: '#e0e0e0',
  },
  nodeLabel: {
    fontSize: 11,
    color: '#87CEEB',
    marginTop: 2,
  },
  closeBtn: {
    background: 'none',
    border: 'none',
    color: '#888',
    cursor: 'pointer',
    fontSize: 14,
    padding: '0 4px',
    lineHeight: 1,
  },
  section: {
    padding: '12px',
    borderBottom: '1px solid #222',
  },
  editBar: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '8px 12px',
    borderBottom: '1px solid #222',
  },
  editBtn: {
    padding: '3px 10px',
    fontSize: 11,
    fontWeight: 600,
    borderRadius: 4,
    background: '#1f4f85',
    border: '1px solid #3d6ea8',
    color: '#fff',
    cursor: 'pointer',
    fontFamily: 'inherit',
    flexShrink: 0,
  },
  filePath: {
    fontSize: 10,
    color: '#5b6d88',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  readOnly: { fontSize: 10, color: '#5b6d88', fontStyle: 'italic' },
  result: { padding: '8px 12px', borderBottom: '1px solid #222', fontSize: 11 },
  good: { color: '#6fb98f' },
  bad: { color: '#c0607a' },
  warn: { color: '#c9a227', marginTop: 2 },
  note: { color: '#64758f', marginTop: 2 },
  sectionTitle: {
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: 1,
    color: '#888',
    marginBottom: 8,
    textTransform: 'uppercase',
  },
  empty: {
    fontSize: 12,
    color: '#666',
    fontStyle: 'italic',
  },
  propsTable: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  propRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
  },
  propKey: {
    fontSize: 10,
    color: '#666',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  propValue: {
    fontSize: 12,
    color: '#ccc',
    wordBreak: 'break-word',
  },
  relList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
  },
  relItem: {
    fontSize: 11,
    padding: '4px 6px',
    background: 'rgba(15, 52, 96, 0.5)',
    borderRadius: 4,
  },
  relType: {
    color: '#e67e22',
    fontWeight: 600,
  },
  relTarget: {
    color: '#aaa',
    marginLeft: 4,
  },
};

/**
 * Memoised: a camera move updates the zoom level in context, and this panel
 * is prop-driven only. Without memo it re-walks the whole graph on every zoom tick.
 */
export const DetailPanel = memo(DetailPanelBase);
