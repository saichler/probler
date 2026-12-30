/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// The chat stack under real pod events, and what chat-orm has stored, read
// through the web API: run with `npm run test:stack`, alone (these specs
// restart, crash and remove chat pods). A conversation that moves to another
// chat pod loses its earlier messages: they stay on the chat-orm replica of its
// previous owner and are not copied (plans/chat-message-replicas.md, limit 13).

import { randomUUID } from 'crypto';
import { test, expect } from '../../fixtures/test';
import { ENV } from '../../fixtures/env';
import { Api } from '../../fixtures/api';
import { createConversation, openUserPage, Chat } from '../../pages/Chat';
import { CONV, LIVE, MSG, createGroupConversation, deliver, header, listIds, page, seqs, unique } from '../../fixtures/chatapi';
import { crashPod, kubectl, scaleChat, stopPod, waitPodGone } from '../../fixtures/kube';
import { REPLICAS, range, replicaOf, storedLastSeq, storedMembers, storedSeqs, storedSeqsByReplica } from '../../fixtures/chatstore';

const MINUTE = 60_000;
const SAVE = { timeout: 20_000, intervals: [500] }; // the 1s write-behind, with room

let peer: Api;
let viewer: Api;

test.beforeAll(async () => {
    peer = await Api.login(ENV.chatPeerUser, ENV.chatPeerPass);
    viewer = await Api.login(ENV.readOnlyUser, ENV.readOnlyPass);
});

test.afterAll(async () => {
    await peer?.dispose();
    await viewer?.dispose();
});

/** A conversation whose members are stored, unread: read positions changed later are new changes. */
async function storedConversation(api: Api, title: string): Promise<string> {
    const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique(title));
    await expect.poll(() => storedMembers(api, id), { message: 'the new members were not saved at once', ...SAVE })
        .toEqual({ [ENV.user]: 0, [ENV.chatPeerUser]: 0 });
    return id;
}

/** The conversation, its members and its access are intact after its pod went through an event. */
async function expectHeaderIntact(api: Api, id: string): Promise<void> {
    for (const member of [api, peer]) {
        await expect.poll(async () => !!(await header(member, id)),
            { message: 'a member cannot read the conversation', timeout: 2 * MINUTE, intervals: [1000] }).toBe(true);
    }
    expect((await header(api, id))!.members!.map((m) => m.userId).sort()).toEqual([ENV.user, ENV.chatPeerUser].sort());
    expect(await header(viewer, id), 'a non-member can read it').toBeNull();
    expect(await listIds(api, `members.userId=${ENV.user}`)).toContain(id);
}

/** Everything that must hold after the conversation's pod went through an event and kept it. */
async function expectIntact(api: Api, id: string, count: number): Promise<void> {
    await expectHeaderIntact(api, id);
    expect(seqs(await page(api, id, 50)), 'messages are missing').toEqual(range(1, count));
    expect(await deliver(api, id, 'after the event'), 'the numbering did not continue').toBe(count + 1);
}

/**
 * What must hold after the conversation moved from one chat pod to another: it
 * works and its numbering continues, but its `count` earlier messages are not
 * returned. They stay on the chat-orm replica of the previous owner, and the
 * new message is saved only on the new owner's replica.
 */
async function expectMoved(api: Api, id: string, count: number, from: string): Promise<void> {
    await expectHeaderIntact(api, id);
    const to = (await header(api, id))!.ownerPod!;
    expect(to, 'the conversation did not move').not.toBe(from);
    expect(seqs(await page(api, id, 50)), 'the earlier messages were returned after the move').toEqual([]);
    expect(await deliver(api, id, 'after the move'), 'the numbering did not continue').toBe(count + 1);
    const expected = Array.from({ length: REPLICAS }, () => [] as number[]);
    expected[replicaOf(from)] = range(1, count);
    expected[replicaOf(to)] = [count + 1];
    await expect.poll(() => storedSeqsByReplica(api, id),
        { message: 'the messages are not saved on the owners\' replicas only', ...SAVE }).toEqual(expected);
}

test('every chat-orm replica stores without a cache', async () => {
    for (let r = 0; r < REPLICAS; r++) {
        const log = kubectl(['logs', `probler-chat-orm-${r}`, '-c', 'probler-chat-orm']);
        expect((log.match(/ORM Activated for Chat/g) || []).length, `the log of replica ${r} does not cover the start`)
            .toBeGreaterThanOrEqual(4);
        expect(log, `replica ${r}`).not.toContain('Cache enabled for Chat');
    }
});

