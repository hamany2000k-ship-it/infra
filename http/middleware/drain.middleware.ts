/**
 * While the process is draining (HTTP spec §12), tell every response not to be reused: `Connection: close`.
 *
 * Without it a keep-alive client happily sends its NEXT request on a socket the shutdown sweep is about to close — the classic
 * ECONNRESET during a rolling deploy. With it the client opens a fresh connection, and the load balancer (which has already seen
 * `/health/ready` go 503) sends that one to another instance. A no-op, one boolean read, outside of shutdown.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { isShuttingDown } from '../shutdown/shutdown-state.js';

export function createDrainMiddleware(): RequestHandler {
  return (_req: Request, res: Response, next: NextFunction): void => {
    if (isShuttingDown()) res.setHeader('Connection', 'close');
    next();
  };
}
