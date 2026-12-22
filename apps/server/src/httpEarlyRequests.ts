// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

/**
 * Makes `server` answer the requests and WebSocket upgrades it accepts before the app's handlers
 * are attached. `NodeHttpServer` listens as soon as it is built, but attaches its "request" and
 * "upgrade" handlers only once every service behind the routes has started. Node drops what
 * arrives in between without a response, so a client without a timeout waits forever, and the
 * desktop app's startup probe waits out its full timeout.
 *
 * Requests are held until the "request" handler is attached and upgrades until the "upgrade" one
 * is, then each kind is passed on in arrival order. Clients that gave up while waiting are dropped.
 * Call this after attaching any listener that does not respond, since the next listener for an
 * event is taken to be the app's handler.
 */
export function holdRequestsUntilServed<T extends NodeHttp.Server>(server: T): T {
  holdUntilHandled(server, "request", ([, response]) => response.destroyed);
  // A client that hung up while held can leave its socket ended but not destroyed.
  holdUntilHandled(server, "upgrade", ([, socket]) => !socket.readable || !socket.writable);
  return server;
}

interface HeldEvents {
  readonly request: [NodeHttp.IncomingMessage, NodeHttp.ServerResponse];
  readonly upgrade: [NodeHttp.IncomingMessage, NodeStream.Duplex, Buffer];
}

function holdUntilHandled<Event extends keyof HeldEvents>(
  server: NodeHttp.Server,
  event: Event,
  isGone: (args: HeldEvents[Event]) => boolean,
): void {
  const held: HeldEvents[Event][] = [];
  const hold = (...args: HeldEvents[Event]) => void held.push(args);
  const release = (added: string | symbol, handler: (...args: HeldEvents[Event]) => void) => {
    if (added !== event) return;
    server.off("newListener", release);
    server.off(event, hold);
    // "newListener" fires before the handler is attached, so let the caller finish attaching.
    setImmediate(() => {
      for (const args of held)
        if (isGone(args)) args[0].socket.destroy();
        else handler.apply(server, args);
    });
  };
  server.on(event, hold);
  server.on("newListener", release);
}
