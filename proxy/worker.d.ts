// Types for importing the worker from tests (worker.js is plain JS).
declare const worker: {
  fetch(req: Request, env?: Record<string, unknown>): Promise<Response>;
};
export default worker;