test('messages save the header at once and the read positions about 5 minutes later', async ({ api }) => {
    test.setTimeout(10 * MINUTE);
    const id = await storedConversation(api, 'positions');
    const start = Date.now();
    for (let i = 1; i <= 3; i++) expect(await deliver(api, id, `m${i}`)).toBe(i);
    await expect.poll(() => storedLastSeq(api, id), { message: 'the header was not saved', ...SAVE }).toBe(3);
    expect(await storedMembers(api, id), 'a header save changed the members').toEqual({ [ENV.user]: 0, [ENV.chatPeerUser]: 0 });
    const live = (await header(api, id))!.members!.find((m) => m.userId === ENV.user);
    expect(Number(live?.lastReadSeq), 'the live position is wrong').toBe(3);

    await expect.poll(async () => (await storedMembers(api, id))[ENV.user],
        { message: 'the read position was never saved', timeout: 7 * MINUTE, intervals: [5000] }).toBe(3);
    const took = Date.now() - start;
    expect(took, 'saved too early').toBeGreaterThan(4.5 * MINUTE);
    expect(took, 'saved too late').toBeLessThan(6 * MINUTE);
    expect(await storedMembers(api, id)).toEqual({ [ENV.user]: 3, [ENV.chatPeerUser]: 0 });
});

test('a group member change is saved at once, and a removed member stays removed after a restart', async ({ api }) => {
    test.setTimeout(12 * MINUTE);
    const groupId = randomUUID();
    await api.post('/81/ChatGroup', { groupId, name: unique('stored group'),
        memberIds: [ENV.user, ENV.readOnlyUser, ENV.chatPeerUser] });
    let id = '';
    await expect.poll(async () => {
        id = (await listIds(api, `members.userId=${ENV.user} and groupId=${groupId}`))[0] ?? '';
        return id;
    }, { timeout: LIVE }).not.toBe('');
    await expect.poll(async () => Object.keys(await storedMembers(api, id)).sort(), SAVE)
        .toEqual([ENV.user, ENV.chatPeerUser, ENV.readOnlyUser].sort());

    await api.patch('/81/ChatGroup', { groupId, memberIds: [ENV.user, ENV.readOnlyUser] });
    await expect.poll(async () => await header(peer, id), { timeout: LIVE }).toBeNull();
    await expect.soft.poll(async () => Object.keys(await storedMembers(api, id)).sort(),
        { message: 'the stored members are not the new ones', ...SAVE }).toEqual([ENV.user, ENV.readOnlyUser].sort());

    // A conversation of the removed member on the same pod: reading it shows that
    // their token works there, so a refusal of the group is not a token error.
    const owner = (await header(api, id))!.ownerPod!;
    let own = '';
    for (let i = 0; i < 40 && !own; i++) {
        const candidate = await storedConversation(api, 'own');
        if ((await header(api, candidate))!.ownerPod === owner) own = candidate;
    }
    expect(own, `no conversation was assigned to ${owner}`).not.toBe('');

    const ready = stopPod(owner);
    await ready();
    await expect.poll(async () => !!(await header(viewer, id)), { timeout: 2 * MINUTE, intervals: [1000] }).toBe(true);
    const again = await Api.login(ENV.chatPeerUser, ENV.chatPeerPass);
    try {
        for (const [token, removed] of [['a token from before', peer], ['a new token', again]] as const) {
            await expect.poll(async () => !!(await header(removed, own)),
                { message: `${token} does not work after the restart`, timeout: MINUTE, intervals: [1000] }).toBe(true);
            expect(await header(removed, id), `the removed member reads the group with ${token}`).toBeNull();
            const listed = await listIds(removed, `members.userId=${ENV.chatPeerUser}`);
            expect(listed, `the list with ${token} lacks their own conversation`).toContain(own);
            expect(listed, `the removed member lists the group with ${token}`).not.toContain(id);
            const posted = randomUUID();
            await removed.send('POST', MSG, { messageId: posted, conversationId: id, body: 'not a member' });
            // A member's later message has arrived, so the removed member's would have too.
            await deliver(api, id, `after ${token}`);
            expect((await page(api, id, 50)).map((m) => m.messageId), `the removed member posted with ${token}`)
                .not.toContain(posted);
        }
    } finally {
        await again.dispose();
    }
});

test('messages sent right after a conversation is created are saved with its latest data', async ({ api }) => {
    test.setTimeout(5 * MINUTE);
    const users = [ENV.user, ENV.chatPeerUser].sort();
    for (let n = 1; n <= 5; n++) {
        const id = randomUUID();
        await api.post(CONV, { conversationId: id, peerKind: 1, peerKey: users.join('|'), title: unique('at once') });
        // Messages before, during and after the first save (a PUT): later ones are saved by PATCH.
        // Sent until the first save shows, which takes about one write-behind flush;
        // bounded by time, because a message and a read take only a few milliseconds.
        let sent = 0;
        const until = Date.now() + SAVE.timeout;
        while (Date.now() < until && await storedLastSeq(api, id) < 0) {
            sent++;
            expect(await deliver(api, id, `m${sent}`)).toBe(sent);
        }
        expect(await storedLastSeq(api, id), 'the conversation was never saved').toBeGreaterThanOrEqual(0);
        for (let more = 0; more < 3; more++) {
            sent++;
            expect(await deliver(api, id, `m${sent}`)).toBe(sent);
        }
        // Well before the 5-minute PUT, which would hide a lost update.
        await expect.poll(() => storedLastSeq(api, id), { message: `conversation ${n}: the latest update is not saved`, ...SAVE })
            .toBe(sent);
        expect(Object.keys(await storedMembers(api, id)).sort()).toEqual(users);
    }
});

