const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, DiscordAPIError } = require("discord.js");
const path = require("path");
const fs = require("fs");
const { loadJson } = require("../utils/jsonConfig");
let messageId = loadJson("config/messageid.json", { messageId: "", internalMessageId: "" });
if (typeof messageId !== 'object' || messageId === null) messageId = { messageId: "", internalMessageId: "" };
if (messageId.messageId === undefined) messageId.messageId = "";
if (messageId.internalMessageId === undefined) messageId.internalMessageId = "";
try {
    const msgPath = path.join(__dirname, "..", "config", "messageid.json");
    if (!fs.existsSync(msgPath)) fs.writeFileSync(msgPath, JSON.stringify(messageId));
} catch (_) {}
const func = require("../utils/functions.js");
const bots = require("../utils/clients");
const { createDB } = require('../utils/mysql');
const { readStaffAppsEnabled, syncPublicPanel, writeStoredIds, blockPanelDelete } = require('../utils/publicPanel');

module.exports = async function (client, message) {
    if (client.botRole === 'staff') {
        await func.updateTicketStatus(client);
    }

    const db = createDB();

    if (client.botRole === 'public') {
        const handlerRaw = require("../content/handler/handler.json");
        if (!handlerRaw.description || handlerRaw.description == "") {
            func.handle_errors(null, client, `ready.js`, `Embed Description can not be found or is listed as a blank space. Please go to your handler file to add a description.`);
        } else {
            const staffAppsEnabled = await readStaffAppsEnabled(db);
            const result = await syncPublicPanel(client, staffAppsEnabled);
            if (result.messageId) messageId.messageId = result.messageId;
            if (result.error) func.handle_errors(null, client, `ready.js`, result.error);
            for (const err of result.errors || []) {
                func.handle_errors(null, client, `ready.js`, err);
            }
        }
    }

    if (client.botRole !== 'staff') return;

    // Keeps your "open-appeals" channel clear of unwanted messages.
    const deleteMessagesInTicketEmbedChannel = () => {
        const handlerRaw = require("../content/handler/options.json");
        const handlerKeys = Object.keys(handlerRaw.options);

        handlerKeys.forEach(TicketType => {
            const found = Object.keys(handlerRaw.options).find(x => x.toLowerCase() == TicketType.toLowerCase());
            let typeFile = require(`../content/questions/${handlerRaw.options[found].question_file}`);
            
            // Skip validation if open-as-ticket is true
            if (typeFile["open-as-ticket"]) return;
            
            let TicketTypeChannel = client.channels.cache.find(x => x.id == typeFile["post-channel"]);
            if (TicketTypeChannel === undefined || TicketTypeChannel === null) return func.handle_errors(null, client, `ready.js`, `Question file for ${found} has an invalid \`post-channel\` ID.`)

            TicketTypeChannel.messages.fetch({limit: 100})
                .then(fetched => {
                    const notPinned = fetched.filter(fetchedMsg => !fetchedMsg.pinned);
                    const notBot = notPinned.filter(fetchedMsg => !bots.isOurBotId(client, fetchedMsg.author.id));
                    const notPanel = notBot.filter(fetchedMsg => !blockPanelDelete(client, fetchedMsg, 'ready.bulkDelete'));
                    TicketTypeChannel.bulkDelete(notPanel, true).catch(error => {
                        // If the message is deleted, the Discord API will return an unknown message error
                        if (error instanceof DiscordAPIError && error.code === 10008) return;
                        // handle error
                        console.error(error)
                      })
                })
                .catch(console.error);

        })

        setTimeout(deleteMessagesInTicketEmbedChannel, 60000 * client.config.timeouts.embed_channel_message_delete_time_in_minutes)

    }

    // If the config is set to keep the channels clean, run it
    if (client.config.bot_settings.keep_embed_channel_clean === true) {
    deleteMessagesInTicketEmbedChannel()
    };
    
    // Post Internal Ticket Embed (question files marked internal=true)
    try {
        const internalChannelId = client.config.channel_ids.internal_post_embed_channel_id;
        if (internalChannelId) {
            const internalChannel = client.channels.cache.get(internalChannelId);
            if (!internalChannel) {
                func.handle_errors(null, client, `ready.js`, `Could not find the 'internal_post_embed_channel_id' for internal ticket creation.`)
            } else {
                let internalEmbedMessage = await internalChannel.messages.fetch(messageId.internalMessageId).catch((e) => {
                    if (e.code === 10008) return;
                });
                if (internalEmbedMessage == undefined) {
                    const handlerRaw = require("../content/handler/handler.json");
                    const handlerData = require("../content/handler/options.json");
                    const keys = Object.keys(handlerData.options || {});
                    const internalKeys = keys.filter(k => {
                        try { const qf = require(`../content/questions/${handlerData.options[k]?.question_file}`); return !!qf.internal; } catch(_) { return false; }
                    });
                    if (internalKeys.length > 0) {
                        const rows = [];
                        let usedCustoms = "";

                        for (const key of internalKeys) {
                            const opt = handlerData.options[key];
                            if (!opt || !opt.unique_button_identifier) continue;

                            const customId = opt.unique_button_identifier.toLowerCase().replace(/ /g, '');
                            if (usedCustoms.includes(customId)) continue;
                            usedCustoms = usedCustoms + ` - ` + customId;

                            const styleKey = (opt.button_type || 'PRIMARY').toUpperCase();
                            const styleEnum = ButtonStyle[styleKey] || ButtonStyle.Primary;

                            let row = rows[rows.length - 1];
                            if (!row || row.components.length >= 5) {
                                row = new ActionRowBuilder();
                                rows.push(row);
                            }

                            const btn = new ButtonBuilder()
                                .setCustomId(customId)
                                .setLabel(key)
                                .setStyle(styleEnum);
                            if (opt.button_emoji) btn.setEmoji(opt.button_emoji);
                            row.addComponents(btn);

                            if (rows.length >= 5 && row.components.length >= 5) {
                                break;
                            }
                        }

                        if (rows.length === 0) {
                            return func.handle_errors(null, client, `ready.js`, `No valid internal ticket types could be rendered for the internal embed.`);
                        }

                        const embed = new EmbedBuilder()
                            .setTitle('Internal Tickets')
                            .setColor(client.config.bot_settings.main_color)
                            .setDescription(require("../content/handler/handler.json").description)
                            .setFooter({text: client.user.username, iconURL: client.user.displayAvatarURL()});

                        internalEmbedMessage = await internalChannel.send({ embeds: [embed], components: rows }).catch((e) => func.handle_errors(e, client, `ready.js`, null));
                        try {
                            messageId.internalMessageId = internalEmbedMessage.id;
                            const saved = writeStoredIds(messageId.messageId, internalEmbedMessage.id);
                            messageId.messageId = saved.messageId;
                            messageId.internalMessageId = saved.internalMessageId;
                        } catch (err) {
                            func.handle_errors(err, client, `ready.js`, null);
                        }
                    }
                }
            }
        }
    } catch (e) {
        func.handle_errors(e, client, `ready.js`, `Failed to post internal embed`)
    }
};