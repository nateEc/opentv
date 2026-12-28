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
  // A script that just lost every visual has nothing left to give the editor it fed. Keeping that
  // edge would caption replacement clips by position, as a new edge does on purpose.
  const emptied = new Set(source.nodes.filter(({ id, data }) => {
    const shots = nodes.find(node => node.id === idMap.get(id))?.data.scriptShots ?? [];
    return shots.some((shot, i) => shot.visualBindingDetached && !data.scriptShots![i].visualBindingDetached) &&
      !shots.some(shot => shot.imageNodeId || shot.videoNodeId);
  }).map(node => node.id));
  const editors = new Set(source.nodes.filter(node => node.type === 'editor').map(node => node.id));
  const edges = source.edges.filter(edge => !(emptied.has(edge.source) && editors.has(edge.target)));
  return { nodes, ...cloneConnections({ ...source, edges }, idMap) };
}
