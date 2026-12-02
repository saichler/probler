/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Chat messages per chat-orm replica (plans/chat-message-replicas.md): chat pod N
// saves and loads its messages in ChatMsgDb area N, on chat-orm replica N only.
// Everything else is saved on every chat-orm replica, in area 81. What chat-orm
// saved is read through the web API, never from the database. Run with
// `npm run test:stack`, alone (these specs restart chat pods and start test pods).

import { randomUUID } from 'crypto';
import { test, expect } from '../../fixtures/test';
import { ENV } from '../../fixtures/env';
import { Api } from '../../fixtures/api';
import { createConversation } from '../../pages/Chat';
import { deliver, header, page, seqs, unique } from '../../fixtures/chatapi';
import { kubectl, stopPod } from '../../fixtures/kube';
import { GRP_DB, REPLICAS, STAT_DB, range, replicaOf, storedSeqs, storedSeqsByReplica } from '../../fixtures/chatstore';

const MINUTE = 60_000;
const SAVE = { timeout: 30_000, intervals: [500] }; // the 1s write-behind, with room
const GROUP = '/81/ChatGroup';
const STAT = '/81/ChatStat';
const CUSTOM = 4; // CHAT_PRESENCE_CUSTOM

interface Group { groupId: string; name?: string; memberIds?: string[] }
interface Status { userId: string; presence?: number | string; customText?: string; customColor?: string }

async function storedGroupMembers(api: Api, groupId: string): Promise<string[] | null> {
    const g = (await api.query<Group>(GRP_DB, `select * from ChatGroup where groupId=${groupId}`))
        .list.find((x) => x.groupId === groupId);
    return g ? [...(g.memberIds ?? [])].sort() : null;
}

async function storedStatusText(api: Api, userId: string): Promise<string> {
    const s = (await api.query<Status>(STAT_DB, `select * from ChatUserStatus where userId=${userId}`))
        .list.find((x) => x.userId === userId);
    return s?.customText ?? '';
}

/** Sets a custom status the way the chat UI does (a PATCH of ChatStat); returns its text. */
async function setCustomStatus(api: Api): Promise<string> {
    const customText = unique('status');
    await api.patch(STAT, { userId: ENV.user, presence: CUSTOM, customText, customColor: '#336699' });
    return customText;
}

test('a conversation keeps all its messages, more than a chat pod holds, after its pod restarts', async ({ api }) => {
    test.setTimeout(10 * MINUTE);
    const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('sixty'));
    const owner = (await header(api, id))!.ownerPod!;
    for (let i = 1; i <= 60; i++) expect(await deliver(api, id, `m${i}`)).toBe(i);

    // All 60 are saved on the owner's chat-orm replica only.
    const expected = Array.from({ length: REPLICAS }, () => [] as number[]);
    expected[replicaOf(owner)] = range(1, 60);
    await expect.poll(() => storedSeqsByReplica(api, id),
        { message: 'the messages are not saved on the owner\'s replica only', ...SAVE }).toEqual(expected);

    const ready = stopPod(owner);
    await ready();
    await expect.poll(async () => (await header(api, id))?.ownerPod,
        { message: 'the restarted pod did not reclaim the conversation', timeout: 2 * MINUTE, intervals: [1000] }).toBe(owner);
    // A chat pod holds the latest 50; the 10 before them are read from chat-orm.
    const all = [...await page(api, id, 50, 0), ...await page(api, id, 50, 1)];
    expect(seqs(all), 'messages are missing after the restart').toEqual(range(1, 60));
    expect(await deliver(api, id, 'after the restart'), 'the numbering did not continue').toBe(61);
    await expect.poll(() => storedSeqs(api, replicaOf(owner), id), SAVE).toEqual(range(1, 61));
});

test('groups and custom statuses are saved by chat-orm, and load again after chat-users restarts', async ({ api }) => {
    test.setTimeout(10 * MINUTE);
    const groupId = randomUUID();
    const members = [ENV.user, ENV.chatPeerUser, ENV.readOnlyUser];
    await api.post(GROUP, { groupId, name: unique('saved group'), memberIds: members });
    await expect.poll(() => storedGroupMembers(api, groupId),
        { message: 'the group was not saved', ...SAVE }).toEqual([...members].sort());
    await api.patch(GROUP, { groupId, memberIds: [ENV.user, ENV.chatPeerUser] });
    await expect.poll(() => storedGroupMembers(api, groupId),
        { message: 'the group change was not saved', ...SAVE }).toEqual([ENV.user, ENV.chatPeerUser].sort());

    const text = await setCustomStatus(api);
    await expect.poll(() => storedStatusText(api, ENV.user),
        { message: 'the custom status was not saved', ...SAVE }).toBe(text);

    // chat-users holds groups and statuses in memory and loads them from chat-orm.
    for (const pod of ['probler-chat-users-0', 'probler-chat-users-1']) {
        const ready = stopPod(pod);
        await ready();
    }
    await expect.poll(async () => {
        const g = (await api.query<Group>(GROUP, `select * from ChatGroup where groupId=${groupId}`))
            .list.find((x) => x.groupId === groupId);
        return g ? [...(g.memberIds ?? [])].sort() : null;
    }, { message: 'the group did not load again', timeout: 2 * MINUTE, intervals: [1000] })
        .toEqual([ENV.user, ENV.chatPeerUser].sort());
    await expect.poll(async () => {
        const s = (await api.query<Status>(STAT, `select * from ChatUserStatus where userId in [${ENV.user}]`))
            .list.find((x) => x.userId === ENV.user);
        return s?.customText ?? '';
    }, { message: 'the custom status did not load again', timeout: 2 * MINUTE, intervals: [1000] }).toBe(text);
});

