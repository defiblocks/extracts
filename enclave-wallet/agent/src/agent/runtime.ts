/**
 * Side-effect-free module for agent-wide constants.
 * Avoids circular dependency: index.ts → server.ts → runtime.ts is safe
 * because runtime.ts has no imports from server.ts or index.ts.
 */
import { randomUUID } from 'crypto';

/** Unique identifier for this agent process instance. Used for dual-agent prevention. */
export const INSTANCE_ID = randomUUID();
