import type { YardState } from './yardLayout.js';

export const BUSY = new Set(['deploying', 'queued', 'building', 'creating', 'restoring', 'deleting', 'awaiting_approval', 'awaiting_ci']);

/** A service's or a database's status as the colour it stands in the yard with. */
export const lamp = (status: string): YardState => (status === 'running' ? 'live' : status === 'error' ? 'bad' : BUSY.has(status) ? 'busy' : 'off');
