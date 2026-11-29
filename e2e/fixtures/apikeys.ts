/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Creating an API key the way the UI does (l8ui l8security-apikeys-crud.js):
// the POST answers empty, like every other service, and the new record -- with
// its key -- arrives in the websocket push of the add (Live Updates).
//
// A fresh session of the same user listens: the server keeps one websocket per
// aaaId, so opening one on the worker's token would close the shared page's.
// The websocket runs in a browser page because the cluster's certificate is
// self-signed and the context ignores HTTPS errors, as every other spec does.

import { Browser } from '@playwright/test';
import { Api } from './api';
import { ENV } from './env';

const KEYS = '/71/ApiKeys';
const KEY_PUSH_TIMEOUT = 15_000;

export type ApiKeyCreate = { status: number; text: string; record?: Record<string, any> };

export type KeyPush = { action?: string; record?: Record<string, any> };

/** A session with its websocket open, collecting the L8ApiKey pushes it gets. */
export type ApiKeyListener = {
    api: Api;
    /** Sends `text` with `method`, asking to register it for pushes. */
    register(method: 'GET' | 'DELETE', text: string, registerId: string): Promise<void>;
    /** The record of the add push of `userId`'s key `name`; throws when none arrives. */
    waitForAdd(userId: string, name: string): Promise<Record<string, any>>;
    /** Every L8ApiKey push received so far. */
    pushes(): Promise<KeyPush[]>;
    close(): Promise<void>;
};

/** Logs `user` in on a new session and opens its websocket. */
export async function listenForApiKeys(browser: Browser, user: string, pass: string): Promise<ApiKeyListener> {
    const api = await Api.login(user, pass);
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const close = async () => {
        await context.close();
        await api.dispose();
    };
    try {
        const page = await context.newPage();
        const wsUrl = `${ENV.baseURL.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(api.token)}`;
        await page.evaluate(async (url) => {
            const w = window as unknown as { __keyPushes: unknown[]; __keyWs: WebSocket };
            w.__keyPushes = [];
            const ws = new WebSocket(url);
            await new Promise((resolve, reject) => {
                ws.onopen = resolve;
                ws.onerror = () => reject(new Error(`the websocket ${url.split('?')[0]} did not open`));
            });
            ws.onmessage = (e) => {
                try {
                    const msg = JSON.parse(e.data);
                    if (msg.modelType === 'L8ApiKey') w.__keyPushes.push(msg);
                } catch { /* not JSON */ }
            };
            w.__keyWs = ws;
        }, wsUrl);

        return {
            api,
            close,
            async register(method, text, registerId) {
                const res = await api.send(method, KEYS, { text, register: 'L8_REGISTER_REGISTER', registerId });
                if (res.status !== 200) {
                    throw new Error(`register an L8ApiKey query with ${method}: HTTP ${res.status} ${res.text}`);
                }
            },
            async waitForAdd(userId, name) {
                const pushed = await page.waitForFunction(([u, n]) => {
                    const w = window as unknown as { __keyPushes: { action?: string; record?: Record<string, unknown> }[] };
                    const m = w.__keyPushes.find((p) => p.action === 'add' && p.record &&
                        p.record.userId === u && p.record.name === n);
                    return m ? m.record : null;
                }, [userId, name], { timeout: KEY_PUSH_TIMEOUT }).catch(() => null);
                if (!pushed) {
                    throw new Error(`no websocket push of the new key "${name}" within ${KEY_PUSH_TIMEOUT} ms`);
                }
                return (await pushed.jsonValue()) as Record<string, any>;
            },
            pushes() {
                return page.evaluate(() => (window as unknown as { __keyPushes: KeyPush[] }).__keyPushes);
            }
        };
    } catch (e) {
        await close();
        throw e;
    }
}

/**
 * POSTs `body` as `user` and returns the response; on 200 also the record of
 * the websocket push of the add (matched on userId and name).
 */
export async function createApiKey(browser: Browser, user: string, pass: string,
    body: Record<string, unknown>): Promise<ApiKeyCreate> {
    const listener = await listenForApiKeys(browser, user, pass);
    try {
        // Register a query that matches the new record, so its add is pushed here.
        await listener.register('GET', `select * from L8ApiKey where name='${body.name}'`, 'e2e-apikey-create');
        const res = await listener.api.send('POST', KEYS, body);
        if (res.status !== 200) return res;
        return { ...res, record: await listener.waitForAdd(String(body.userId), String(body.name)) };
    } finally {
        await listener.close();
    }
}
