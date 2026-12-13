/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 RyanAHayden
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Everything vimcord needs from Discord's own code, found by what it does rather than by patching it. If Discord
// renames something, only the action using it stops working (with a toast), not the whole plugin.

import { Logger } from "@utils/Logger";
import { Channel, Message } from "@vencord/discord-types";
import { filters, findByCodeLazy, findByPropsLazy, findLazy, findStoreLazy, mapMangledModuleLazy } from "@webpack";
import { ChannelStore, ComponentDispatch, FluxDispatcher, MediaEngineStore, MessageStore, RTCConnectionStore, SelectedChannelStore, showToast } from "@webpack/common";

export const logger = new Logger("VimCord");

// Discord's keybind table: { SERVER_NEXT: { binds: ["mod+alt+down", ...], action(event, combo) }, ... }
const Keybinds: Record<string, { binds: string[]; action?(e: any, combo: string): unknown; }> =
    findLazy(m => m?.SERVER_NEXT?.action && m?.CHANNEL_NEXT?.action && m?.QUICKSWITCHER_SHOW?.action);

// the helpers behind Discord's own message shortcuts (keyboard mode's r/e/p/backspace...). They take
// (channel, message, event) and read event.shiftKey the way Discord's shortcuts do: shift skips the confirm on
// delete/pin and the mention on reply.
const MessageShortcuts: Record<"reply" | "edit" | "delete" | "pin" | "forward" | "openThread" | "createThread", (channel: Channel, message: Message, event: any) => void> =
    mapMangledModuleLazy(["confirmPin(", "startEditMessageRecord("], {
        reply: filters.byCode(".FOCUS_CHANNEL_TEXT_AREA"),
        edit: filters.byCode("startEditMessageRecord("),
        delete: filters.byCode("confirmDelete("),
        pin: filters.byCode("confirmPin("),
        forward: filters.byCode('source:"message-actions"'),
        openThread: filters.byCode("castMessageIdAsChannelId("),
        createThread: filters.byCode('"Message")'),
    });

const markUnreadFn: (channelId: string, messageId: string) => Promise<void> = findByCodeLazy("Marking unread");

const VoiceActions: { disconnect(): void; } = findByPropsLazy("selectVoiceChannel", "disconnect");
// call(channelId, video, ring, recipientId): joins the DM's call, ringing the others if ring is set
const CallActions: { call(channelId: string, video: boolean, ring: boolean, recipientId?: string): void; } = findByPropsLazy("call", "ring", "stopRinging");
const MediaActions: { setVideoEnabled(on: boolean): void; } = findByPropsLazy("toggleSelfMute", "setVideoEnabled");
const ApplicationStreamingStore = findStoreLazy("ApplicationStreamingStore") as { getCurrentUserActiveStream(): unknown; };
const stopOwnStream: () => void = findByCodeLazy("getCurrentUserActiveStream();null!=");

export const LayerStore = findStoreLazy("LayerStore") as { hasLayers(): boolean; };

const fakeEvent = (shiftKey = false) => ({
    preventDefault() { },
    stopPropagation() { },
    shiftKey,
    repeat: false,
    target: document.body,
});

export function toast(text: string, critical = false) {
    showToast({ text: `vimcord: ${text}`, ...(critical && { variant: "critical" }) } as any);
}

function unavailable(what: string, err: unknown) {
    logger.error(`${what} failed (Discord may have changed)`, err);
    toast(`${what} isn't available`, true);
}

/** Runs one of Discord's built-in keybind actions by name, e.g. "CHANNEL_NEXT". */
export function keybind(name: string, combo?: string) {
    try {
        const k = Keybinds[name];
        if (!k?.action) throw new Error(`no keybind ${name}`);
        k.action(fakeEvent(), combo ?? k.binds[0]);
    } catch (e) {
        unavailable(name.toLowerCase().replaceAll("_", " "), e);
    }
}

/** Discord's Ctrl-U: the member list, or in a DM the profile sidebar. Its keybind fails when run from here, so this
 * sends the action that keybind ends with */
export function toggleMembers() {
    const dm = ChannelStore.getChannel(SelectedChannelStore.getChannelId())?.isDM();
    try {
        FluxDispatcher.dispatch({ type: dm ? "USER_PROFILE_SIDEBAR_TOGGLE_SECTION" : "CHANNEL_TOGGLE_MEMBERS_SECTION" } as any);
    } catch (e) {
        unavailable(dm ? "profile sidebar" : "member list", e);
    }
}

