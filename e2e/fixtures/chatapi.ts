/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Chat helpers shared by the conversation specs: API reads and writes that the
// UI cannot isolate, and a signed-in page whose live registration is known.

import { Browser, Page, expect } from '@playwright/test';
import { randomUUID } from 'crypto';
import { Api } from './api';
import { waitForDesktopReady } from './test';
import { WsPush, recordWsPushes } from './wspushes';
import { openUserPage } from '../pages/Chat';

export const CONV = '/81/ChatConv';
export const MSG = '/81/ChatMsg';
export const LIVE = 30_000;

export interface Member { userId: string; lastReadSeq?: string | number }
export interface Conversation {
    conversationId: string; title?: string; groupId?: string; lastSeq?: string | number;
    ownerPod?: string; members?: Member[];
}
export interface Message { messageId: string; body?: string; seq?: string | number }

export function unique(prefix: string): string {
    return `${prefix} ${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
}

/** The conversation as the session sees it, or null when it is refused or not found. */
export async function header(api: Api, id: string): Promise<Conversation | null> {
    const r = await api.send('GET', CONV, { text: `select * from ChatConversation where conversationId=${id}` });
    return r.status === 200 ? (r.json?.list || []).find((c: Conversation) => c.conversationId === id) ?? null : null;
}

export async function listIds(api: Api, where: string): Promise<string[]> {
    return (await api.query<Conversation>(CONV, `select * from ChatConversation where ${where}`))
        .list.map((c) => c.conversationId);
}

export async function rename(api: Api, id: string, title: string): Promise<void> {
    await api.patch(CONV, { conversationId: id, title });
    await expect.poll(async () => (await header(api, id))?.title,
        { message: `the title never became "${title}"`, timeout: LIVE }).toBe(title);
}

/** A page of a conversation's messages, newest page first. */
export async function page(api: Api, id: string, limit: number, pageNo = 0, criteria = ''): Promise<Message[]> {
    return (await api.query<Message>(MSG, `select * from ChatMessage where conversationId=${id}${criteria}` +
        ` sort-by seq descending limit ${limit} page ${pageNo}`)).list;
}

export function seqs(list: Message[]): number[] {
    return list.map((m) => Number(m.seq)).sort((a, b) => a - b);
}

/**
 * Sends a message as the browser does: the same message is resent until its
 * owner has it (a resend of a stored message changes nothing). Returns its seq.
 */
export async function deliver(api: Api, id: string, body: string, timeout = 120_000): Promise<number> {
    const messageId = randomUUID();
    let seq = 0;
    await expect.poll(async () => {
        await api.send('POST', MSG, { messageId, conversationId: id, body });
        const r = await api.send('GET', MSG, { text: `select * from ChatMessage where conversationId=${id}` +
            ' sort-by seq descending limit 10 page 0' });
        seq = Number((r.json?.list || []).find((m: Message) => m.messageId === messageId)?.seq ?? 0);
        return seq;
    }, { message: `"${body.slice(0, 40)}" was never delivered`, timeout, intervals: [500, 1000, 2000] }).toBeGreaterThan(0);
    return seq;
}

/** Creates a group conversation (no ChatGroup behind it) and waits for it. */
export async function createGroupConversation(api: Api, groupId: string, users: string[], title: string): Promise<string> {
    const conversationId = randomUUID();
    await api.post(CONV, { conversationId, peerKind: 2, groupId, title, members: users.map((userId) => ({ userId })) });
    await expect.poll(async () => !!(await header(api, conversationId)),
        { message: `conversation "${title}" was never created`, timeout: LIVE }).toBe(true);
    return conversationId;
}

export interface LivePage { page: Page; pushes: WsPush[]; registerId: string; close: () => Promise<void> }

/**
 * A page signed in as a user, with its websocket open and its registration for
 * the user's conversations answered, recording every push it receives.
 */
export async function openLivePage(browser: Browser, user: string, pass: string): Promise<LivePage> {
    const u = await openUserPage(browser, user, pass);
    const pushes = recordWsPushes(u.page);
    const socket = u.page.waitForEvent('websocket', { timeout: LIVE });
    const registered = u.page.waitForResponse((r) => r.url().includes(CONV) &&
        decodeURIComponent(r.url()).includes('count(conversationId)') && r.ok(), { timeout: LIVE });
    await u.page.reload();
    await waitForDesktopReady(u.page);
    await socket;
    const body = new URL((await registered).url()).searchParams.get('body');
    return { page: u.page, pushes, registerId: JSON.parse(body!).registerId, close: u.close };
}

/** Registers or unregisters a conversation query on the page's own session. */
export async function setRegistration(p: Page, text: string, registerId: string, on: boolean): Promise<void> {
    const status = await p.evaluate(async ([url, body]) => {
        const r = await fetch(`${url}?body=${encodeURIComponent(body)}`,
            { headers: { Authorization: `Bearer ${sessionStorage.getItem('bearerToken')}` } });
        return r.status;
    }, [`/probler${CONV}`, JSON.stringify({ text, registerId,
        register: on ? 'L8_REGISTER_REGISTER' : 'L8_REGISTER_UNREGISTER' })]);
    expect(status, `${on ? 'register' : 'unregister'} ${registerId}`).toBe(200);
}

export function pushesOf(pushes: WsPush[], id: string, from = 0): WsPush[] {
    return pushes.slice(from).filter((x) => x.modelType === 'ChatConversation' && x.primaryKey === id);
}

export async function expectPush(pushes: WsPush[], id: string, from: number, what: string): Promise<void> {
    await expect.poll(() => pushesOf(pushes, id, from).length, { message: what, timeout: LIVE }).toBeGreaterThan(0);
}
