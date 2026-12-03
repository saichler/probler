/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// What chat-orm saved, read through the web API -- never from the database.
// Conversations, members, groups and statuses are saved on every chat-orm
// replica in area 81 (multicast, no transaction); a GET returns one replica's
// copy, and the copies are not compared (plan limit 2). Messages are
// saved only on the chat-orm replica with the number of the chat pod that owns
// the conversation, in ChatMsgDb area <replica number>.

import { expect } from '@playwright/test';
import { Api } from './api';
import { Member } from './chatapi';

export const CNV_DB = '/81/ChatCnvDb';
export const GRP_DB = '/81/ChatGrpDb';
export const STAT_DB = '/81/ChatStatDb';
export const REPLICAS = 3;

/** The ChatMsgDb endpoint of a chat-orm replica. */
export function msgDb(replica: number): string {
    return `/${replica}/ChatMsgDb`;
}

/** The replica number of a StatefulSet pod: probler-chat-1 is replica 1. */
export function replicaOf(pod: string): number {
    const n = Number(pod.slice(pod.lastIndexOf('-') + 1));
    expect(Number.isInteger(n) && n >= 0 && n < REPLICAS, `${pod} has no replica number`).toBe(true);
    return n;
}

interface StoredMessage { messageId: string; conversationId?: string; seq?: string | number }
interface StoredConversation { conversationId: string; lastSeq?: string | number; members?: Member[] }

async function storedConversation(api: Api, conversationId: string): Promise<StoredConversation | null> {
    const r = await api.query<StoredConversation>(CNV_DB,
        `select * from ChatConversation where conversationId=${uuid(conversationId)}`);
    return r.list.find((c) => c.conversationId === conversationId) ?? null;
}

/** The saved members of a conversation: user -> saved read position. */
export async function storedMembers(api: Api, conversationId: string): Promise<Record<string, number>> {
    const members = (await storedConversation(api, conversationId))?.members ?? [];
    expect(new Set(members.map((m) => m.userId)).size, 'a member is saved twice').toBe(members.length);
    return Object.fromEntries(members.map((m) => [m.userId, Number(m.lastReadSeq ?? 0)]));
}

/** The saved lastSeq of a conversation, or -1 when it is not saved. */
export async function storedLastSeq(api: Api, conversationId: string): Promise<number> {
    const c = await storedConversation(api, conversationId);
    return c ? Number(c.lastSeq ?? 0) : -1;
}

/** The seqs of a conversation's messages saved on one chat-orm replica, sorted. */
export async function storedSeqs(api: Api, replica: number, conversationId: string): Promise<number[]> {
    const r = await api.query<StoredMessage>(msgDb(replica),
        `select * from ChatMessage where conversationId=${uuid(conversationId)} sort-by seq ascending limit 500 page 0`);
    return r.list.filter((m) => m.conversationId === conversationId)
        .map((m) => Number(m.seq)).sort((a, b) => a - b);
}

/** The seqs saved on every replica: replica -> sorted seqs. */
export async function storedSeqsByReplica(api: Api, conversationId: string): Promise<number[][]> {
    const all: number[][] = [];
    for (let r = 0; r < REPLICAS; r++) all.push(await storedSeqs(api, r, conversationId));
    return all;
}

/** 1..n */
export function range(from: number, to: number): number[] {
    return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

function uuid(id: string): string {
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    return id;
}