test('a graceful restart saves the read positions and keeps the conversation on its pod', async ({ api }) => {
    test.setTimeout(8 * MINUTE);
    const id = await storedConversation(api, 'restart');
    const owner = (await header(api, id))!.ownerPod!;
    const start = Date.now();
    for (let i = 1; i <= 3; i++) expect(await deliver(api, id, `m${i}`)).toBe(i);
    await expect.poll(() => storedLastSeq(api, id), SAVE).toBe(3);
    expect((await storedMembers(api, id))[ENV.user], 'saved before the restart').toBe(0);

    const ready = stopPod(owner);
    await expect.poll(async () => (await storedMembers(api, id))[ENV.user],
        { message: 'the shutdown did not save the read position', ...SAVE }).toBe(3);
    expect(Date.now() - start, 'too slow to tell the shutdown save from the timed one').toBeLessThan(4.5 * MINUTE);
    await ready();
    await expectIntact(api, id, 3);
    expect((await header(api, id))!.ownerPod, 'the pod did not reclaim its conversation').toBe(owner);
});

test('a file can still be downloaded after its chat pod restarts', async ({ api }) => {
    test.setTimeout(8 * MINUTE);
    const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('file restart'));
    const owner = (await header(api, id))!.ownerPod!;
    const messageId = randomUUID();
    const content = Buffer.from(`kept ${messageId}`).toString('base64');
    await api.post(MSG, { messageId, conversationId: id, body: 'a file', attachments: [{ fileName: 'kept.txt', content }] });
    const stored = async () => {
        const r = await peer.send('GET', MSG,
            { text: `select * from ChatMessage where conversationId=${id} and messageId=${messageId}` });
        return r.status === 200 ? r.json?.list?.[0]?.attachments?.[0]?.content : r.text;
    };
    await expect.poll(stored, { message: 'the file is not stored', timeout: LIVE }).toBe(content);
    await stopPod(owner)();
    await expect.poll(stored, { message: 'the file is gone after the restart', timeout: 2 * MINUTE, intervals: [1000] }).toBe(content);
    expect((await header(api, id))!.ownerPod, 'the pod did not reclaim its conversation').toBe(owner);
});

test('a crashed chat pod comes back with its conversations, members and messages', async ({ api }) => {
    test.setTimeout(8 * MINUTE);
    const id = await storedConversation(api, 'crash');
    const owner = (await header(api, id))!.ownerPod!;
    for (let i = 1; i <= 3; i++) expect(await deliver(api, id, `m${i}`)).toBe(i);
    await expect.poll(() => storedLastSeq(api, id), SAVE).toBe(3);
    await expect.poll(() => storedSeqs(api, replicaOf(owner), id), SAVE).toEqual([1, 2, 3]);
    await crashPod(owner);
    await expectIntact(api, id, 3);
});

test('the conversations of a lost chat pod move without their earlier messages, and an open browser keeps getting messages', async ({ api, browser }) => {
    test.setTimeout(12 * MINUTE);
    const lost = 'probler-chat-2';
    let id = '';
    let title = '';
    for (let i = 0; i < 40 && !id; i++) {
        title = unique('lost');
        const candidate = await createConversation(api, ENV.user, ENV.chatPeerUser, title);
        if ((await header(api, candidate))!.ownerPod === lost) id = candidate;
    }
    expect(id, `no conversation was assigned to ${lost}`).not.toBe('');
    for (let i = 1; i <= 3; i++) expect(await deliver(api, id, `m${i}`)).toBe(i);
    await expect.poll(() => storedLastSeq(api, id), SAVE).toBe(3);
    await expect.poll(() => storedSeqs(api, replicaOf(lost), id), SAVE).toEqual([1, 2, 3]);

    const other = await openUserPage(browser, ENV.chatPeerUser, ENV.chatPeerPass);
    try {
        const chat = new Chat(other.page);
        await chat.open();
        await chat.openPeer(ENV.userName);
        await chat.conversation(title).click();
        await expect(chat.message('m3')).toBeVisible({ timeout: LIVE });

        scaleChat(2);
        await waitPodGone(lost);
        await expect.poll(async () => (await header(api, id))?.ownerPod ?? lost,
            { message: 'the conversation never moved', timeout: 2 * MINUTE, intervals: [1000] }).not.toBe(lost);
        await expectMoved(api, id, 3, lost);
        const text = unique('live after the loss');
        await deliver(api, id, text);
        await expect(chat.message(text), 'the open browser got no message after the move').toBeVisible({ timeout: MINUTE });
    } finally {
        await other.close();
        scaleChat(3);
    }
    expect(await deliver(api, id, 'after the pod is back')).toBe(6);
    expect((await header(api, id))!.ownerPod, 'the returned pod took the conversation back').not.toBe(lost);
    // The new owner restarts and reclaims it: the messages saved since the move are kept.
    const owner = (await header(api, id))!.ownerPod!;
    const ready = stopPod(owner);
    await ready();
    await expectHeaderIntact(api, id);
    expect((await header(api, id))!.ownerPod, 'the new owner did not reclaim the conversation').toBe(owner);
    expect(seqs(await page(api, id, 50)), 'the messages since the move were not reloaded').toEqual([4, 5, 6]);
});

