import serverless from 'serverless-http';
import { createApp } from './app.js';

let handler; // built once per cold start (fetches the device key from Secrets Manager)
export const main = async (event, context) => {
  handler ||= serverless(await createApp(process.env));
  return handler(event, context);
};
