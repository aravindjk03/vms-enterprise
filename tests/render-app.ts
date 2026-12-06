/**
 * Renders the console to HTML once every lazily loaded screen has resolved (renderToString would
 * return the Suspense fallback for them).
 */
import React from 'react';
import { prerenderToNodeStream } from 'react-dom/static';
import { App, type AppProps } from '../apps/web/src/App.js';

export async function renderApp(props: AppProps): Promise<string> {
  const { prelude } = await prerenderToNodeStream(React.createElement(App, props));
  let html = '';
  for await (const chunk of prelude) html += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  return html;
}
