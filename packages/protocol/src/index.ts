/**
 * `@distri/protocol`: the shared conversation protocol.
 *
 * A2A 1.0.1 as it is, people added by extensions in `metadata`, a JSON-RPC
 * client for the comms and the control methods, streams that resume, and the
 * state an app draws from. No DOM and no framework here: the React hooks are
 * in `@distri/protocol/react`; a hub for tests and the reader of the shared
 * fixtures are in `@distri/protocol/mock`.
 */
export * from './schema';
export * from './a2a';
export * from './extensions';
export * from './model';
export * from './events';
export * from './methods';
export * from './errors';
export * from './transport';
export * from './stream';
export * from './client';
export * from './store';
export * from './session';
