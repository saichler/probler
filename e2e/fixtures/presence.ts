/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Who is online, as the chat of every node of the 3-node KIND cluster shows it, on
// desktop and mobile.

import { Browser, Page, expect } from '@playwright/test';
import { Api } from './api';
import { unique } from './chatapi';
import { ENV } from './env';
import { NODES } from './nodes';
import { waitForDesktopReady, waitForMobileReady } from './test';
import { Chat, TANTO, createConversation, openUserPage } from '../pages/Chat';

const MINUTE = 60_000;
/** chat-users checks every 30s for users it has not heard from for 150s, counted from the first check of a new leader. */
const WATCH = 4 * MINUTE;
/** The time for the services to answer again after a crash. */
const READY = 3 * MINUTE;
/** The most time that one presenceIsRight can take. */
export const PRESENCE_ROUND = 2 * WATCH + READY + 4 * MINUTE;

interface View { where: string; page: Page; mobile: boolean }

/** Opens the chat again, as a user does, and returns whether it shows the second user online. */
async function showsOnline(view: View): Promise<boolean> {
    await view.page.reload();
    await (view.mobile ? waitForMobileReady(view.page) : waitForDesktopReady(view.page));
    const chat = new Chat(view.page, view.mobile);
    await chat.open();
    // A status that did not load yet looks like offline. Tanto is always online, and loads with the others.
    const online = /l8chat-dot-online/;
    await expect(chat.peer(TANTO).locator('.l8chat-dot'), `${view.where}: the statuses did not load`).toHaveClass(online);
    const dot = chat.peer(ENV.chatPeerName).locator('.l8chat-dot');
    await expect(dot).toBeVisible();
    return expect(dot).toHaveClass(online, { timeout: 3000 }).then(() => true, () => false);
}

/** Opens the chat of every view again and again until one shows the user as asked; returns where that was. */
async function whereShown(views: View[], online: boolean, timeout: number): Promise<string[]> {
    const end = Date.now() + timeout;
    return (await Promise.all(views.map(async (view) => {
        while (Date.now() < end) if (await showsOnline(view) === online) return [view.where];
        return [];
    }))).flat();
}

/**
 * Connects a user through a node, who leaves later. The chat of every node, on desktop and
 * mobile, must show the user online all the time until then, and offline after it. When the
 * elected leader does not get the user's reports, it sets a connected user to offline.
 */
export async function presenceIsRight(browser: Browser, node: string): Promise<void> {
    const open: { close: () => Promise<void> }[] = [];
    try {
        // A conversation makes the user a peer, so the others' chat shows the presence.
        const api = await Api.login(ENV.user, ENV.pass, node);
        await createConversation(api, ENV.user, ENV.chatPeerUser, unique('presence')).finally(() => api.dispose());
        const user = await openUserPage(browser, ENV.chatPeerUser, ENV.chatPeerPass, false, node);
        open.push(user);
        await new Chat(user.page).open();
        const views = await Promise.all(NODES.flatMap((n) => [false, true].map(async (mobile) => {
            const opened = await openUserPage(browser, ENV.user, ENV.pass, mobile, n);
            open.push(opened);
            return { where: `${n} ${mobile ? 'mobile' : 'desktop'}`, page: opened.page, mobile };
        })));
        const everywhere = views.map((v) => v.where);

        expect(await whereShown(views, true, READY), 'the user never came online').toEqual(everywhere);
        expect(await whereShown(views, false, WATCH), `connected through ${node}, but shown offline`).toEqual([]);
        await user.close();
        expect(await whereShown(views, false, WATCH), `left ${node}, but not shown offline everywhere`).toEqual(everywhere);
    } finally {
        await Promise.all(open.map((p) => p.close()));
    }
}
