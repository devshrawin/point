// Types for importing the worker from tests (worker.js is plain JS).
interface Worker {
  fetch(req: Request, env?: Record<string, unknown>): Promise<Response>;
}
export interface IdentifyClient {
  messages: { create(params: Record<string, unknown>): Promise<unknown> };
  beta: { messages: { create(params: Record<string, unknown>): Promise<unknown> } };
}
export function createWorker(opts?: { createClient?: (env: Record<string, unknown>) => IdentifyClient }): Worker;
export function createClient(env: Record<string, unknown>): IdentifyClient;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Anthropic: any;
declare const worker: Worker;
export default worker;
export const SYSTEM_PROMPT: string;
