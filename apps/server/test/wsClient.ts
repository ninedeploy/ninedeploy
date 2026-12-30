import { createRequire } from 'node:module';

/**
 * The `ws` client of the copy that @fastify/websocket serves with. The server
 * does not declare `ws` itself, and a path into `.pnpm` names a version, so an
 * update of the library broke the tests that used one.
 */
const fromServer = createRequire(import.meta.url);
const fromPlugin = createRequire(fromServer.resolve('@fastify/websocket'));
export const { WebSocket: WsClient } = fromPlugin('ws');