export function messageShortcut(name: keyof typeof MessageShortcuts, message: Message, shift = false) {
    const channel = ChannelStore.getChannel(message.channel_id);
    try {
        MessageShortcuts[name](channel, message, fakeEvent(shift));
    } catch (e) {
        unavailable(name, e);
    }
}

export async function markUnread(message: Message) {
    try {
        await markUnreadFn(message.channel_id, message.id);
    } catch (e) {
        unavailable("mark unread", e);
    }
}

export function openReactionPicker(message: Message) {
    ComponentDispatch.dispatchKeyed("TOGGLE_REACTION_POPOUT", message.id, { emojiPicker: true });
}

export function focusComposer() {
    ComponentDispatch.dispatchToLastSubscribed("TEXTAREA_FOCUS");
}

export function scrollToPresent() {
    ComponentDispatch.dispatchToLastSubscribed("SCROLLTO_PRESENT");
}

export function getMessage(messageId: string, channelId = SelectedChannelStore.getChannelId()): Message | undefined {
    return MessageStore.getMessage(channelId, messageId) ?? undefined;
}

export function hasMoreAfter(channelId = SelectedChannelStore.getChannelId()) {
    return !!(MessageStore.getMessages(channelId) as any)?.hasMoreAfter;
}

// voice: mute and deafen are Discord's keybind actions; the rest its voice/media functions

export const isStreaming = () => ApplicationStreamingStore.getCurrentUserActiveStream() != null;

export function toggleStream() {
    try {
        if (isStreaming()) return stopOwnStream();
        // starting one goes through Discord's own picker (screen, window, game), behind its button in the voice panel
        const button = [...document.querySelectorAll<HTMLElement>('[class*="panels_"] button')]
            .find(b => /share your screen|go live|stream/i.test(b.getAttribute("aria-label") ?? ""));
        if (button) button.click();
        else toast("join a voice channel to stream");
    } catch (e) {
        unavailable("streaming", e);
    }
}

export function toggleCamera() {
    try {
        MediaActions.setVideoEnabled(!MediaEngineStore.isVideoEnabled());
    } catch (e) {
        unavailable("camera", e);
    }
}

/** calls the open DM or group DM (joins its call if one's going); ring false joins without ringing anyone */
export function startCall(ring: boolean) {
    const channel = ChannelStore.getChannel(SelectedChannelStore.getChannelId());
    if (!channel?.isPrivate()) return toast("calls are for DMs and group DMs");
    try {
        CallActions.call(channel.id, false, ring, channel.isDM() ? channel.getRecipientId() : undefined);
    } catch (e) {
        unavailable("call", e);
    }
}

export function disconnectVoice() {
    try {
        VoiceActions.disconnect();
    } catch (e) {
        unavailable("disconnect", e);
    }
}

function findCallFullscreenButton(): HTMLElement | null {
    const root = document.fullscreenElement ?? document;
    const inCall = root.querySelector('[class*="callContainer_"], [class*="channelCall"], [class*="videoGridWrapper_"]') ?? root;
    const match = (b: HTMLElement, re: RegExp) =>
        !b.closest('li[id^="chat-messages-"], [id^="message-accessories-"], [class*="panels_"]')
        && re.test(b.getAttribute("aria-label")?.trim() ?? "");
    const buttons = [...inCall.querySelectorAll<HTMLElement>('button[aria-label], [role="button"][aria-label]')];
    const hit = buttons.find(b => match(b, /^(?:exit\s+)?full\s*screen$/i));
    if (hit) return hit;
    return [...root.querySelectorAll<HTMLElement>('main button[aria-label], main [role="button"][aria-label]')]
        .find(b => !b.closest('[data-list-id="chat-messages"], [class*="messagesWrapper_"]') && match(b, /\b(?:exit\s+)?full\s*screen\b/i)) ?? null;
}

export function toggleCallFullscreen() {
    try {
        const btn = findCallFullscreenButton();
        if (btn) return void btn.click();
        if (document.fullscreenElement) return void document.exitFullscreen().catch(e => unavailable("fullscreen", e));
        if (RTCConnectionStore.isConnected()) {
            keybind("RETURN_TO_AUDIO_CHANNEL");
            let tries = 0;
            const wait = () => {
                const b = findCallFullscreenButton();
                if (b) b.click();
                else if (++tries < 15) setTimeout(wait, 40);
                else toast("couldn't find the call fullscreen button");
            };
            setTimeout(wait, 40);
            return;
        }
        toast("open or join a voice channel or call first");
    } catch (e) {
        unavailable("fullscreen", e);
    }
}