test('a memory-heavy chat pod hands idle conversations over, writable and without their earlier messages', async ({ api }) => {
    test.setTimeout(40 * MINUTE);
    // 16 conversations of 50 x 800KB on one pod: over 600MB, past the 500MB
    // floor and twice what the other pods use.
    const groupId = randomUUID();
    const byPod = new Map<string, string[]>();
    let heavy: string[] = [];
    let pod = '';
    for (let i = 0; i < 60 && heavy.length < 16; i++) {
        const id = await createGroupConversation(api, groupId, [ENV.user, ENV.chatPeerUser], `heavy ${i}`);
        pod = (await header(api, id))!.ownerPod!;
        byPod.set(pod, [...(byPod.get(pod) || []), id]);
        heavy = byPod.get(pod)!;
    }
    expect(heavy.length, 'no pod got 16 conversations').toBe(16);
    const body = 'x'.repeat(800 * 1024);
    for (const id of heavy) {
        for (let i = 1; i <= 50; i++) {
            await api.post('/81/ChatMsg', { messageId: randomUUID(), conversationId: id, body: `[${i}] ${body}` });
        }
        await expect.poll(async () => Number((await header(api, id))?.lastSeq),
            { message: 'the messages did not arrive', timeout: MINUTE }).toBe(50);
    }
    let moved: string[] = [];
    await expect.poll(async () => {
        const owners = await Promise.all(heavy.map(async (id) => (await header(api, id))?.ownerPod));
        moved = heavy.filter((_, i) => !!owners[i] && owners[i] !== pod);
        return moved.length;
    }, { message: `no conversation left ${pod}`, timeout: 15 * MINUTE, intervals: [10_000] }).toBeGreaterThan(0);
    test.info().annotations.push({ type: 'moved', description: `${moved.length} of 16 left ${pod}` });

    // A conversation that stayed has all its messages; one that moved has none of
    // its earlier ones, which stay on the heavy pod's chat-orm replica. More can
    // move while this runs, so each one's owner is read again here.
    for (const id of heavy) {
        if ((await header(api, id))?.ownerPod !== pod && !moved.includes(id)) moved.push(id);
        const got: number[] = [];
        for (let p = 0; p < 5; p++) {
            for (const m of await page(api, id, 10, p)) {
                expect(m.body!.length, 'a message was cut').toBeGreaterThan(body.length);
                got.push(Number(m.seq));
            }
        }
        const expected = moved.includes(id) ? [] : range(1, 50);
        expect(got.sort((a, b) => a - b), `messages of ${id}`).toEqual(expected);
        expect(await header(peer, id), 'the other member cannot read it').not.toBeNull();
        expect(await header(viewer, id), 'a non-member can read it').toBeNull();
    }
    for (const id of moved) {
        const messageId = randomUUID();
        await api.post('/81/ChatMsg', { messageId, conversationId: id, body: 'after the move' });
        await expect.poll(async () => Number((await header(api, id))?.lastSeq), { timeout: MINUTE }).toBe(51);
        const to = (await header(api, id))!.ownerPod!;
        const expected = Array.from({ length: REPLICAS }, () => [] as number[]);
        expected[replicaOf(pod)] = range(1, 50);
        expected[replicaOf(to)] = [51];
        await expect.poll(() => storedSeqsByReplica(api, id),
            { message: `the messages of ${id} are not on the owners' replicas only`, ...SAVE }).toEqual(expected);
    }
    expect((await listIds(api, `members.userId=${ENV.user} and groupId=${groupId}`)).sort())
        .toEqual([...byPod.values()].flat().sort());
});
