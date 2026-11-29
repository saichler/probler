/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Chat conversations through the API and real browsers: reads by ID, lists,
// the sidebar and the sync hold only the requester's conversations; header
// pushes reach the members' registered browsers and nobody else.

import { randomUUID } from 'crypto';
import { test, expect } from '../../fixtures/test';
import { ENV } from '../../fixtures/env';
import { Api } from '../../fixtures/api';
import { createConversation, postMessages } from '../../pages/Chat';
import {
    CONV, LIVE, Conversation, createGroupConversation, expectPush, header, listIds, openLivePage, page, pushesOf,
    rename, seqs, setRegistration, unique
} from '../../fixtures/chatapi';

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

test.describe('chat conversation reads', () => {
    test('a conversation is read by its id, with other criteria applied, by its members only', async ({ api }) => {
        const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('by id'));
        await postMessages(api, id, ['one', 'two', 'three']);
        for (const [who, member] of [['creator', api], ['peer', peer]] as const) {
            await expect.poll(async () => Number((await header(member, id))?.lastSeq),
                { message: `the ${who} does not see the latest header`, timeout: LIVE }).toBe(3);
        }
        expect(await header(viewer, id), 'a non-member read the conversation').toBeNull();
        expect(await listIds(api, `conversationId=${id} and lastSeq=3`)).toEqual([id]);
        expect(await listIds(api, `conversationId=${id} and lastSeq>3`), 'the other criteria were ignored').toEqual([]);
    });

    test('a list holds every matching conversation of the requester and nobody else\'s', async ({ api }) => {
        const key = unique('list').replace(' ', '-');
        const a = await createConversation(api, ENV.user, ENV.chatPeerUser, `${key}-a`);
        const b = await createConversation(api, ENV.user, ENV.chatPeerUser, `${key}-b`);
        const c = await createConversation(api, ENV.user, ENV.chatPeerUser, `${key}-c`);
        for (const [user, member] of [[ENV.user, api], [ENV.chatPeerUser, peer]] as const) {
            expect(await listIds(member, `members.userId=${user}`)).toEqual(expect.arrayContaining([a, b, c]));
        }
        expect((await listIds(api, `members.userId=${ENV.user} and (title=${key}-a or title=${key}-b)`)).sort())
            .toEqual([a, b].sort());
        // A list that is correct once must stay correct after an update.
        await rename(api, c, `${key}-a`);
        expect((await listIds(api, `members.userId=${ENV.user} and (title=${key}-a or title=${key}-b)`)).sort())
            .toEqual([a, b, c].sort());

        const mine = await listIds(viewer, `members.userId=${ENV.readOnlyUser}`);
        expect(mine.filter((id) => [a, b, c].includes(id)), 'the viewer lists a conversation of others').toEqual([]);
        const r = await viewer.send('GET', CONV,
            { text: `select * from ChatConversation where members.userId=${ENV.user}` });
        expect((r.json?.list || []).length, 'the viewer read the operator\'s list').toBe(0);
    });

    test('the sidebar shows the conversation unread until it is read', async ({ api }) => {
        const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('sidebar'));
        await postMessages(api, id, ['unread']);
        const unread = async (who: Api) => (await who.query<{ unreadConversationIds?: string[] }>('/81/ChatPeer',
            'select * from ChatPeer limit 30 page 0')).list.some((p) => (p.unreadConversationIds || []).includes(id));
        await expect.poll(() => unread(peer), { message: 'not unread for the peer', timeout: LIVE }).toBe(true);
        expect(await unread(api), 'unread for its sender').toBe(false);
        expect(await unread(viewer), 'in a non-member\'s sidebar').toBe(false);
        await peer.patch(CONV, { conversationId: id, members: [{ userId: ENV.chatPeerUser, lastReadSeq: 1 }] });
        await expect.poll(() => unread(peer), { message: 'still unread after it was read', timeout: LIVE }).toBe(false);
    });

    test('the sync returns a member\'s conversation and its missed messages, and nothing to others', async ({ api }) => {
        const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('sync'));
        await postMessages(api, id, ['first', 'second']);
        interface Sync { conversationId: string; messages?: { body?: string }[]; conversation?: Conversation }
        const latest = (who: Api) => who.send('GET', '/81/ChatSync',
            { text: `select * from ChatSync where conversationId in [${id}]` });
        expect(((await latest(peer)).json?.list || []).map((s: Sync) => s.conversationId)).toEqual([id]);
        expect((await latest(viewer)).json?.list || [], 'a non-member synced the conversation').toEqual([]);

        const gap = { text: `select * from ChatSync where conversationId=${id} and notifSeq>0 and lastMsgSeq=0` };
        const r = await peer.send('GET', '/81/ChatSync', gap);
        expect(r.status, r.text).toBe(200);
        const sync: Sync = r.json.list ? r.json.list[0] : r.json;
        expect(sync.conversation?.conversationId).toBe(id);
        expect((sync.messages || []).map((m) => m.body)).toEqual(['first', 'second']);
        expect((await viewer.send('GET', '/81/ChatSync', gap)).text, 'a non-member filled the gap').not.toContain('second');
    });

    test('a conversation query with having is refused with the reason', async ({ api }) => {
        const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('having'));
        const r = await api.send('GET', CONV, { text: 'select title,count(conversationId) from ChatConversation ' +
            `where conversationId=${id} group-by title having lastSeq>0` });
        expect(r.text).toContain('cannot use having');
    });

    test('messages older than the chat pod keeps in memory are paged from the database', async ({ api }) => {
        // The pod keeps the latest 50 messages of a conversation; 65 cross that.
        const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('older'));
        for (let first = 1; first <= 65; first++) {
            await api.post('/81/ChatMsg', { messageId: randomUUID(), conversationId: id, body: `m${first}` });
        }
        await expect.poll(async () => Number((await header(api, id))?.lastSeq), { timeout: LIVE }).toBe(65);
        const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
        // New messages reach the database within about a second.
        await expect.poll(async () => seqs(await page(api, id, 10, 5)), { timeout: LIVE }).toEqual(range(6, 15));
        expect(seqs(await page(api, id, 10, 6))).toEqual(range(1, 5));
        expect(seqs(await page(api, id, 10, 0, ' and seq<11'))).toEqual(range(1, 10));
        expect(seqs(await page(api, id, 10))).toEqual(range(56, 65));
    });
});