interface ServiceAreas { areas?: Record<string, boolean> }
interface Health { aUuid?: string; alias?: string; replica?: string; isVnet?: boolean;
    services?: { serviceToAreas?: Record<string, ServiceAreas> } }

function areasOf(h: Health, service: string): number[] {
    const areas = h.services?.serviceToAreas?.[service]?.areas ?? {};
    return Object.keys(areas).filter((a) => areas[a]).map(Number).sort((a, b) => a - b);
}

test('each ChatMsgDb area is provided only by the chat-orm replica with that number', async ({ api }) => {
    const health = (await api.query<Health>('/0/Health', 'select * from L8Health limit 500 page 0')).list;
    const chatOrm = health.filter((h) => (h.alias ?? '').startsWith('chat-orm-'));
    const msgDb = health.filter((h) => areasOf(h, 'ChatMsgDb').length > 0);
    expect(msgDb.map((h) => h.alias).sort(), 'ChatMsgDb runs outside chat-orm')
        .toEqual(chatOrm.map((h) => h.alias).sort());
    expect(chatOrm.map((h) => Number(h.replica)).sort(), 'the chat-orm replica numbers')
        .toEqual(range(0, REPLICAS - 1));
    for (const h of chatOrm) {
        const n = Number(h.replica);
        expect(h.alias, 'the alias does not carry the replica number')
            .toMatch(new RegExp(`^chat-orm-${String(n).padStart(2, '0')}(-|$)`));
        expect(areasOf(h, 'ChatMsgDb'), `${h.alias} provides other ChatMsgDb areas`).toEqual([n]);
        for (const service of ['ChatCnvDb', 'ChatGrpDb', 'ChatStatDb']) {
            expect(areasOf(h, service), `${h.alias} ${service}`).toEqual([81]);
        }
    }
    // The conversation, group and status services run only in chat-orm.
    for (const service of ['ChatCnvDb', 'ChatGrpDb', 'ChatStatDb']) {
        expect(health.filter((h) => areasOf(h, service).length > 0).map((h) => h.alias).sort(), service)
            .toEqual(chatOrm.map((h) => h.alias).sort());
    }
    // Chat pods carry their replica number in their alias and health.
    const chat = health.filter((h) => /^chat-\d\d(-|$)/.test(h.alias ?? ''));
    expect(chat.map((h) => Number(h.replica)).sort(), 'the chat replica numbers').toEqual(range(0, REPLICAS - 1));
});

/** Starts a pod of a deployed image under a name without a replica number, and returns its log once it ended. */
async function startWithoutReplica(statefulSet: string): Promise<{ log: string; exitCode: number }> {
    const image = kubectl(['get', 'statefulset', statefulSet, '-o', 'jsonpath={.spec.template.spec.containers[0].image}']);
    expect(image).not.toBe('');
    const name = `${statefulSet}-noreplica`;
    const pod = {
        apiVersion: 'v1', kind: 'Pod',
        metadata: { name, labels: { app: `${statefulSet}-e2e-noreplica` } },
        spec: {
            restartPolicy: 'Never',
            containers: [{
                name: statefulSet, image, imagePullPolicy: 'IfNotPresent',
                env: [{ name: 'NODE_IP', valueFrom: { fieldRef: { fieldPath: 'status.hostIP' } } }],
                volumeMounts: [{ name: 'hdata', mountPath: '/data' }]
            }],
            volumes: [{ name: 'hdata', emptyDir: {} }]
        }
    };
    kubectl(['delete', 'pod', name, '--ignore-not-found', '--wait=true']);
    kubectl(['apply', '-f', '-'], JSON.stringify(pod));
    try {
        let exitCode = -1;
        await expect.poll(() => {
            const out = kubectl(['get', 'pod', name, '-o',
                'jsonpath={.status.containerStatuses[0].state.terminated.exitCode}']);
            exitCode = out === '' ? -1 : Number(out);
            return exitCode;
        }, { message: `${name} did not stop`, timeout: 3 * MINUTE, intervals: [1000] }).not.toBe(-1);
        return { log: kubectl(['logs', name]), exitCode };
    } finally {
        kubectl(['delete', 'pod', name, '--ignore-not-found', '--wait=true']);
    }
}

test('chat and chat-orm stop at startup when the pod name has no replica number', async () => {
    test.setTimeout(10 * MINUTE);
    for (const [statefulSet, program] of [['probler-chat-orm', 'probler-chat-orm'], ['probler-chat', 'probler-chat']]) {
        const { log, exitCode } = await startWithoutReplica(statefulSet);
        expect(exitCode, `${program} did not fail`).not.toBe(0);
        // The only output is the error: it stopped before it joined the vnet,
        // and chat-orm before it started Postgres. The ANTHROPIC_API_KEY warning
        // is printed when the program loads, before main runs.
        const lines = log.split('\n').filter((l) => l.trim() !== '' && !l.includes('ANTHROPIC_API_KEY'));
        expect(lines, `${program} did more than stop`).toHaveLength(1);
        expect(lines[0]).toContain(`${program} cannot start:`);
        expect(lines[0]).toContain('replica number');
        expect(lines[0]).toContain(`${statefulSet}-noreplica`);
    }
});
