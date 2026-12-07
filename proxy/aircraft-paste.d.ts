// Types for importing the paste worker from tests (aircraft-paste.js is plain JS, no imports).
declare const worker: { fetch(req: Request, env?: Record<string, unknown>): Promise<Response> };
export default worker;
