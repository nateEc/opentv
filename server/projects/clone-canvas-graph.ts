import { randomUUID } from 'node:crypto';
import { remapClonedShotBindings } from '../../shared/canvas-graph.ts';
import { isWorkflowSource } from '../../shared/media-refs.ts';
import type { CanvasGraph } from '../../shared/canvas-groups.ts';
import { cloneConnections } from './clone-connections.ts';

// Both inline templates and individual canvas imports allocate new node IDs.
// Whole-project imports retain their graph IDs and do not use this path.
export function cloneCanvasGraph(source: CanvasGraph) {
  const idMap = new Map<string, string>();
  const nodes = source.nodes.map(node => {
    const clone = structuredClone(node);
    clone.id = `node-${randomUUID().slice(0, 8)}`;
    idMap.set(node.id, clone.id);
    if (!isWorkflowSource(source, node)) clone.data.status = 'idle';
    for (const key of ['lastJobId', 'videoOrderCheck', 'errorMessage']) delete clone.data[key];
    return clone;
  });

  remapClonedShotBindings(nodes, idMap);
  // An editor pairs a directly connected script with clips by position. Keep the missing IDs there,
  // so a deleted shot still holds its place but its dialogue cannot move to a replacement clip.
  const editors = new Set(source.nodes.filter(node => node.type === 'editor').map(node => node.id));
  const direct = new Set(source.edges.filter(edge => editors.has(edge.target)).map(edge => edge.source));
  source.nodes.forEach(({ id, data }, i) => {
    if (!direct.has(id)) return;
    nodes[i].data.scriptShots?.forEach((shot, j) => {
      if (!shot.visualBindingDetached || shot.imageNodeId || shot.videoNodeId) return;
      const { imageNodeId, videoNodeId } = data.scriptShots![j];
      Object.assign(shot, { imageNodeId, videoNodeId });
    });
  });
  return { nodes, ...cloneConnections(source, idMap) };
}
