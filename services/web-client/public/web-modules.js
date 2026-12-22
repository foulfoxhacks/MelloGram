// The feature modules of the signed-in web client, in install order. Each is
// `install(ctx) => hooks` where ctx is built in chats.js (client, selected
// chat, history, openPeer, openThread, sendText, addSetting, …) and hooks are
// all optional:
//   messageMenu(message, chat) -> menu items for a message
//   chatMenu(chat, thread)     -> items for the ⋯ chat menu
//   decorate(message, bubble)  -> extra content inside a message bubble
//   chosen(chat, thread)       -> a chat (or topic/comments) was opened
//   history(list, chat, thread)-> the visible history was rendered
//   dispose()                  -> sign-out: remove what the module added
// New features (calls, secret chats, mini apps, story posting…) are added by
// appending an installer here; chats.js does not need to change.
import { installAccount } from "./web-account.js";
import { installChatList } from "./web-chatlist.js";
import { installMessages } from "./web-messages.js";
import { installAdmin } from "./web-admin.js";
import { installThreads } from "./web-threads.js";
import { installBots } from "./web-bots.js";
import { installStories } from "./web-stories.js";
import { installStickers } from "./web-stickers.js";
import { installLinks } from "./web-links.js";
import { installMedia } from "./web-media.js";
import { installStoryPost } from "./web-story-post.js";
import { installChannels } from "./web-channels.js";
import { installRichText } from "./web-richtext.js";
import { installCommunities } from "./web-communities.js";
import { installCalls } from "./web-calls.js";
import { installSecret } from "./web-secret.js";
import { installMiniApps } from "./web-miniapps.js";
import { installMoneyExtra } from "./web-money-extra.js";

// web-account first: it provides ctx.addSetting for the modules after it.
export const MODULES = [installAccount, installChatList, installMessages, installAdmin, installThreads, installBots, installStories, installStickers, installLinks, installMedia, installStoryPost, installChannels, installRichText, installCommunities, installCalls, installSecret, installMiniApps, installMoneyExtra];
