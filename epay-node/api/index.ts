/**
 * Vercel serverless entry. Routes every HTTP event through the Express app.
 * @vercel/node compiles this file and everything it imports from ../src.
 */
import { createApp } from "../src/app";

const app = createApp();

export default async function handler(req: any, res: any) {
  return app(req, res);
}
