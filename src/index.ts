import { Hono } from 'hono';
import { createApp } from './hono-app.js';

const app = new Hono();
createApp({ app });

export default app;
