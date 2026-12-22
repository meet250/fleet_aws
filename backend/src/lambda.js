import serverless from 'serverless-http';
import { createApp } from './app.js';

let handler;
export const main = async (event, context) => {
  handler ||= serverless(await createApp(process.env));
  return handler(event, context);
};