test.describe('chat conversation pushes', () => {
    test('a new and a changed conversation are pushed live to its members only', async ({ api, browser }) => {
        const member = await openLivePage(browser, ENV.chatPeerUser, ENV.chatPeerPass);
        const other = await openLivePage(browser, ENV.readOnlyUser, ENV.readOnlyPass);
        try {
            const id = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('push'));
            await expectPush(member.pushes, id, 0, 'the member got no push of the new conversation');
            const from = member.pushes.length;
            await rename(api, id, unique('renamed'));
            await expectPush(member.pushes, id, from, 'the member got no push of the change');
            expect(pushesOf(member.pushes, id).every((p) => p.hasRecord), 'a push without its record').toBe(true);
            // A later push that the other user must get: its live updates work,
            // and anything it wrongly got before has arrived too.
            const own = await createConversation(api, ENV.user, ENV.readOnlyUser, unique('control'));
            await expectPush(other.pushes, own, 0, 'the other user gets no pushes at all');
            expect(pushesOf(other.pushes, id), 'a non-member got the conversation').toEqual([]);
        } finally {
            await member.close();
            await other.close();
        }
    });

    test('a paged registration gets only its page, and an unregistered one nothing', async ({ api, browser }) => {
        const groupId = randomUUID();
        const users = [ENV.user, ENV.chatPeerUser];
        // Three chat pods: two of four conversations share one, and pages are per pod.
        const byPod = new Map<string, string[]>();
        for (let i = 0; i < 4; i++) {
            const id = await createGroupConversation(api, groupId, users, `z${i}`);
            const pod = (await header(api, id))!.ownerPod!;
            expect(pod, 'the conversation has no owner pod').toBeTruthy();
            byPod.set(pod, [...(byPod.get(pod) || []), id]);
        }
        const [shown, hidden] = [...byPod.values()].find((ids) => ids.length > 1)!;
        await rename(api, shown, 'a1');
        await rename(api, hidden, 'b1');

        const live = await openLivePage(browser, ENV.chatPeerUser, ENV.chatPeerPass);
        const mine = `from ChatConversation where members.userId=${ENV.chatPeerUser}`;
        const paged = `select * ${mine} and groupId=${groupId} sort-by title limit 1 page 0`;
        try {
            await setRegistration(live.page, paged, 'e2e-paged', true);
            await setRegistration(live.page, `select count(conversationId) ${mine}`, live.registerId, false);
            let from = live.pushes.length;
            await rename(api, hidden, 'b2');
            await rename(api, shown, 'a2');
            await expectPush(live.pushes, shown, from, 'no push of the conversation on the page');
            expect(pushesOf(live.pushes, hidden, from), 'a push of a conversation that is not on the page').toEqual([]);

            await setRegistration(live.page, paged, 'e2e-paged', false);
            from = live.pushes.length;
            await rename(api, shown, 'a3');
            // Register again for the control push, which comes after any wrong one.
            await setRegistration(live.page, paged, 'e2e-paged', true);
            await rename(api, shown, 'a4');
            await expectPush(live.pushes, shown, from, 'no push after registering again');
            expect(pushesOf(live.pushes, shown, from).length, 'a push while unregistered').toBe(1);
        } finally {
            await live.close();
        }
    });

    test('a removed group member loses the conversation and its pushes, an added one gets them', async ({ api, browser }) => {
        const groupId = randomUUID();
        await api.post('/81/ChatGroup', { groupId, name: unique('group'), memberIds: [ENV.user, ENV.chatPeerUser] });
        let id = '';
        await expect.poll(async () => {
            id = (await listIds(peer, `members.userId=${ENV.chatPeerUser} and groupId=${groupId}`))[0] ?? '';
            return id;
        }, { message: 'the group conversation was never created', timeout: LIVE }).not.toBe('');

        const removed = await openLivePage(browser, ENV.chatPeerUser, ENV.chatPeerPass);
        const added = await openLivePage(browser, ENV.readOnlyUser, ENV.readOnlyPass);
        try {
            // Also registered by the conversation's id, which matches whoever the members are.
            await setRegistration(removed.page, `select * from ChatConversation where conversationId=${id}`, 'e2e-byid', true);
            await api.patch('/81/ChatGroup', { groupId, memberIds: [ENV.user, ENV.readOnlyUser] });
            await expect.poll(async () => !!(await header(viewer, id)),
                { message: 'the added member cannot read it', timeout: LIVE }).toBe(true);
            expect(await header(peer, id), 'the removed member still reads it').toBeNull();
            expect(await listIds(peer, `members.userId=${ENV.chatPeerUser}`)).not.toContain(id);
            expect(await listIds(viewer, `members.userId=${ENV.readOnlyUser}`)).toContain(id);
            const posted = randomUUID();
            await peer.send('POST', '/81/ChatMsg', { messageId: posted, conversationId: id, body: 'not a member' });

            const fromRemoved = removed.pushes.length;
            const fromAdded = added.pushes.length;
            await rename(api, id, unique('after'));
            await expectPush(added.pushes, id, fromAdded, 'the added member got no push');
            const control = await createConversation(api, ENV.user, ENV.chatPeerUser, unique('control'));
            await expectPush(removed.pushes, control, 0, 'the removed member gets no pushes at all');
            expect(pushesOf(removed.pushes, id, fromRemoved), 'the removed member still gets pushes').toEqual([]);
            expect((await page(api, id, 50)).map((m) => m.messageId), 'the removed member posted').not.toContain(posted);
        } finally {
            await removed.close();
            await added.close();
        }
    });
});
